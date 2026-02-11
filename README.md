# openclaw-memory-qdrant

Semantic memory layer for [OpenClaw](https://github.com/openclaw/openclaw) agents — Qdrant vector search + Ollama embeddings.

Drop-in replacement for file-based memory search. Your agent writes to markdown files as usual, but **searches semantically** through Qdrant.

## How it works

```
Agent writes → memory/*.md, MEMORY.md, SOUL.md, etc.
                    │
Agent searches → Memory API (HTTP) → Ollama (embed query) → Qdrant (vector search)
                    │
              Returns ranked chunks with similarity scores
```

- **Ingestion**: reads `.md` files → splits into chunks → embeds via Ollama → stores in Qdrant
- **Search**: embeds the query → finds nearest vectors → returns ranked text chunks
- **Zero dependencies**: pure Node.js stdlib, no npm install needed

## Quick start

### Prerequisites

- Docker & Docker Compose
- [Ollama](https://ollama.ai) running somewhere on your network
- [OpenClaw](https://github.com/openclaw/openclaw) installed

### 1. Pull the embedding model

```bash
# On your Ollama machine
ollama pull nomic-embed-text
```

### 2. Configure

```bash
cp .env.example .env
# Edit .env with your Ollama URL and workspace path
```

### 3. Launch

```bash
docker compose up -d
```

### 4. First ingestion

```bash
curl -X POST http://localhost:3142/ingest
```

### 5. Search

```bash
curl 'http://localhost:3142/search?q=what+did+we+discuss+yesterday&limit=5'
```

## API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/search?q=...&limit=5` | GET | Semantic search |
| `/search` | POST | Search (body: `{"query":"...","limit":5}`) |
| `/ingest` | POST | Re-ingest all memory files |
| `/health` | GET | Status + point count |

### Search response

```json
{
  "results": [
    {
      "score": 0.72,
      "text": "## Meeting notes\nDiscussed the new API design...",
      "source": "memory/2026-02-11.md",
      "chunk": 3
    }
  ]
}
```

Score is cosine similarity (0-1). Above 0.5 is generally relevant.

## Standalone usage (no Docker)

```bash
# Ingest files
node memory-qdrant.js ingest

# Search from CLI
node memory-qdrant.js search "deployment architecture"

# Run HTTP API
node memory-qdrant.js serve
```

Requires Qdrant running separately (`docker run -p 6333:6333 qdrant/qdrant`).

## Configuration

All config via environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `QDRANT_URL` | `http://localhost:6333` | Qdrant REST endpoint |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama API endpoint |
| `EMBED_MODEL` | `nomic-embed-text` | Ollama embedding model |
| `COLLECTION` | `openclaw-memory` | Qdrant collection name |
| `WORKSPACE_DIR` | `~/.openclaw/workspace` | OpenClaw workspace path |
| `MEMORY_DIR` | `$WORKSPACE_DIR/memory` | Daily memory files directory |
| `MEMORY_PORT` | `3142` | HTTP API port |
| `VECTOR_SIZE` | `768` | Embedding dimensions (must match model) |
| `CHUNK_SIZE` | `500` | Max characters per chunk |
| `CHUNK_OVERLAP` | `100` | Overlap between chunks |
| `EXTRA_FILES` | `MEMORY.md,SOUL.md,...` | Comma-separated root files to ingest |

## Integrating with OpenClaw

Add this to your `AGENTS.md`:

```markdown
### 🧠 Qdrant Semantic Memory (ACTIVE)

**All memory search MUST go through Qdrant.** Do NOT use the built-in `memory_search` tool.

**Search memory:**
curl -s 'http://localhost:3142/search?q=YOUR+QUERY&limit=5'

**After modifying any memory file**, re-ingest:
curl -s -X POST 'http://localhost:3142/ingest'

**Health check:**
curl -s 'http://localhost:3142/health'
```

### Auto re-ingestion (OpenClaw cron)

Set up a cron job to re-sync every 2 hours:

```json
{
  "name": "qdrant-memory-sync",
  "schedule": { "kind": "every", "everyMs": 7200000 },
  "payload": {
    "kind": "systemEvent",
    "text": "Re-sync memory files to Qdrant: run curl -s -X POST http://localhost:3142/ingest"
  },
  "sessionTarget": "main"
}
```

## What gets ingested

By default:
- `memory/*.md` — daily notes
- `MEMORY.md` — long-term curated memory
- `SOUL.md` — agent personality
- `USER.md` — user profile
- `TOOLS.md` — tool configuration
- `HEARTBEAT.md` — proactive checklist

Customize with `EXTRA_FILES` env var.

## Architecture

```
┌─────────────────────────────────┐
│         OpenClaw Agent          │
│  (writes .md files as usual)    │
└──────────┬──────────────────────┘
           │ curl /search or /ingest
           ▼
┌─────────────────────────────────┐
│       Memory API (:3142)        │
│  (Node.js, zero dependencies)   │
└──────┬──────────────┬───────────┘
       │              │
       ▼              ▼
┌────────────┐ ┌─────────────────┐
│   Qdrant   │ │     Ollama      │
│  (:6333)   │ │  (:11434)       │
│ vector DB  │ │ nomic-embed-text│
└────────────┘ └─────────────────┘
```

## License

MIT
