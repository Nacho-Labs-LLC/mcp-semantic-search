import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  captureBoundedStderr,
  formatErrorWithDiagnostics,
  retryIntegration,
  runWithCleanup,
} from './integration-support.mjs';

const repositoryRoot =
  process.env.MCP_SEMANTIC_TEST_PACKAGE_ROOT ?? resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverEntry = join(repositoryRoot, 'dist', 'index.js');

async function runSmokeAttempt() {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'mcp-semantic-search-'));
  const storePath = join(temporaryDirectory, 'store.json');
  // Local runs use an isolated cache that is removed with the test. Release CI
  // supplies a cache outside the checkout so model downloads can be reused.
  const cacheDirectory = process.env.MCP_SEMANTIC_TEST_CACHE_DIR ?? join(temporaryDirectory, 'transformers-cache');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: repositoryRoot,
    env: {
      ...process.env,
      MCP_SEMANTIC_STORAGE: 'local',
      MCP_SEMANTIC_PROVIDER: 'transformers',
      MCP_SEMANTIC_STORE: storePath,
      MCP_SEMANTIC_CACHE_DIR: cacheDirectory,
      MCP_SEMANTIC_SIMILARITY: '0',
    },
    stderr: 'pipe',
  });
  const stderr = captureBoundedStderr(transport.stderr);
  const client = new Client({ name: 'mcp-semantic-search-integration-test', version: '1.0.0' });
  let connected = false;

  return runWithCleanup(
    async () => {
      try {
        await client.connect(transport, { timeout: 180_000 });
        connected = true;
        const pkg = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8'));
        assert.equal(client.getServerVersion()?.version, pkg.version, 'default local SDK release metadata');

        const { tools } = await client.listTools();
        assert.deepEqual(
          ['semantic_health', 'semantic_index', 'semantic_search'].every((name) =>
            tools.some((tool) => tool.name === name),
          ),
          true,
          'the server exposes the health, index, and search tools',
        );

        const health = await client.callTool({ name: 'semantic_health', arguments: {} });
        assert.match(health.content[0]?.text ?? '', /Healthy/);

        // Real compiled tool paths: invalid reserved fields must not persist,
        // and a bad batch must reject atomically before a valid first item writes.
        const invalidMetadata = [
          { timestamp: 'yesterday' },
          { timestamp: 8_640_000_000_000_001 },
          { timestamp: 1.5 },
          { tags: 'not-an-array' },
          { tags: [42] },
          { kind: false },
          { parentId: 42 },
          { chunkIndex: -1 },
        ];
        for (const metadata of invalidMetadata) {
          const bad = { id: 'must-not-persist', text: 'Invalid metadata document', metadata };
          for (const [name, args] of [
            ['semantic_index', bad],
            ['semantic_index_batch', { documents: [{ id: 'valid-first', text: 'Must not persist either' }, bad] }],
          ]) {
            const rejected = await client.callTool({ name, arguments: args });
            assert.equal(rejected.isError, true, JSON.stringify(rejected));
          }
        }
        const emptyManifest = await client.readResource({ uri: 'semantic-search://indexes/default/manifest' });
        assert.equal(JSON.parse(emptyManifest.contents[0].text).documentCount, 0);

        const indexed = await client.callTool({
          name: 'semantic_index',
          arguments: {
            id: 'stdio-smoke-document',
            text: 'Semantic search smoke coverage indexes and retrieves this document.',
            metadata: { kind: 'test', tags: ['smoke'], timestamp: Date.now(), custom: true, labels: ['compatible'] },
          },
        });
        assert.match(indexed.content[0]?.text ?? '', /Indexed/);

        const { resources } = await client.listResources();
        assert.deepEqual(resources.map((resource) => resource.uri).sort(), [
          'semantic-search://indexes/default/manifest',
          'semantic-search://indexes/default/stats',
        ]);
        assert.equal(client.getServerCapabilities()?.resources?.listChanged, undefined);

        const { resourceTemplates } = await client.listResourceTemplates();
        assert.deepEqual(
          resourceTemplates.map((template) => template.uriTemplate),
          ['semantic-search://indexes/{indexId}/documents/{documentId}'],
        );

        const manifest = await client.readResource({ uri: 'semantic-search://indexes/default/manifest' });
        const stats = await client.readResource({ uri: 'semantic-search://indexes/default/stats' });
        const document = await client.readResource({
          uri: 'semantic-search://indexes/default/documents/stdio-smoke-document',
        });
        assert.equal(JSON.parse(manifest.contents[0]?.text ?? '{}').documentCount, 1);
        assert.equal(JSON.parse(stats.contents[0]?.text ?? '{}').counts.documents, 1);
        assert.equal(JSON.parse(stats.contents[0].text).metadata.tags.smoke, 1);
        assert.equal(JSON.parse(document.contents[0]?.text ?? '{}').id, 'stdio-smoke-document');

        const searched = await client.callTool({
          name: 'semantic_search',
          arguments: {
            query: 'retrieves smoke coverage document',
            limit: 1,
            minSimilarity: 0,
            tags: ['smoke'],
            since: '2020-01-01',
          },
        });
        assert.match(searched.content[0]?.text ?? '', /stdio-smoke-document|Semantic search smoke coverage/);
        const resourceLinks = searched.content.filter((block) => block.type === 'resource_link');
        assert.deepEqual(
          resourceLinks.map((block) => block.uri),
          ['semantic-search://indexes/default/documents/stdio-smoke-document'],
        );

        const persisted = JSON.parse(await readFile(storePath, 'utf8'));
        assert.equal(persisted.format, 'mcp-semantic-store/1');
        assert.equal(persisted.embedding.provider, 'transformers');
        assert.equal(persisted.embedding.model, 'Xenova/all-MiniLM-L6-v2');
        assert.equal(persisted.embedding.dimensions, 384);
        assert.equal(persisted.documents.length, 1);
        await client.close();
        connected = false;
        const reopenedTransport = new StdioClientTransport({
          command: process.execPath,
          args: [serverEntry, '--store', storePath, '--cache-dir', cacheDirectory],
          cwd: temporaryDirectory,
          env: { ...process.env, MCP_SEMANTIC_STORAGE: 'local', MCP_SEMANTIC_PROVIDER: 'transformers' },
          stderr: 'pipe',
        });
        const reopenedStderr = captureBoundedStderr(reopenedTransport.stderr);
        const reopened = new Client({ name: 'reopen-persistence-test', version: '1' });
        try {
          await reopened.connect(reopenedTransport, { timeout: 180_000 });
          const found = await reopened.callTool({
            name: 'semantic_search',
            arguments: { query: 'smoke coverage', minSimilarity: 0 },
          });
          assert.notEqual(found.isError, true, JSON.stringify(found));
          assert.match(found.content[0].text, /Semantic search smoke coverage/);
          const appended = await reopened.callTool({
            name: 'semantic_index',
            arguments: {
              id: 'after-reopen',
              text: 'A separate persisted document after reopening.',
              metadata: { kind: 'second' },
            },
          });
          assert.notEqual(appended.isError, true, JSON.stringify(appended));
          const afterAppend = JSON.parse(await readFile(storePath, 'utf8'));
          assert.deepEqual(afterAppend.embedding, persisted.embedding);
          assert.equal(afterAppend.documents.length, 2);
          assert.ok(afterAppend.documents.some((d) => d.id === 'stdio-smoke-document'));
        } catch (error) {
          throw formatErrorWithDiagnostics(error, reopenedStderr.read());
        } finally {
          await reopened.close();
          await reopenedTransport.close();
          reopenedStderr.dispose();
        }
      } catch (error) {
        throw formatErrorWithDiagnostics(error, stderr.read());
      }
    },
    async () => {
      try {
        if (connected) await client.close();
        else await transport.close();
      } finally {
        stderr.dispose();
        await rm(temporaryDirectory, { force: true, maxRetries: 3, recursive: true, retryDelay: 200 });
      }
    },
  );
}

