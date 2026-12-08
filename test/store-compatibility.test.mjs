import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout, clearTimeout } from 'node:timers';
import { TransformersProvider } from '@nacho-labs/nachos-embeddings';
import { CompatibleSearch, StoreCompatibilityError } from '../dist/store-compatibility.js';
import { createEmbeddingProvider, transformersIdentity } from '../dist/embedding-identity.js';
import { getConfig } from '../dist/config.js';
import { reindexStore } from '../dist/reindex.js';

// Synthetic two-dimensional vectors, NOT model inference or live AWS evidence.
function fake({ dimensions = 2, fail = false } = {}) {
  return {
    name: 'synthetic',
    calls: [],
    async init() {
      this.calls.push('init');
    },
    isInitialized: () => true,
    getModelId: () => 'synthetic-e5-fixture',
    getDimension: async () => dimensions,
    async embed(_text, options) {
      this.calls.push(options?.type);
      if (fail) throw new Error('synthetic interrupted embedding');
      return Array.from({ length: dimensions }, (_, i) => (i === 0 ? 1 : 0));
    },
    async embedBatch(texts, options) {
      return Promise.all(texts.map((text) => this.embed(text, options)));
    },
  };
}
const identity = {
  engine: 'synthetic/1',
  provider: 'synthetic',
  model: 'synthetic-e5-fixture',
  settings: {
    pooling: 'mean',
    documentPrefix: 'passage: ',
    queryPrefix: 'query: ',
    normalize: true,
    dtype: 'fp32',
    maxLength: null,
  },
};
const document = {
  id: 'new',
  text: 'Synthetic document',
  metadata: { kind: 'fixture', tags: ['synthetic'], timestamp: 123456, custom: true },
};
async function temporary(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-identity-'));
  try {
    await fn(dir, join(dir, 'store.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const legacy = new URL('./fixtures/store-embeddings-0.6.json', import.meta.url);

test('reject untagged persisted vectors before query or append, preserving bytes', async () => {
  await temporary(async (_dir, path) => {
    const bytes = await readFile(legacy, 'utf8');
    await writeFile(path, bytes);
    const provider = fake();
    const search = new CompatibleSearch(provider, identity, path, { onCorruptStore: 'quarantine' });
    await assert.rejects(search.init(), /compatib|reindex/i);
    await assert.rejects(search.search('old'), /not initialized/);
    await assert.rejects(search.addDocument(document), /not initialized/);
    assert.deepEqual(provider.calls, [], 'fail before inference, including dimension probe');
    assert.equal(await readFile(path, 'utf8'), bytes);
    assert.deepEqual(await readdir(_dir), ['store.json'], 'no quarantine or sidecar for incompatible vectors');
  });
});

test('new store atomically tags vectors; reopen, query, append, remove, clear and reopen empty', async () => {
  await temporary(async (_dir, path) => {
    const provider = fake();
    const search = new CompatibleSearch(provider, identity, path, { deduplicate: 'off' });
    await search.init();
    await Promise.all([search.addDocument(document), search.addDocument({ id: 'second', text: 'Second fixture' })]);
    const store = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(store.format, 'mcp-semantic-store/1');
    assert.deepEqual(store.embedding, { ...identity, dimensions: 2 });
    assert.equal(store.documents.length, 2);
    assert.ok(provider.calls.includes('document'));
    const reopenedProvider = fake();
    const reopened = new CompatibleSearch(reopenedProvider, identity, path, { deduplicate: 'off' });
    await reopened.init();
    const results = await reopened.search('query', { minSimilarity: 0 });
    assert.equal(results.length, 2);
    assert.ok(reopenedProvider.calls.includes('query'));
    await reopened.addDocument({ id: 'third', text: 'Third fixture' });
    assert.equal(reopened.size(), 3);
    assert.equal(await reopened.remove('second'), true);
    await reopened.clear();
    const empty = new CompatibleSearch(fake(), identity, path);
    await empty.init();
    assert.equal(empty.size(), 0);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).documents, []);
    assert.equal((await lstat(path)).mode & 0o777, 0o600);
  });
});

for (const [name, change] of [
  [
    'engine',
    (c) => {
      c.engine = 'synthetic/2';
    },
  ],
  [
    'provider',
    (c) => {
      c.provider = 'another';
    },
  ],
  [
    'model',
    (c) => {
      c.model = 'synthetic-new-model';
    },
  ],
  ...['transformersVersion', 'pooling', 'documentPrefix', 'queryPrefix', 'normalize', 'dtype', 'maxLength'].map(
    (key) => [
      key,
      (c) => {
        c.settings[key] = 'changed';
      },
    ],
  ),
]) {
  test(`reject changed ${name} before model initialization and preserve bytes`, async () => {
    await temporary(async (_dir, path) => {
      const search = new CompatibleSearch(fake(), identity, path);
      await search.init();
      await search.addDocument(document);
      const bytes = await readFile(path, 'utf8');
      const changed = JSON.parse(JSON.stringify(identity));
      change(changed);
      const provider = fake();
      await assert.rejects(new CompatibleSearch(provider, changed, path).init(), StoreCompatibilityError);
      assert.deepEqual(provider.calls, []);
      assert.equal(await readFile(path, 'utf8'), bytes);
    });
  });
}

test('reject changed provider dimension, mixed stored dimensions, unsupported or missing identity', async () => {
  await temporary(async (_dir, path) => {
    const search = new CompatibleSearch(fake(), identity, path);
    await search.init();
    await search.addDocument(document);
    const bytes = await readFile(path, 'utf8');
    await assert.rejects(new CompatibleSearch(fake({ dimensions: 3 }), identity, path).init(), /dimension differs/);
    assert.equal(await readFile(path, 'utf8'), bytes);
    for (const mutate of [
      (v) => {
        v.documents[0].vector = [1, 0, 0];
      },
      (v) => {
        delete v.embedding;
      },
      (v) => {
        v.format = 'future/2';
      },
    ]) {
      const value = JSON.parse(bytes);
      mutate(value);
      const damaged = JSON.stringify(value);
      await writeFile(path, damaged);
      await assert.rejects(
        new CompatibleSearch(fake(), identity, path, { onCorruptStore: 'quarantine' }).init(),
        /compatib/i,
      );
      assert.equal(await readFile(path, 'utf8'), damaged);
    }
  });
});

test('malformed JSON preserves data by default; explicit quarantine retains original bytes', async () => {
  await temporary(async (dir, path) => {
    await writeFile(path, '{ broken');
    await assert.rejects(new CompatibleSearch(fake(), identity, path).init(), /corrupt/);
    assert.equal(await readFile(path, 'utf8'), '{ broken');
    const search = new CompatibleSearch(fake(), identity, path, { onCorruptStore: 'quarantine' });
    await search.init();
    const backup = (await readdir(dir)).find((file) => file.includes('.corrupt-'));
    assert.ok(backup);
    assert.equal(await readFile(join(dir, backup), 'utf8'), '{ broken');
    await search.addDocument(document);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).documents.length, 1);
  });
});

