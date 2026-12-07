import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('production SDK resolves the narrowly pinned cross-spawn security prerequisite', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(pkg.overrides['cross-spawn'], '7.1.1');
  assert.equal(pkg.engines.node, '>=20.9.0');
  const copies = Object.entries(lock.packages).filter(([key]) => key.endsWith('node_modules/cross-spawn'));
  assert.equal(copies.length, 1);
  assert.equal(copies[0][1].version, '7.1.1');
  assert.equal(lock.packages['node_modules/@modelcontextprotocol/sdk'].dependencies['cross-spawn'], '^7.0.5');
  const sdkRequire = createRequire(require.resolve('@modelcontextprotocol/sdk/client/stdio.js'));
  assert.equal(sdkRequire('cross-spawn/package.json').version, '7.1.1');
  const spawn = sdkRequire('cross-spawn');
  const args = ['spaces stay intact', 'double"quote', 'backslash\\', '--not-an-option'];
  const result = spawn.sync(process.execPath, ['-p', 'JSON.stringify(process.argv.slice(1))', ...args], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), args);
  // This exercises the actual dependency on this OS, NOT Windows escaping security.
});