test('remote compiled MCP SDK initialization matches the same package release', { timeout: 30_000 }, async () => {
  // Protocol/metadata fixture only; real PG/model remote smoke is a separate gate.
  const home = await mkdtemp(join(tmpdir(), 'mcp-release-remote-'));
  const fixture = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        apiVersion: 2,
        entryIdentity: 'uuid',
        aliases: 'owner-scoped',
        defaultVisibility: 'private',
        model: { id: 'release-fixture', dimensions: 384 },
        search: { ordering: '0.6*cosine+0.4*ts_rank', rank: 'cosine_similarity', threshold: false },
        features: { manifest: true, resources: true, stats: true, promotion: true },
      }),
    );
  });
  const client = new Client({ name: 'release-metadata-test', version: '1' });
  let transport;
  try {
    await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
    await mkdir(join(home, 'nachos'));
    await writeFile(join(home, '.env'), 'FIXTURE_TOKEN=synthetic-release-token\n', { mode: 0o600 });
    await writeFile(
      join(home, 'nachos', 'config.json'),
      JSON.stringify({
        mode: 'remote',
        remote_url: `http://127.0.0.1:${fixture.address().port}`,
        remote_fixture_http: true,
        remote_secret_ref: 'FIXTURE_TOKEN',
      }),
    );
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: { ...process.env, MCP_SEMANTIC_STORAGE: 'remote', MCP_SEMANTIC_REMOTE_HOME: home },
      stderr: 'inherit',
    });
    await client.connect(transport, { timeout: 15_000 });
    const pkg = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8'));
    assert.equal(client.getServerVersion()?.version, pkg.version, 'remote SDK release metadata');
  } finally {
    await client.close();
    if (transport) await transport.close();
    fixture.close();
    fixture.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  }
});

test('serves semantic search over the compiled MCP stdio transport', { timeout: 300_000 }, async () => {
  await retryIntegration(runSmokeAttempt, { attempts: 2, delayMs: 2_000 });
});
