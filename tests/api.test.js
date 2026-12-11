import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../agent/server.js';

describe('Backend HTTP Server & REST API', () => {
  let tempDir;
  let stateFile;
  let instance;
  let baseUrl;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crypto-agent-api-test-'));
    stateFile = path.join(tempDir, 'state.json');

    instance = createServer({
      port: 0,
      host: '127.0.0.1',
      stateFile,
      autoStart: false,
      quiet: true,
      config: {
        feedMode: 'sim',
        initialBalance: 5000,
      },
    });

    const info = await instance.start();
    baseUrl = info.url;
  });

  after(async () => {
    if (instance) {
      await instance.close();
    }
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('GET /api/health returns healthy server status with CORS headers', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('content-type') || '', /application\/json/);

    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'server');
    assert.equal(typeof body.uptimeSec, 'number');
    assert.ok(body.uptimeSec >= 0);
  });

  it('OPTIONS /api/state handles CORS preflight cleanly', async () => {
    const res = await fetch(`${baseUrl}/api/state`, { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-methods') || '', /POST/);
  });

  it('GET /api/state returns full agent state snapshot matching contract', async () => {
    const res = await fetch(`${baseUrl}/api/state`);
    assert.equal(res.status, 200);

    const state = await res.json();
    assert.equal(state.running, false);
    assert.equal(state.config.feedMode, 'sim');
    assert.equal(state.summary.initialBalance, 5000);
    assert.equal(typeof state.tickCount, 'number');
    assert.ok(Array.isArray(state.markets));
    assert.ok(state.markets.length >= 8);
    assert.ok(Array.isArray(state.positions));
    assert.ok(Array.isArray(state.trades));
    assert.ok(Array.isArray(state.equityHistory));
    assert.ok(Array.isArray(state.logs));
  });

  it('POST /api/agent/tick executes a tick and persists state atomically', async () => {
    const beforeState = await (await fetch(`${baseUrl}/api/state`)).json();

    const res = await fetch(`${baseUrl}/api/agent/tick`, { method: 'POST' });
    assert.equal(res.status, 200);

    const afterState = await res.json();
    assert.equal(afterState.tickCount, beforeState.tickCount + 1);
    assert.ok(afterState.equityHistory.length >= 1);

    // Verify persisted JSON file exists, is valid JSON, and leaves no stray .tmp files
    const rawSaved = await fs.readFile(stateFile, 'utf8');
    const saved = JSON.parse(rawSaved);
    assert.equal(typeof saved, 'object');

    const files = await fs.readdir(tempDir);
    assert.ok(files.includes('state.json'));
    assert.equal(
      files.some((f) => f.endsWith('.tmp')),
      false,
      'No temporary files should remain after atomic rename'
    );
  });

  it('POST /api/config updates configuration and persists changes', async () => {
    const res = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        minProfitPct: 0.02,
        pollIntervalMs: 5000,
      }),
    });

    assert.equal(res.status, 200);
    const state = await res.json();
    assert.equal(state.config.minProfitPct, 0.02);
    assert.equal(state.config.pollIntervalMs, 5000);
  });

  it('POST /api/agent/start and POST /api/agent/pause toggle running state', async () => {
    const startRes = await fetch(`${baseUrl}/api/agent/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const started = await startRes.json();
    assert.equal(started.running, true);

    const pauseRes = await fetch(`${baseUrl}/api/agent/pause`, { method: 'POST' });
    assert.equal(pauseRes.status, 200);
    const paused = await pauseRes.json();
    assert.equal(paused.running, false);
  });

  it('GET /api/trades and GET /api/equity return expected envelope objects', async () => {
    const tradesRes = await fetch(`${baseUrl}/api/trades`);
    assert.equal(tradesRes.status, 200);
    const tradesBody = await tradesRes.json();
    assert.ok(Array.isArray(tradesBody.trades));

    const equityRes = await fetch(`${baseUrl}/api/equity`);
    assert.equal(equityRes.status, 200);
    const equityBody = await equityRes.json();
    assert.ok(Array.isArray(equityBody.equityHistory));
    assert.ok(equityBody.equityHistory.length >= 1);
  });

  it('POST /api/reset resets portfolio to requested initialBalance', async () => {
    const res = await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialBalance: 7500 }),
    });

    assert.equal(res.status, 200);
    const state = await res.json();
    assert.equal(state.summary.initialBalance, 7500);
    assert.equal(state.summary.cashBalance, 7500);
    assert.equal(state.positions.length, 0);
    assert.equal(state.trades.length, 0);
  });

  it('restores persisted state when a new server instance boots with the same stateFile', async () => {
    // Run one tick so stateFile reflects post-reset state with tickCount >= 1
    const tickRes = await fetch(`${baseUrl}/api/agent/tick`, { method: 'POST' });
    assert.equal(tickRes.status, 200);
    const ticked = await tickRes.json();

    const restoredInstance = createServer({
      port: 0,
      host: '127.0.0.1',
      stateFile,
      autoStart: false,
      quiet: true,
    });

    try {
      const restoredState = restoredInstance.agent.getState();
      assert.equal(restoredState.summary.initialBalance, 7500);
      assert.equal(restoredState.tickCount, ticked.tickCount);
      assert.equal(restoredState.config.minProfitPct, 0.02);
    } finally {
      await restoredInstance.close();
    }
  });

  it('returns 400 on malformed JSON or invalid request payloads', async () => {
    const badConfigRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    assert.equal(badConfigRes.status, 400);
    const badConfigBody = await badConfigRes.json();
    assert.ok(badConfigBody.error);

    const arrayConfigRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([1, 2, 3]),
    });
    assert.equal(arrayConfigRes.status, 400);

    const badResetRes = await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badResetRes.status, 400);

    const negBalanceRes = await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialBalance: -500 }),
    });
    assert.equal(negBalanceRes.status, 400);
  });

  it('GET / serves static index.html and blocks traversal and hidden files', async () => {
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
    assert.equal(indexRes.headers.get('cache-control'), 'no-cache');
    const html = await indexRes.text();
    assert.match(html, /<html/i);

    const hiddenGitRes = await fetch(`${baseUrl}/.git/HEAD`);
    assert.equal(hiddenGitRes.status, 403);

    const hiddenIgnoreRes = await fetch(`${baseUrl}/.gitignore`);
    assert.equal(hiddenIgnoreRes.status, 403);

    const traversalStatus = await new Promise((resolve, reject) => {
      const urlObj = new URL(baseUrl);
      const req = http.request(
        {
          hostname: urlObj.hostname,
          port: urlObj.port,
          method: 'GET',
          path: '/%2e%2e/package.json',
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(traversalStatus, 403);

    const pkgRes = await fetch(`${baseUrl}/package.json`);
    assert.equal(pkgRes.status, 403);
  });
});
