#!/usr/bin/env node
/**
 * OpenClaw Semantic Memory — Qdrant + Ollama embeddings
 * 
 * Usage:
 *   node memory-qdrant.js ingest          # Ingest all memory files into Qdrant
 *   node memory-qdrant.js search "query"  # Semantic search
 *   node memory-qdrant.js serve           # HTTP API on port 3142
 */
'use strict';

const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ── Config (all via env vars) ─────────────────────────────────────────────────

const QDRANT_URL    = process.env.QDRANT_URL    || 'http://localhost:6333';
const OLLAMA_URL    = process.env.OLLAMA_URL    || 'http://localhost:11434';
const EMBED_MODEL   = process.env.EMBED_MODEL   || 'nomic-embed-text';
const COLLECTION    = process.env.COLLECTION     || 'openclaw-memory';
const WORKSPACE     = process.env.WORKSPACE_DIR  || path.join(os.homedir(), '.openclaw', 'workspace');
const MEMORY_DIR    = process.env.MEMORY_DIR     || path.join(WORKSPACE, 'memory');
const SERVE_PORT    = parseInt(process.env.MEMORY_PORT || '3142', 10);
const VECTOR_SIZE   = parseInt(process.env.VECTOR_SIZE || '768', 10);
const CHUNK_SIZE    = parseInt(process.env.CHUNK_SIZE || '500', 10);
const CHUNK_OVERLAP = parseInt(process.env.CHUNK_OVERLAP || '100', 10);

// Files to ingest from workspace root (customize via EXTRA_FILES env, comma-separated)
const DEFAULT_ROOT_FILES = ['MEMORY.md', 'SOUL.md', 'USER.md', 'TOOLS.md', 'HEARTBEAT.md'];
const EXTRA_FILES = process.env.EXTRA_FILES
  ? process.env.EXTRA_FILES.split(',').map(f => f.trim())
  : DEFAULT_ROOT_FILES;

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function request(url, method, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: u.hostname,
      port:     u.port,
      path:     u.pathname + u.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, data }); }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ── Embedding ─────────────────────────────────────────────────────────────────

async function embed(text) {
  const res = await request(`${OLLAMA_URL}/api/embed`, 'POST', {
    model: EMBED_MODEL,
    input: text,
  });
  if (res.status !== 200) throw new Error(`Embed failed: ${JSON.stringify(res.data)}`);
  return res.data.embeddings[0];
}

// ── Qdrant ops ────────────────────────────────────────────────────────────────

async function ensureCollection() {
  const check = await request(`${QDRANT_URL}/collections/${COLLECTION}`, 'GET');
  if (check.status === 200 && check.data?.result) {
    console.log(`✓ Collection "${COLLECTION}" exists`);
    return;
  }
  console.log(`Creating collection "${COLLECTION}"...`);
  const res = await request(`${QDRANT_URL}/collections/${COLLECTION}`, 'PUT', {
    vectors: { size: VECTOR_SIZE, distance: 'Cosine' },
  });
  if (res.status !== 200) throw new Error(`Create collection failed: ${JSON.stringify(res.data)}`);
  console.log(`✓ Collection created`);
}

async function upsertPoints(points) {
  const batchSize = 50;
  for (let i = 0; i < points.length; i += batchSize) {
    const batch = points.slice(i, i + batchSize);
    const res = await request(`${QDRANT_URL}/collections/${COLLECTION}/points`, 'PUT', {
      points: batch,
    });
    if (res.status !== 200) throw new Error(`Upsert failed: ${JSON.stringify(res.data)}`);
    console.log(`  ↑ Upserted ${i + batch.length}/${points.length}`);
  }
}

async function searchPoints(vector, limit = 5) {
  const res = await request(`${QDRANT_URL}/collections/${COLLECTION}/points/query`, 'POST', {
    query: vector,
    limit,
    with_payload: true,
  });
  if (res.status !== 200) throw new Error(`Search failed: ${JSON.stringify(res.data)}`);
  return res.data.result?.points || [];
}

async function deleteBySource(source) {
  const res = await request(`${QDRANT_URL}/collections/${COLLECTION}/points/delete`, 'POST', {
    filter: { must: [{ key: 'source', match: { value: source } }] },
  });
  return res;
}

// ── Chunking ──────────────────────────────────────────────────────────────────