test('refuse external file replacement; failed persistence poisons reads and writes', async () => {
  await temporary(async (_dir, path) => {
    const search = new CompatibleSearch(fake(), identity, path);
    await search.init();
    await search.addDocument(document);
    await writeFile(path, 'external bytes');
    await assert.rejects(search.addDocument({ id: 'another', text: 'Another' }), /file changed/);
    await assert.rejects(search.search('query'), /persistence operation failed/);
    await assert.rejects(search.clear(), /persistence operation failed/);
    assert.equal(await readFile(path, 'utf8'), 'external bytes');
  });
});

test('copy-only reindex preserves ids/text/metadata/chunks; original immutable; reopens and queries', async () => {
  await temporary(async (dir, path) => {
    const source = join(dir, 'old.json');
    const bytes = await readFile(legacy, 'utf8');
    await writeFile(source, bytes);
    assert.equal(await reindexStore(source, path, fake(), identity), 2);
    assert.equal(await readFile(source, 'utf8'), bytes);
    const migrated = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(
      migrated.documents.map(({ id, text, metadata }) => ({ id, text, metadata })),
      JSON.parse(bytes).map(({ id, text, metadata }) => ({ id, text, metadata })),
    );
    assert.ok(migrated.documents.every((d) => d.vector[0] === 1 && d.vector[1] === 0));
    const reopened = new CompatibleSearch(fake(), identity, path);
    await reopened.init();
    assert.equal((await reopened.search('fixture', { minSimilarity: 0 })).length, 2);
    await reopened.addDocument(document);
    assert.equal(reopened.size(), 3);
    const second = join(dir, 'second.json');
    assert.equal(await reindexStore(path, second, fake(), identity), 3, 'tagged-to-tagged config migration');
  });
});

