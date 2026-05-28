import asyncio
import json
import uuid
import time
from typing import AsyncGenerator
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
import redis.asyncio as aioredis
import redis as sync_redis

app = FastAPI(title="Text Analyzer API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

REDIS_URL = "redis://redis:6379"

# ── Models ────────────────────────────────────────────────────────────────────
class TextPayload(BaseModel):
    text: str

# ── Redis helpers ─────────────────────────────────────────────────────────────
def get_sync_redis():
    return sync_redis.from_url(REDIS_URL, decode_responses=True)

async def get_async_redis():
    return await aioredis.from_url(REDIS_URL, decode_responses=True)

# ── Endpoints ─────────────────────────────────────────────────────────────────
@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/task")
async def submit_task(payload: TextPayload):
    """
    Creates 3 sub-tasks (one per worker type) for a given text input.
    Returns a parent task_id and the 3 sub-task IDs.
    """
    r = get_sync_redis()
    parent_id = str(uuid.uuid4())
    task_types = ["word_count", "top_words", "keywords"]
    sub_task_ids = []

    for task_type in task_types:
        task_id = str(uuid.uuid4())
        task = {
            "task_id": task_id,
            "parent_id": parent_id,
            "type": task_type,
            "text": payload.text,
            "status": "pending",
            "created_at": time.time(),
        }
        # Store task state
        r.hset(f"task:{task_id}", mapping={
            "task_id": task_id,
            "parent_id": parent_id,
            "type": task_type,
            "status": "pending",
            "result": "",
            "worker_id": "",
            "created_at": str(time.time()),
        })
        # Push to the right queue
        r.rpush(f"queue:{task_type}", json.dumps(task))
        sub_task_ids.append({"task_id": task_id, "type": task_type})

    # Store parent → children mapping
    r.hset(f"parent:{parent_id}", mapping={
        "parent_id": parent_id,
        "sub_tasks": json.dumps(sub_task_ids),
        "text_preview": payload.text[:80],
        "created_at": str(time.time()),
    })

    return {"parent_id": parent_id, "tasks": sub_task_ids}


@app.get("/stream/{parent_id}")
async def stream_task(parent_id: str, request: Request):
    """SSE endpoint — streams status updates for all sub-tasks of a parent."""
    async def event_generator() -> AsyncGenerator[str, None]:
        r = await get_async_redis()
        sent_states: dict[str, str] = {}
        completed = set()

        parent_data = await r.hgetall(f"parent:{parent_id}")
        if not parent_data:
            yield f"data: {json.dumps({'error': 'parent not found'})}\n\n"
            await r.aclose()
            return

        sub_tasks = json.loads(parent_data["sub_tasks"])
        task_ids = [t["task_id"] for t in sub_tasks]

        while True:
            if await request.is_disconnected():
                break

            all_done = True
            events = []

            for task_id in task_ids:
                if task_id in completed:
                    continue
                data = await r.hgetall(f"task:{task_id}")
                if not data:
                    all_done = False
                    continue

                status = data.get("status", "pending")
                key = f"{task_id}:{status}"

                if key != sent_states.get(task_id):
                    sent_states[task_id] = key
                    events.append({
                        "task_id": task_id,
                        "type": data.get("type"),
                        "status": status,
                        "result": data.get("result", ""),
                        "worker_id": data.get("worker_id", ""),
                    })

                if status in ("completed", "error"):
                    completed.add(task_id)
                else:
                    all_done = False

            for event in events:
                yield f"data: {json.dumps(event)}\n\n"

            if all_done and len(completed) == len(task_ids):
                yield f"data: {json.dumps({'status': 'all_done', 'parent_id': parent_id})}\n\n"
                break

            await asyncio.sleep(0.4)

        await r.aclose()

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/workers/status")
async def workers_status():
    """Returns worker heartbeats and queue depths for the dashboard."""
    r = get_sync_redis()
    task_types = ["word_count", "top_words", "keywords"]

    queues = {t: r.llen(f"queue:{t}") for t in task_types}

    # Collect heartbeats
    workers = []
    pattern = "worker:heartbeat:*"
    for key in r.scan_iter(pattern):
        data = r.hgetall(key)
        if data:
            workers.append(data)

    # Recent tasks (last 20)
    recent = []
    for key in list(r.scan_iter("task:*"))[:40]:
        task_data = r.hgetall(key)
        if task_data:
            recent.append(task_data)
    recent.sort(key=lambda x: float(x.get("created_at", 0)), reverse=True)

    return {
        "queues": queues,
        "workers": workers,
        "recent_tasks": recent[:20],
    }