function chunkText(text, source) {
  const chunks = [];
  const sections = text.split(/(?=^## )/m);
  
  for (const section of sections) {
    if (section.trim().length < 10) continue;
    
    if (section.length <= CHUNK_SIZE) {
      chunks.push({ text: section.trim(), source });
      continue;
    }
    
    const lines = section.split('\n');
    let current = '';
    for (const line of lines) {
      if (current.length + line.length > CHUNK_SIZE && current.length > 0) {
        chunks.push({ text: current.trim(), source });
        const overlapLines = current.split('\n').slice(-3);
        current = overlapLines.join('\n') + '\n' + line;
      } else {
        current += (current ? '\n' : '') + line;
      }
    }
    if (current.trim()) chunks.push({ text: current.trim(), source });
  }
  
  return chunks;
}

// ── File discovery ────────────────────────────────────────────────────────────

function discoverFiles() {
  const files = [];
  
  // Memory daily files
  if (fs.existsSync(MEMORY_DIR)) {
    for (const f of fs.readdirSync(MEMORY_DIR)) {
      if (f.endsWith('.md')) {
        files.push({ path: path.join(MEMORY_DIR, f), source: `memory/${f}` });
      }
    }
  }
  
  // Root workspace files
  for (const name of EXTRA_FILES) {
    const p = path.join(WORKSPACE, name);
    if (fs.existsSync(p)) {
      files.push({ path: p, source: name });
    }
  }
  
  return files;
}

// ── Ingest ────────────────────────────────────────────────────────────────────

async function ingest() {
  console.log('🧠 OpenClaw Memory Ingestion\n');
  await ensureCollection();
  
  const files = discoverFiles();
  console.log(`Found ${files.length} files to ingest\n`);
  
  let totalChunks = 0;
  let pointId = Date.now();
  
  for (const file of files) {
    const content = fs.readFileSync(file.path, 'utf8');
    const chunks = chunkText(content, file.source);
    
    if (chunks.length === 0) continue;
    
    console.log(`📄 ${file.source} → ${chunks.length} chunks`);
    
    await deleteBySource(file.source);
    
    const points = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      process.stdout.write(`  Embedding ${i + 1}/${chunks.length}...\r`);
      const vector = await embed(chunk.text);
      points.push({
        id: pointId++,
        vector,
        payload: {
          text:      chunk.text,
          source:    chunk.source,
          chunk_idx: i,
          ingested:  new Date().toISOString(),
        },
      });
    }
    
    await upsertPoints(points);
    totalChunks += chunks.length;
    console.log(`  ✓ ${chunks.length} chunks indexed\n`);
  }
  
  console.log(`\n✅ Done! ${totalChunks} total chunks in "${COLLECTION}"`);
}

// ── Search ────────────────────────────────────────────────────────────────────

async function search(query, limit = 5) {
  const vector = await embed(query);
  const results = await searchPoints(vector, limit);
  return results.map(r => ({
    score:  r.score,
    text:   r.payload?.text || '',
    source: r.payload?.source || '',
    chunk:  r.payload?.chunk_idx || 0,
  }));
}

// ── HTTP API ──────────────────────────────────────────────────────────────────

function serve() {
  http.createServer(async (req, res) => {
    const url = new URL('http://x' + req.url);
    
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    
    try {
      if (url.pathname === '/search' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const { query, limit } = JSON.parse(body);
        if (!query) { res.writeHead(400); res.end('{"error":"query required"}'); return; }
        const results = await search(query, limit || 5);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results }));
        return;
      }
      
      if (url.pathname === '/search' && req.method === 'GET') {
        const query = url.searchParams.get('q');
        const limit = parseInt(url.searchParams.get('limit') || '5', 10);
        if (!query) { res.writeHead(400); res.end('{"error":"q param required"}'); return; }
        const results = await search(query, limit);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results }));
        return;
      }
      
      if (url.pathname === '/ingest' && req.method === 'POST') {
        await ingest();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"status":"ok"}');
        return;
      }
      
      if (url.pathname === '/health') {
        const qd = await request(`${QDRANT_URL}/collections/${COLLECTION}`, 'GET');
        const count = qd.data?.result?.points_count || 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', collection: COLLECTION, points: count }));
        return;
      }
      
      res.writeHead(404);
      res.end('{"error":"not found"}');
    } catch (e) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: e.message }));
    }
  }).listen(SERVE_PORT, () => {
    console.log(`\n  🧠 Memory API → http://localhost:${SERVE_PORT}`);
    console.log(`  GET  /search?q=...&limit=5`);
    console.log(`  POST /search { "query": "...", "limit": 5 }`);
    console.log(`  POST /ingest`);
    console.log(`  GET  /health\n`);
  });
}

// ── CLI ───────────────────────────────────────────────────────────────────────

async function main() {
  const cmd = process.argv[2];
  
  if (cmd === 'ingest') {
    await ingest();
  } else if (cmd === 'search') {
    const query = process.argv.slice(3).join(' ');
    if (!query) { console.error('Usage: node memory-qdrant.js search "your query"'); process.exit(1); }
    const results = await search(query, 5);
    for (const r of results) {
      console.log(`\n[${r.score.toFixed(3)}] ${r.source}#${r.chunk}`);
      console.log(r.text.slice(0, 200));
    }
  } else if (cmd === 'serve') {
    await ensureCollection();
    serve();
  } else {
    console.log('Usage: node memory-qdrant.js <ingest|search|serve>');
  }
}

main().catch(e => { console.error(e); process.exit(1); });
