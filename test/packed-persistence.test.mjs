import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = process.env.MCP_SEMANTIC_TEST_PACKAGE_ROOT ?? resolve(fileURLToPath(new URL('..', import.meta.url)));
const entry = join(root, 'dist/index.js');

test(
  'public caller refuses legacy bytes and appends/reopens a current identity store in fresh processes',
  { timeout: 200_000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'mcp-public-persist-'));
    const legacy = join(home, 'legacy.json');
    const store = join(home, 'current.json');
    const bytes = await readFile(new URL('./fixtures/store-embeddings-0.6.json', import.meta.url));
    const env = {
      ...process.env,
      MCP_SEMANTIC_STORAGE: 'local',
      MCP_SEMANTIC_PROVIDER: 'transformers',
      MCP_SEMANTIC_STORE: store,
      MCP_SEMANTIC_CACHE_DIR: process.env.MCP_SEMANTIC_TEST_CACHE_DIR ?? join(home, 'cache'),
      MCP_SEMANTIC_SIMILARITY: '0',
    };
    try {
      await writeFile(legacy, bytes);
      await assert.rejects(
        promisify(execFile)(process.execPath, [entry], {
          env: {
            ...env,
            MCP_SEMANTIC_STORE: legacy,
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
      assert.deepEqual(await readFile(legacy), bytes);
      let identity;
      for (const phase of ['new', 'append', 'reopen']) {
        const client = new Client({ name: 'public-persistence', version: '1' });
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [entry],
          cwd: home,
          env,
          stderr: 'inherit',
        });
        try {
          await client.connect(transport, { timeout: 180_000 });
          assert.equal(
            client.getServerVersion().version,
            JSON.parse(await readFile(join(root, 'package.json'))).version,
          );
          if (phase !== 'reopen') {
            const result = await client.callTool({
              name: 'semantic_index',
              arguments: {
                id: phase,
                text: `Nonsecret persistence marker ${phase}`,
                metadata: { tags: ['persistence'] },
              },
            });
            assert.notEqual(result.isError, true, JSON.stringify(result));
          }
          const expected = phase === 'new' ? 1 : 2;
          const stats = await client.readResource({ uri: 'semantic-search://indexes/default/stats' });
          assert.equal(JSON.parse(stats.contents[0].text).counts.documents, expected);
          const found = await client.callTool({
            name: 'semantic_search',
            arguments: { query: 'Nonsecret persistence marker', minSimilarity: 0 },
          });
          assert.match(found.content[0].text, /Nonsecret persistence marker new/);
          if (expected === 2) assert.match(found.content[0].text, /Nonsecret persistence marker append/);
          const persisted = JSON.parse(await readFile(store));
          assert.equal(persisted.format, 'mcp-semantic-store/1');
          assert.equal(persisted.embedding.dimensions, 384);
          if (identity) assert.deepEqual(persisted.embedding, identity);
          identity = persisted.embedding;
          assert.equal(persisted.documents.length, expected);
        } finally {
          await client.close();
          await transport.close();
        }
      }
      assert.deepEqual(await readFile(legacy), bytes);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