test('interrupted/failed reindex never publishes partial destination, never changes source, retry succeeds', async () => {
  await temporary(async (dir, path) => {
    const source = join(dir, 'old.json');
    const bytes = await readFile(legacy, 'utf8');
    await writeFile(source, bytes);
    await assert.rejects(reindexStore(source, path, fake({ fail: true }), identity), /interrupted/);
    await assert.rejects(lstat(path), { code: 'ENOENT' });
    assert.equal(await readFile(source, 'utf8'), bytes);
    assert.deepEqual(await readdir(dir), ['old.json']);
    assert.equal(await reindexStore(source, path, fake(), identity), 2);
    const complete = await readFile(path, 'utf8');
    await assert.rejects(reindexStore(source, path, fake(), identity), /already exists/);
    await assert.rejects(reindexStore(source, source, fake(), identity), /NEW destination/);
    assert.equal(await readFile(path, 'utf8'), complete);
    assert.equal(await readFile(source, 'utf8'), bytes);
  });
});

test('destination created during reindex is not overwritten', async () => {
  await temporary(async (dir, path) => {
    const source = join(dir, 'old.json');
    await writeFile(source, await readFile(legacy));
    const provider = fake();
    provider.init = async () => {
      await writeFile(path, 'racing user data');
    };
    await assert.rejects(reindexStore(source, path, provider, identity), { code: 'EEXIST' });
    assert.equal(await readFile(path, 'utf8'), 'racing user data');
  });
});

test('preserved current fixture reopens without retagging or rewriting and accepts new documents', async () => {
  await temporary(async (_dir, path) => {
    const bytes = await readFile(new URL('./fixtures/store-mcp-v1-synthetic.json', import.meta.url), 'utf8');
    await writeFile(path, bytes);
    const search = new CompatibleSearch(fake(), identity, path);
    await search.init();
    assert.equal(search.size(), 2);
    assert.equal((await search.search('fixture', { minSimilarity: 0 })).length, 2);
    assert.equal(await readFile(path, 'utf8'), bytes, 'read-only open/query never rewrites provenance');
    await search.addDocument(document);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).documents.length, 3);
  });
});

test(
  'actual process interruption during reindex leaves source intact and destination absent',
  { timeout: 15_000 },
  async () => {
    await temporary(async (dir, path) => {
      const source = join(dir, 'old.json');
      const bytes = await readFile(legacy, 'utf8');
      await writeFile(source, bytes);
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('./fixtures/reindex-interrupted.mjs', import.meta.url)), source, path],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const exited = once(child, 'exit');
      let timer;
      try {
        await Promise.race([
          new Promise((resolve) =>
            child.stdout.on('data', (chunk) => {
              if (String(chunk).includes('EMBEDDING_STARTED')) resolve();
            }),
          ),
          new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Synthetic reindex child did not start')), 10_000);
          }),
        ]);
        child.kill('SIGKILL');
        const [code, signal] = await exited;
        assert.equal(code, null);
        assert.equal(signal, 'SIGKILL');
        await assert.rejects(lstat(path), { code: 'ENOENT' });
        assert.equal(await readFile(source, 'utf8'), bytes);
        assert.ok((await readdir(dir)).some((name) => name.startsWith('.mcp-reindex-')));
        assert.equal(await reindexStore(source, path, fake(), identity), 2, 'retry ignores abandoned staging');
      } finally {
        clearTimeout(timer);
        child.kill('SIGKILL');
        await exited;
      }
    });
  },
);

