// Orchestrator — wires two isolated Nodes onto one MeshLink, serves the three
// web views (Node A, Node B, Mesh Visualizer) and pushes live updates over
// WebSockets. One process, one `npm start`, but the two nodes only ever talk to
// each other through the simulated radio link.

import 'dotenv/config';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import { WebSocketServer } from 'ws';

import { MeshLink } from './link.js';
import { Node } from './node.js';
import { makeWatchdog } from './llm.js';
import { KINDS, TEMPLATES, SEED } from './messages.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 4000);

// --- Build the simulation --------------------------------------------------

const latency = (process.env.LINK_LATENCY_MS || '700,1500').split(',').map(Number);
const link = new MeshLink(latency);
const watchdog = makeWatchdog(process.env);

const NODE_DEFS = {
  a: { id: 'a', name: 'Motol Hospital', role: 'Trauma centre · solar node', peer: { id: 'b' } },
  b: { id: 'b', name: 'Central EOC', role: 'Emergency operations · solar node', peer: { id: 'a' } },
};
NODE_DEFS.a.peer.name = NODE_DEFS.b.name;
NODE_DEFS.b.peer.name = NODE_DEFS.a.name;

const nodes = {
  a: new Node({ ...NODE_DEFS.a, link, watchdog }),
  b: new Node({ ...NODE_DEFS.b, link, watchdog }),
};

console.log(`[watchdog] backend plan: ${watchdog.planned.join(' -> ')}`);

// --- WebSocket fan-out ------------------------------------------------------

const clients = new Set(); // { ws, view }

function broadcast(view, payload) {
  const msg = JSON.stringify(payload);
  for (const c of clients) {
    if ((view === '*' || c.view === view) && c.ws.readyState === 1) c.ws.send(msg);
  }
}

// Push a node's snapshot to its view whenever it changes.
for (const id of ['a', 'b']) {
  nodes[id].on('update', (info) => {
    broadcast(id, { type: 'state', node: nodes[id].snapshot(), reason: info.reason });
    // Mirror compact activity to the visualizer's event log + counters.
    if (info.reason === 'sent') {
      broadcast('viz', { type: 'event', kind: info.packet.kind, from: id, text: info.packet.text });
    }
    if (info.reason === 'watchdog-done') {
      broadcast('viz', { type: 'watchdog', node: id, backend: nodes[id].watch.backend });
    }
    broadcast('viz', { type: 'counts', a: nodes.a.snapshot().counts, b: nodes.b.snapshot().counts });
  });
}

// Forward every radio transmission to the visualizer so it can animate it.
link.on('tx', (tx) => {
  broadcast('viz', {
    type: 'tx',
    txId: tx.txId,
    from: tx.from,
    to: tx.to,
    kind: tx.kind,
    text: tx.text,
    latency: tx.latency,
    quality: tx.quality,
    phase: tx.phase,
  });
  // Let the sending node's UI show a brief "transmitting" pulse.
  broadcast(tx.from, { type: 'tx', phase: tx.phase, kind: tx.kind });
});

// --- HTTP server ------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function serveFile(res, file) {
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

async function playScenario() {
  for (const step of SEED) {
    nodes[step.from.toLowerCase()].send(step.kind, step.text);
    await new Promise((r) => setTimeout(r, 900));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;

  // ---- API ----
  if (path.startsWith('/api/')) {
    if (path === '/api/meta') {
      return json(res, 200, {
        kinds: KINDS,
        templates: TEMPLATES,
        nodes: { a: nodes.a.snapshot(), b: nodes.b.snapshot() },
        backendPlan: watchdog.planned,
      });
    }
    const m = path.match(/^\/api\/([ab])\/(send|watchdog|state)$/);
    if (m) {
      const node = nodes[m[1]];
      if (m[2] === 'state') return json(res, 200, node.snapshot());
      const body = await readBody(req);
      if (m[2] === 'send') {
        const packet = node.send(body.kind || 'FREE', body.text || '');
        return json(res, packet ? 200 : 400, packet || { error: 'empty message' });
      }
      if (m[2] === 'watchdog') {
        node.runWatchdog();
        return json(res, 200, { ok: true });
      }
    }
    if (path === '/api/scenario') {
      playScenario();
      return json(res, 200, { ok: true, steps: SEED.length });
    }
    return json(res, 404, { error: 'unknown endpoint' });
  }

  // ---- Pages ----
  if (path === '/' ) return serveFile(res, join(PUBLIC, 'index.html'));
  if (path === '/a' || path === '/b') return serveFile(res, join(PUBLIC, 'node.html'));
  if (path === '/viz') return serveFile(res, join(PUBLIC, 'visualizer.html'));

  // ---- Static ----
  const safe = join(PUBLIC, path.replace(/\.\./g, ''));
  return serveFile(res, safe);
});

// --- WebSocket --------------------------------------------------------------

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  const view = new URL(req.url, 'http://x').searchParams.get('view') || 'viz';
  const client = { ws, view };
  clients.add(client);

  // Send initial state.
  if (view === 'a' || view === 'b') {
    ws.send(JSON.stringify({ type: 'init', node: nodes[view].snapshot(), kinds: KINDS, templates: TEMPLATES[view.toUpperCase()] }));
  } else {
    ws.send(JSON.stringify({
      type: 'init',
      nodes: { a: nodes.a.snapshot(), b: nodes.b.snapshot() },
      kinds: KINDS,
      backendPlan: watchdog.planned,
    }));
  }

  ws.on('close', () => clients.delete(client));
  ws.on('error', () => clients.delete(client));
});

// --- Go ---------------------------------------------------------------------

server.listen(PORT, () => {
  console.log(`\n  Signal in the Dark — simulation running`);
  console.log(`  ─────────────────────────────────────────`);
  console.log(`  Hub / control room : http://localhost:${PORT}/`);
  console.log(`  Node A (Motol)     : http://localhost:${PORT}/a`);
  console.log(`  Node B (Central EOC): http://localhost:${PORT}/b`);
  console.log(`  Mesh visualizer    : http://localhost:${PORT}/viz\n`);

  if (process.env.SEED_SCENARIO === '1') {
    console.log('  [seed] playing scripted blackout scenario...');
    setTimeout(playScenario, 1500);
  }
});
