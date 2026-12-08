import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { RemoteClient, profileToken } from '../dist/remote.js';

test('remote profile secrets never fall back; ambiguous/symlink credentials rejected', () => {
  const home = mkdtempSync(join(tmpdir(), 'remote-secret-'));
  const prior = process.env.FIXTURE_TOKEN;
  process.env.FIXTURE_TOKEN = 'global-must-not-be-used';
  try {
    assert.throws(() => profileToken(home, 'FIXTURE_TOKEN'));
    writeFileSync(join(home, '.env'), 'FIXTURE_TOKEN=synthetic-profile-token\n');
    assert.equal(profileToken(home, 'FIXTURE_TOKEN'), 'synthetic-profile-token');
    writeFileSync(join(home, '.env'), 'FIXTURE_TOKEN=synthetic-profile-token\nFIXTURE_TOKEN=synthetic-other-token\n');
    assert.throws(() => profileToken(home, 'FIXTURE_TOKEN'), /profile_secret_unavailable/);
    rmSync(join(home, '.env'));
    writeFileSync(join(home, 'other'), 'FIXTURE_TOKEN=synthetic-other-token\n');
    symlinkSync(join(home, 'other'), join(home, '.env'));
    assert.throws(() => profileToken(home, 'FIXTURE_TOKEN'), /profile_secret_unavailable/);
    for (const url of [
      'http://example.com',
      'https://user:password@example.com',
      'https://example.com/path',
      'https://example.com?token=bad',
      'https://example.com#bad',
    ]) {
      assert.throws(() => new RemoteClient(home, { remote_url: url, remote_secret_ref: 'FIXTURE_TOKEN' }));
    }
  } finally {
    if (prior === undefined) delete process.env.FIXTURE_TOKEN;
    else process.env.FIXTURE_TOKEN = prior;
    rmSync(home, { recursive: true });
  }
});

test('remote malformed capability and dimension-without-identity fails closed', async () => {
  let model = null;
  const server = http.createServer((_req, res) =>
    res.end(
      JSON.stringify({
        apiVersion: 2,
        entryIdentity: 'uuid',
        aliases: 'owner-scoped',
        defaultVisibility: 'private',
        model,
      }),
    ),
  );
  const home = mkdtempSync(join(tmpdir(), 'remote-caps-'));
  try {
    writeFileSync(join(home, '.env'), 'FIXTURE_TOKEN=synthetic-profile-token\n');
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = new RemoteClient(home, {
      remote_url: `http://127.0.0.1:${server.address().port}`,
      remote_fixture_http: true,
      remote_secret_ref: 'FIXTURE_TOKEN',
    });
    for (const value of [null, { dimensions: 384 }, { id: '', dimensions: 384 }, { id: 'model', dimensions: 0 }]) {
      model = value;
      await assert.rejects(client.capabilities(), /capability_mismatch/);
    }
    await assert.rejects(client.call('batch', {}), /unsupported/);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true });
  }
});