test('actual Transformers preprocessing uses recorded pooling/prefix/normalization semantics with synthetic tensor output', async () => {
  for (const [model, expectedPooling, prefix] of [
    ['Xenova/e5-small-v2', 'mean', 'query: '],
    ['Xenova/bge-small-en-v1.5', 'cls', 'Represent this sentence for searching relevant passages: '],
    ['nomic-ai/nomic-embed-text-v1.5', 'mean', 'search_query: '],
  ]) {
    const provider = new TransformersProvider({ model });
    const calls = [];
    // Inject only the inference tensor boundary: real provider prepare/callOptions/finish run.
    provider.pipeline = async (input, options) => {
      calls.push({ input, options });
      return { data: new Float32Array([1, 2, 3]) };
    };
    provider.initialized = true;
    const vector = await provider.embed('example', { type: 'query' });
    assert.equal(calls[0].input, prefix + 'example');
    assert.equal(calls[0].options.pooling, expectedPooling);
    assert.equal(calls[0].options.normalize, !model.includes('nomic'));
    if (model.includes('nomic')) {
      assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-10, 'actual nomic post-pooling layer-norm/L2 path');
      assert.ok(Math.abs(vector.reduce((sum, n) => sum + n, 0)) < 1e-10);
    }
    await provider.embed('example', { type: 'document' });
    assert.equal(calls[1].input, provider.getConfig().documentPrefix + 'example');
  }
});

test('actual resolved Transformers profiles and overrides are part of identity; cache path is not', () => {
  for (const [model, pooling, query, documentPrefix] of [
    ['Xenova/all-MiniLM-L6-v2', 'mean', '', ''],
    ['Xenova/e5-small-v2', 'mean', 'query: ', 'passage: '],
    ['Xenova/bge-small-en-v1.5', 'cls', 'Represent this sentence for searching relevant passages: ', ''],
    ['nomic-ai/nomic-embed-text-v1.5', 'mean', 'search_query: ', 'search_document: '],
  ]) {
    const provider = new TransformersProvider({ model });
    const id = transformersIdentity(provider);
    assert.equal(id.settings.pooling, pooling);
    assert.equal(id.settings.queryPrefix, query);
    assert.equal(id.settings.documentPrefix, documentPrefix);
    assert.equal(id.settings.normalize, true);
    const cached = new TransformersProvider({ model, cacheDir: '/synthetic-cache-only' });
    assert.deepEqual(transformersIdentity(cached), id);
    for (const override of [
      { pooling: pooling === 'cls' ? 'mean' : 'cls' },
      { queryPrefix: 'other' },
      { documentPrefix: 'other' },
      { normalize: false },
      { dtype: 'q8' },
      { maxLength: 42 },
    ]) {
      assert.notDeepEqual(transformersIdentity(new TransformersProvider({ model, ...override })), id);
    }
  }
});

test('production factory defaults remain unchanged; Bedrock identity changes without resolving credentials', async () => {
  const config = getConfig([], {});
  const local = await createEmbeddingProvider(config);
  assert.equal(local.identity.model, 'Xenova/all-MiniLM-L6-v2');
  assert.equal(local.provider.isInitialized(), false);
  const bedrock = await createEmbeddingProvider({ ...config, provider: 'bedrock' });
  assert.equal(bedrock.identity.model, 'amazon.titan-embed-text-v2:0');
  assert.equal(bedrock.provider.isInitialized(), false);
  assert.equal(bedrock.identity.settings.modelOptions.dimensions, 1024);
  for (const override of [{ bedrockRegion: 'us-west-2' }, { bedrockDimensions: 256 }]) {
    const changed = await createEmbeddingProvider({ ...config, provider: 'bedrock', ...override });
    assert.notDeepEqual(changed.identity, bedrock.identity);
  }
  const profile = await createEmbeddingProvider({
    ...config,
    provider: 'bedrock',
    bedrockProfile: 'synthetic-never-resolved',
  });
  assert.deepEqual(
    profile.identity,
    bedrock.identity,
    'credential selector is not embedding semantics or persisted secret',
  );
  assert.doesNotMatch(JSON.stringify(profile.identity), /credentials|profile|secret/i);
});
