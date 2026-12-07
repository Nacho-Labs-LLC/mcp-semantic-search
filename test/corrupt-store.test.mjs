import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { clearTimeout, setTimeout } from 'node:timers';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const serverEntry = join(resolve(fileURLToPath(new URL('..', import.meta.url))), 'dist', 'index.js');

function run(env, { waitForReady = false, deadlineMs = 180_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [serverEntry], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    let ready = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, deadlineMs);
    child.stderr.on('data', (c) => {
      stderr = `${stderr}${c}`.slice(-16_384);
      // Supported verbose signal is emitted only after actual model init and
      // stdio transport connection. Cold downloads may legitimately take >8s.
      if (waitForReady && !ready && stderr.includes('[Server] Ready')) {
        ready = true;
        child.kill();
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`Server deadline exceeded (${deadlineMs}ms): ${stderr}`));
      else resolvePromise({ code, signal, stderr, ready });
    });
  });
}

test('a corrupt store file exits non-zero with an actionable message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-corrupt-'));
  try {
    const storePath = join(dir, 'store.json');
    await writeFile(storePath, '{ not json');
    const { code, stderr } = await run({
      MCP_SEMANTIC_STORE: storePath,
      MCP_SEMANTIC_CACHE_DIR: process.env.MCP_SEMANTIC_TEST_CACHE_DIR ?? join(dir, 'cache'),
    });
    assert.equal(code, 1);
    assert.ok(stderr.includes(storePath), stderr);
    assert.match(stderr, /MCP_SEMANTIC_ON_CORRUPT_STORE=quarantine/);
    assert.doesNotMatch(stderr, /Retry in 2s/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MCP_SEMANTIC_ON_CORRUPT_STORE=quarantine renames the file aside and starts', { timeout: 200_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-quarantine-'));
  try {
    const storePath = join(dir, 'store.json');
    await writeFile(storePath, '{ not json');
    const { code, signal, ready, stderr } = await run(
      {
        MCP_SEMANTIC_STORE: storePath,
        MCP_SEMANTIC_ON_CORRUPT_STORE: 'quarantine',
        MCP_SEMANTIC_VERBOSE: 'true',
        MCP_SEMANTIC_CACHE_DIR: process.env.MCP_SEMANTIC_TEST_CACHE_DIR ?? join(dir, 'cache'),
      },
      { waitForReady: true },
    );
    assert.notEqual(code, 1, 'server should have started and been killed by the test, not exited 1');
    assert.equal(signal, 'SIGTERM');
    assert.equal(ready, true, stderr);
    const files = await readdir(dir);
    assert.ok(
      files.some((f) => f !== 'store.json' && f.startsWith('store.json')),
      files.join(','),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an invalid MCP_SEMANTIC_ON_CORRUPT_STORE value exits non-zero', async () => {
  const { code, stderr } = await run({ MCP_SEMANTIC_ON_CORRUPT_STORE: 'bogus' });
  assert.equal(code, 1);
  assert.match(stderr, /MCP_SEMANTIC_ON_CORRUPT_STORE/);
});
