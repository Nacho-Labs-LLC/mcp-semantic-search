import { link, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { EmbeddingProvider } from '@nacho-labs/nachos-embeddings';
import { CompatibleSearch, parseDocuments, parseJson, type EmbeddingIdentity } from './store-compatibility.js';

/** Explicit copy-only migration. Destination appears only after every embedding and save succeeds. */
export async function reindexStore(
  source: string,
  destination: string,
  provider: EmbeddingProvider,
  identity: EmbeddingIdentity,
): Promise<number> {
  source = resolve(source);
  destination = resolve(destination);
  if (source === destination) throw new Error('Reindex requires a NEW destination; the original is never overwritten');
  try {
    await lstat(destination);
    throw new Error('Reindex destination already exists; choose a NEW path');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const value = parseJson(await readFile(source, 'utf8'), source);
  const records = Array.isArray(value)
    ? value
    : value &&
        typeof value === 'object' &&
        'format' in value &&
        value.format === 'mcp-semantic-store/1' &&
        'documents' in value
      ? value.documents
      : undefined;
  const documents = parseDocuments(records, source);
  await mkdir(dirname(destination), { recursive: true });
  const stage = await mkdtemp(join(dirname(destination), '.mcp-reindex-'));
  try {
    const path = join(stage, 'store.json');
    const search = new CompatibleSearch(provider, identity, path, {
      autoChunk: false,
      deduplicate: 'off',
      temporalBoost: false,
    });
    await search.init();
    await search.addDocuments(documents.map(({ id, text, metadata }) => ({ id, text, metadata })));
    if (search.size() !== documents.length)
      throw new Error('Reindex document count mismatch; destination not published');
    // Atomic, no-clobber publication on the same filesystem. Never rename over user data.
    await link(path, destination);
    return search.size();
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
