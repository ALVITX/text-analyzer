# TextMind — Distributed Text Analyzer

A cloud-native text analysis system built with distributed workers, a message queue, real-time SSE updates, and a live worker dashboard.

## Architecture

```
[Browser / JS Frontend]
        │
        ▼  POST /task
[FastAPI Backend :8000]  ──►  [Redis Queues]
        │                          │
        │  GET /stream/{id} (SSE)  ├── queue:word_count  ──► [Worker 1]
        │◄─────────────────────────├── queue:top_words   ──► [Worker 2]
        │                          └── queue:keywords    ──► [Worker 3]
        │
[Live Dashboard — polling /workers/status]
```

## Stack

| Layer    | Technology              |
|----------|-------------------------|
| Frontend | HTML5 + CSS3 + Vanilla JS |
| Backend  | FastAPI (Python 3.11)   |
| Queue    | Redis 7                 |
| Workers  | Python 3.11 (×3 Docker) |
| Server   | nginx (static files)    |
| Infra    | Docker Compose / EC2    |

## Worker Tasks

| Worker       | What it does                            |
|--------------|-----------------------------------------|
| `word_count` | Counts words, sentences, characters, unique words |
| `top_words`  | Finds top 10 most frequent content words with frequency bars |
| `keywords`   | TF-IDF keyword extraction + extractive summary |

## Task Lifecycle (SSE States)

```
pending → processing → completed
                    ↘ error
```

## Local Development

### Prerequisites
- Docker + Docker Compose v2
- Ports 80, 8000, 6379 available

### Run

```bash
git clone <your-repo-url>
cd text-analyzer
docker compose up --build
```

Open http://localhost — the frontend will be running.

### Scale Workers

To run 2 instances of any worker:

```bash
docker compose up --scale worker-word-count=2 --build
```

## Deploy to AWS EC2

### 1. Provision the instance

- AMI: Ubuntu 22.04 LTS
- Instance type: t3.small (or larger)
- Security Group inbound rules:
  - Port 22 (SSH)
  - Port 80 (HTTP)
  - Port 8000 (API — only if exposing directly)

### 2. Install Docker on EC2

```bash
ssh -i your-key.pem ubuntu@<EC2_PUBLIC_IP>

# Update and install Docker
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-plugin

# Add user to docker group
sudo usermod -aG docker ubuntu
newgrp docker
```

### 3. Copy the project

```bash
# From your local machine
scp -i your-key.pem -r text-analyzer/ ubuntu@<EC2_IP>:~/text-analyzer
```

Or clone from GitHub:

```bash
git clone https://github.com/<you>/text-analyzer.git
cd text-analyzer
```

### 4. Start

```bash
cd text-analyzer
docker compose up -d --build
```

Access the app at: `http://<EC2_PUBLIC_IP>`

### 5. Check logs

```bash
docker compose logs -f                     # all services
docker compose logs -f worker-keywords     # single worker
```

### 6. Stop

```bash
docker compose down          # keep volumes
docker compose down -v       # wipe volumes (clears Redis)
```

## Project Structure

```
text-analyzer/
├── docker-compose.yml        # Service orchestration
├── nginx.conf                # Nginx reverse proxy config
├── README.md
│
├── backend/
│   ├── Dockerfile
│   ├── requirements.txt
│   └── main.py               # FastAPI: /task, /stream/{id}, /workers/status
│
├── worker/
│   ├── Dockerfile
│   ├── requirements.txt
│   └── worker.py             # Worker logic (3 task types, heartbeat)
│
└── frontend/
    ├── index.html
    ├── style.css
    └── app.js                # SSE client + live dashboard
```

## API Reference

| Method | Path                  | Description                        |
|--------|-----------------------|------------------------------------|
| GET    | `/health`             | Health check                       |
| POST   | `/task`               | Submit text, creates 3 sub-tasks   |
| GET    | `/stream/{parent_id}` | SSE stream of task status updates  |
| GET    | `/workers/status`     | Worker heartbeats + queue depths   |

## Environment Variables

| Variable    | Default               | Description          |
|-------------|-----------------------|----------------------|
| REDIS_URL   | `redis://redis:6379`  | Redis connection URL |
| WORKER_TYPE | `word_count`          | Worker specialization |