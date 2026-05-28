"""
Text Analyzer Worker
--------------------
Each container instance picks ONE queue based on the WORKER_TYPE env var.
Worker types: word_count | top_words | keywords
"""

import json
import os
import re
import time
import socket
import random
import collections
import math

import redis

REDIS_URL = os.environ.get("REDIS_URL", "redis://redis:6379")
WORKER_TYPE = os.environ.get("WORKER_TYPE", "word_count")
WORKER_ID = f"{WORKER_TYPE}-{socket.gethostname()}"

r = redis.from_url(REDIS_URL, decode_responses=True)

# ── Stop words (simple English set) ──────────────────────────────────────────
STOP_WORDS = {
    "the","a","an","and","or","but","in","on","at","to","for","of","with",
    "by","from","is","are","was","were","be","been","being","have","has",
    "had","do","does","did","will","would","could","should","may","might",
    "that","this","these","those","it","its","i","you","he","she","we",
    "they","my","your","his","her","our","their","what","which","who",
    "when","where","how","all","as","if","not","no","so","up","out","about",
    "than","then","there","here","just","also","more","some","can","into",
    "el","la","los","las","un","una","y","de","en","que","es","se","lo",
    "le","su","por","con","una","para","como","pero","más","ya","fue",
}

# ── NLP helpers ───────────────────────────────────────────────────────────────
def tokenize(text: str) -> list[str]:
    return re.findall(r"\b[a-záéíóúüñA-ZÁÉÍÓÚÜÑ]{2,}\b", text.lower())

def sentences(text: str) -> list[str]:
    return [s.strip() for s in re.split(r"[.!?]+", text) if s.strip()]


# ── Task processors ───────────────────────────────────────────────────────────
def process_word_count(text: str) -> dict:
    tokens = tokenize(text)
    content_words = [t for t in tokens if t not in STOP_WORDS]
    raw_sentences = sentences(text)
    avg_word_len = (sum(len(w) for w in tokens) / len(tokens)) if tokens else 0
    return {
        "total_words": len(tokens),
        "unique_words": len(set(tokens)),
        "content_words": len(content_words),
        "stop_words": len(tokens) - len(content_words),
        "sentences": len(raw_sentences),
        "avg_word_length": round(avg_word_len, 2),
        "chars": len(text),
        "chars_no_spaces": len(text.replace(" ", "")),
    }


def process_top_words(text: str) -> dict:
    tokens = tokenize(text)
    content = [t for t in tokens if t not in STOP_WORDS]
    freq = collections.Counter(content)
    top10 = freq.most_common(10)
    total = len(content) or 1
    return {
        "top_words": [
            {"word": w, "count": c, "pct": round(c / total * 100, 1)}
            for w, c in top10
        ],
        "vocabulary_richness": round(len(set(content)) / total * 100, 1),
        "total_content_words": total,
    }


def process_keywords(text: str) -> dict:
    """TF-IDF-style keyword extraction (single document, sentence-based)."""
    sents = sentences(text)
    tokens = tokenize(text)
    content = [t for t in tokens if t not in STOP_WORDS]

    if not content:
        return {"keywords": [], "summary": "No content words found."}

    # TF
    tf = collections.Counter(content)
    total = len(content)

    # IDF proxy: inverse of sentence presence
    n = max(len(sents), 1)
    idf: dict[str, float] = {}
    for word in set(content):
        doc_freq = sum(1 for s in sents if word in tokenize(s))
        idf[word] = math.log((n + 1) / (doc_freq + 1)) + 1

    # TF-IDF score
    scores = {w: (tf[w] / total) * idf[w] for w in set(content)}
    top_keywords = sorted(scores.items(), key=lambda x: x[1], reverse=True)[:8]

    # Extractive summary: pick top 2 sentences with most keyword hits
    keyword_set = {k for k, _ in top_keywords[:5]}
    sent_scores = []
    for s in sents:
        hits = sum(1 for w in tokenize(s) if w in keyword_set)
        sent_scores.append((hits, s))
    sent_scores.sort(reverse=True)
    summary_sents = [s for _, s in sent_scores[:2] if s]
    summary = " ".join(summary_sents) if summary_sents else sents[0] if sents else ""

    return {
        "keywords": [
            {"word": w, "score": round(s, 4)}
            for w, s in top_keywords
        ],
        "summary": summary[:300],
    }


PROCESSORS = {
    "word_count": process_word_count,
    "top_words": process_top_words,
    "keywords": process_keywords,
}

# ── Heartbeat ─────────────────────────────────────────────────────────────────
def send_heartbeat(status: str = "idle", current_task: str = ""):
    r.hset(f"worker:heartbeat:{WORKER_ID}", mapping={
        "worker_id": WORKER_ID,
        "type": WORKER_TYPE,
        "status": status,
        "current_task": current_task,
        "last_seen": str(time.time()),
    })
    r.expire(f"worker:heartbeat:{WORKER_ID}", 30)  # auto-expire after 30s


# ── Main loop ─────────────────────────────────────────────────────────────────
def main():
    queue = f"queue:{WORKER_TYPE}"
    print(f"[{WORKER_ID}] Starting — listening on {queue}", flush=True)

    while True:
        send_heartbeat("idle")
        item = r.blpop(queue, timeout=5)

        if item is None:
            continue  # heartbeat loop

        _, raw = item
        task = json.loads(raw)
        task_id = task["task_id"]

        print(f"[{WORKER_ID}] Processing task {task_id}", flush=True)

        # Mark in-progress
        r.hset(f"task:{task_id}", mapping={
            "status": "processing",
            "worker_id": WORKER_ID,
        })
        send_heartbeat("busy", task_id)

        # Simulate realistic processing time
        time.sleep(random.uniform(1.5, 3.5))

        try:
            processor = PROCESSORS[WORKER_TYPE]
            result = processor(task["text"])
            r.hset(f"task:{task_id}", mapping={
                "status": "completed",
                "result": json.dumps(result),
                "worker_id": WORKER_ID,
                "finished_at": str(time.time()),
            })
            print(f"[{WORKER_ID}] ✓ Completed {task_id}", flush=True)
        except Exception as e:
            r.hset(f"task:{task_id}", mapping={
                "status": "error",
                "result": json.dumps({"error": str(e)}),
                "worker_id": WORKER_ID,
            })
            print(f"[{WORKER_ID}] ✗ Error {task_id}: {e}", flush=True)


if __name__ == "__main__":
    # Wait for Redis
    for attempt in range(20):
        try:
            r.ping()
            break
        except Exception:
            print(f"Waiting for Redis... ({attempt+1})", flush=True)
            time.sleep(2)

    main()