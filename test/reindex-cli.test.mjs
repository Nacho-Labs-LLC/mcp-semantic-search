import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execute = promisify(execFile);
const root = process.env.MCP_SEMANTIC_TEST_PACKAGE_ROOT ?? resolve(fileURLToPath(new URL('..', import.meta.url)));
const entry = join(root, 'dist', 'index.js');

test(
  'real offline-capable CLI migrates legacy data to a separate file; actual SDK reopens, queries and appends',
  { timeout: 200_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-reindex-cli-'));
    const source = join(dir, 'legacy.json');
    const destination = join(dir, 'new.json');
    const bytes = await readFile(new URL('./fixtures/store-embeddings-0.6.json', import.meta.url), 'utf8');
    const env = {
      ...process.env,
      MCP_SEMANTIC_STORAGE: 'local',
      MCP_SEMANTIC_PROVIDER: 'transformers',
      MCP_SEMANTIC_MODEL: 'Xenova/all-MiniLM-L6-v2',
      MCP_SEMANTIC_STORE: destination,
      MCP_SEMANTIC_CACHE_DIR: process.env.MCP_SEMANTIC_TEST_CACHE_DIR ?? join(dir, 'cache'),
    };
    let client;
    let transport;
    try {
      await writeFile(source, bytes);
      await assert.rejects(
        execute(process.execPath, [entry], {
          env: {
            ...env,
            MCP_SEMANTIC_STORE: source,
            MCP_SEMANTIC_PROVIDER: 'bedrock',
            MCP_SEMANTIC_ON_CORRUPT_STORE: 'quarantine',
          },
          timeout: 10_000,
        }),
        (error) => {
          assert.equal(error.code, 1);
          assert.match(error.stderr, /compatibility.*legacy/s);
          assert.doesNotMatch(error.stderr, /Retry in 2s/);
          return true;
        },
      );
      const result = await execute(process.execPath, [entry, '--reindex-from', source], {
        env,
        cwd: dir,
        timeout: 180_000,
      });
      assert.match(result.stderr, /Reindexed 2 documents/);
      assert.equal(result.stdout, '', 'CLI diagnostics do not pollute MCP stdout');
      assert.equal(await readFile(source, 'utf8'), bytes);
      const store = JSON.parse(await readFile(destination, 'utf8'));
      assert.equal(store.embedding.model, 'Xenova/all-MiniLM-L6-v2');
      assert.equal(store.embedding.dimensions, 384);
      assert.deepEqual(
        store.documents.map(({ id, text, metadata }) => ({ id, text, metadata })),
        JSON.parse(bytes).map(({ id, text, metadata }) => ({ id, text, metadata })),
      );
      assert.ok(store.documents.every((doc) => doc.vector.length === 384));
      const migratedBytes = await readFile(destination, 'utf8');
      await assert.rejects(
        execute(process.execPath, [entry, '--reindex-from', source], { env, timeout: 10_000 }),
        /Command failed/,
      );
      assert.equal(await readFile(destination, 'utf8'), migratedBytes, 'existing destination never overwritten');
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [entry],
        cwd: dir,
        env,
        stderr: 'inherit',
      });
      client = new Client({ name: 'real-reindex-consumer', version: '1' });
      await client.connect(transport, { timeout: 180_000 });
      const stats = await client.readResource({ uri: 'semantic-search://indexes/default/stats' });
      assert.equal(JSON.parse(stats.contents[0].text).counts.documents, 2);
      const found = await client.callTool({
        name: 'semantic_search',
        arguments: { query: 'retain first chunk', minSimilarity: 0 },
      });
      assert.notEqual(found.isError, true, JSON.stringify(found));
      assert.match(found.content[0].text, /retain the first stored chunk/);
      const appended = await client.callTool({
        name: 'semantic_index',
        arguments: { id: 'new-document', text: 'The tool can safely append newly embedded information.' },
      });
      assert.notEqual(appended.isError, true, JSON.stringify(appended));
      assert.equal(JSON.parse(await readFile(destination, 'utf8')).documents.length, 3);
      assert.equal(await readFile(source, 'utf8'), bytes);
    } finally {
      await client?.close();
      await transport?.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
