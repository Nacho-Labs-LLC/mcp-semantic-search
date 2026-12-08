#!/usr/bin/env node
// Storage selection is independent of local embedding-provider selection.
const index = process.argv.indexOf('--storage');
const storage = process.env.MCP_SEMANTIC_STORAGE ?? (index < 0 ? 'local' : process.argv[index + 1]);
if (process.argv.includes('--reindex-from')) {
  if (storage !== 'local') throw new Error('Reindex is supported only for local file storage');
  const sourceIndex = process.argv.indexOf('--reindex-from');
  const source = process.argv[sourceIndex + 1];
  if (!source || source.startsWith('--')) throw new Error('--reindex-from requires a source path');
  const { getConfig } = await import('./config.js');
  const { createEmbeddingProvider } = await import('./embedding-identity.js');
  const { reindexStore } = await import('./reindex.js');
  const config = getConfig();
  const { provider, identity } = await createEmbeddingProvider(config);
  try {
    const count = await reindexStore(source, config.storePath, provider, identity);
    console.error(
      `Reindexed ${count} documents to ${config.storePath}. Original unchanged; verify before switching clients.`,
    );
  } finally {
    await provider.dispose?.();
  }
} else if (storage === 'remote') await import('./remote-index.js');
else if (storage === 'local') await import('./local-index.js');
else throw new Error('Unsupported storage mode');
export {};
