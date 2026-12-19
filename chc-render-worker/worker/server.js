// The render worker's front door.
//
// It does one job at a time. That is a deliberate limit, not an oversight: one screening
// rendered correctly matters more than two rendered at once on a small machine, and a
// second request waits in a queue rather than fighting the first for disk and CPU.
//
// Every route except the health check requires the shared secret. The worker holds no
// filmmaker links, no user credentials and no Mux token: the app hands it a single job
// id, and it asks for the rest itself.

import http from 'node:http';
import fs from 'node:fs/promises';
import { runJob } from './render.js';
import { deleteMaster, masterLink, storageConfigured } from './storage.js';

const PORT = Number(process.env.PORT || 8080);
const SECRET = process.env.RENDER_WORKER_SECRET || '';
const DATA_DIR = process.env.DATA_DIR || '/data';
const APP_BASE = (process.env.APP_BASE_URL || '').replace(/\/+$/, '');

let current = null;
const queue = [];

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function authorized(req) {
  if (!SECRET) return false;
  const given = String(req.headers['x-render-secret'] || '');
  if (given.length !== SECRET.length) return false;
  let diff = 0;
  for (let i = 0; i < SECRET.length; i += 1) diff |= given.charCodeAt(i) ^ SECRET.charCodeAt(i);
  return diff === 0;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (chunks.reduce((n, c) => n + c.length, 0) > 1024 * 64) throw new Error('Request too large');
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (err) { return {}; }
}

function safeKey(key) {
  const value = String(key || '');
  if (!value || value.includes('..') || value.startsWith('/')) return '';
  return value;
}

async function report(jobId, patch) {
  try {
    await fetch(`${APP_BASE}/functions/updateRenderJob`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-render-secret': SECRET },
      body: JSON.stringify({ job_id: jobId, ...patch }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    console.error(`Could not report progress for ${jobId}:`, err.message);
  }
}

async function pump() {
  if (current || queue.length === 0) return;
  const jobId = queue.shift();
  current = { jobId, cancel: false };
  console.log(`Rendering ${jobId}`);
  try {
    await runJob(jobId, { isCancelled: () => !!current?.cancel });
    console.log(`Finished rendering ${jobId}; Mux is still processing it.`);
  } catch (err) {
    const cancelled = !!current?.cancel || /cancel/i.test(err.message || '');
    console.error(`Job ${jobId} stopped:`, err.message);
    await report(jobId, {
      status: cancelled ? 'Cancelled' : 'Failed',
      stage: cancelled ? 'Cancelled' : 'Failed',
      error: cancelled ? '' : err.message,
    });
  } finally {
    current = null;
    setImmediate(pump);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    const stats = await fs.statfs(DATA_DIR).catch(() => null);
    return send(res, 200, {
      ok: true,
      busy: !!current,
      queued: queue.length,
      storage: storageConfigured(),
      freeGb: stats ? Math.round((stats.bavail * stats.bsize) / 1024 ** 3) : null,
    });
  }

  if (!authorized(req)) return send(res, 401, { error: 'Unauthorized' });

  try {
    if (req.method === 'POST' && url.pathname === '/jobs') {
      const body = await readJson(req);
      const jobId = String(body?.job_id || '');
      if (!jobId) return send(res, 400, { error: 'job_id is required' });
      if (current?.jobId === jobId || queue.includes(jobId)) {
        return send(res, 202, { queued: true, already: true });
      }
      queue.push(jobId);
      setImmediate(pump);
      return send(res, 202, { queued: true, position: queue.length });
    }

    const cancelMatch = url.pathname.match(/^\/jobs\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const jobId = decodeURIComponent(cancelMatch[1]);
      if (current?.jobId === jobId) current.cancel = true;
      const at = queue.indexOf(jobId);
      if (at >= 0) queue.splice(at, 1);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/master-link') {
      const body = await readJson(req);
      const key = safeKey(body?.key);
      if (!key) return send(res, 400, { error: 'key is required' });
      const link = await masterLink(key);
      return send(res, 200, { url: link });
    }

    if (req.method === 'POST' && url.pathname === '/masters/delete') {
      const body = await readJson(req);
      const key = safeKey(body?.key);
      if (!key) return send(res, 400, { error: 'key is required' });
      await deleteMaster(key);
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { error: 'Not found' });
  } catch (err) {
    return send(res, 500, { error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Render worker listening on ${PORT}. App: ${APP_BASE || 'not set'}`);
  if (!SECRET) console.error('RENDER_WORKER_SECRET is not set. Every request will be refused.');
  if (!storageConfigured()) console.error('Object storage is not configured. Masters cannot be stored.');
});