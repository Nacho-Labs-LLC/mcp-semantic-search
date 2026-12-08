import {
  SemanticSearch,
  StoreCorruptError,
  type EmbeddingProvider,
  type SemanticSearchOptions,
} from '@nacho-labs/nachos-embeddings';
import { readFile, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export interface EmbeddingIdentity {
  engine: string;
  provider: string;
  model: string;
  settings: Record<string, unknown>;
}
export type StoredDocument = ReturnType<SemanticSearch['export']>[number];
interface StoreEnvelope {
  format: 'mcp-semantic-store/1';
  embedding: EmbeddingIdentity & { dimensions: number };
  documents: StoredDocument[];
}

export class StoreCompatibilityError extends Error {
  constructor(path: string, reason: string) {
    super(
      `Store compatibility check failed for "${path}": ${reason}. The existing file was not rewritten by this operation. ` +
        'Keep the original file and use --reindex-from ORIGINAL --store NEW_PATH to create a separate index; see README.md.',
    );
    this.name = 'StoreCompatibilityError';
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Also used by explicit reindex: validate all source records before embedding anything. */
export function parseDocuments(value: unknown, path: string): StoredDocument[] {
  if (
    !Array.isArray(value) ||
    value.some(
      (doc) =>
        !doc ||
        typeof doc !== 'object' ||
        typeof doc.id !== 'string' ||
        typeof doc.text !== 'string' ||
        !Array.isArray(doc.vector) ||
        doc.vector.length === 0 ||
        doc.vector.some((n: unknown) => typeof n !== 'number' || !Number.isFinite(n)),
    )
  ) {
    throw new StoreCorruptError(path, 'expected documents with ids, text and finite nonempty vectors');
  }
  if (new Set(value.map((doc) => doc.id)).size !== value.length) {
    throw new StoreCorruptError(path, 'duplicate document ids');
  }
  return value;
}

export function parseJson(raw: string, path: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new StoreCorruptError(path, 'invalid JSON', error);
  }
}

/** One atomic file binds vectors to identity; no independently writable metadata sidecar. */
async function writeAtomic(path: string, data: StoreEnvelope): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(data, null, 2));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** MCP-local persistence boundary. The upstream engine is deliberately memory-only. */
export class CompatibleSearch {
  private readonly searchEngine: SemanticSearch;
  private embedding?: StoreEnvelope['embedding'];
  private ready = false;
  private tail: Promise<unknown> = Promise.resolve();
  private original: string | undefined;

  constructor(
    private readonly provider: EmbeddingProvider,
    private readonly identity: EmbeddingIdentity,
    private readonly path: string,
    private readonly options: SemanticSearchOptions = {},
  ) {
    this.searchEngine = new SemanticSearch({
      ...options,
      provider,
      autoSave: false,
      storePath: undefined,
      loadOnInit: false,
    });
  }

  async init(): Promise<void> {
    if (this.ready) return;
    let documents: StoredDocument[] = [];
    let stored: StoreEnvelope | undefined;
    this.original = await readOptional(this.path);
    if (this.original !== undefined) {
      // Compatibility refusals are NOT corruption and must never enter quarantine.
      let value: unknown;
      try {
        value = parseJson(this.original, this.path);
      } catch (error) {
        if (!(error instanceof StoreCorruptError) || this.options.onCorruptStore !== 'quarantine') throw error;
        await rename(this.path, `${this.path}.corrupt-${randomUUID()}`);
        this.original = undefined;
      }
      if (this.original !== undefined) {
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          (value as StoreEnvelope).format !== 'mcp-semantic-store/1'
        ) {
          throw new StoreCompatibilityError(this.path, 'untagged legacy store or unsupported format');
        }
        stored = value as StoreEnvelope;
        const { dimensions, ...identity } = stored.embedding ?? {};
        if (!isDeepStrictEqual(identity, this.identity)) {
          throw new StoreCompatibilityError(this.path, 'provider, model or embedding configuration differs');
        }
        if (!Number.isSafeInteger(dimensions) || dimensions <= 0) {
          throw new StoreCompatibilityError(this.path, 'invalid embedding dimension');
        }
        documents = parseDocuments(stored.documents, this.path);
        if (documents.some((doc) => doc.vector.length !== dimensions)) {
          throw new StoreCompatibilityError(this.path, 'stored vector dimensions differ from identity');
        }
      }
    }
    // Reject legacy/config mismatches before model download or Bedrock initialization.
    await this.searchEngine.init();
    const dimensions = await this.provider.getDimension();
    if (dimensions === null || !Number.isSafeInteger(dimensions) || dimensions <= 0) {
      throw new StoreCompatibilityError(this.path, 'provider did not report a valid dimension');
    }
    if (stored && stored.embedding.dimensions !== dimensions) {
      throw new StoreCompatibilityError(this.path, 'current provider dimension differs');
    }
    this.embedding = { ...this.identity, dimensions };
    this.searchEngine.import(documents);
    this.ready = true;
  }

  private assertReady(): void {
    if (!this.ready)
      throw new Error('Compatible store is not initialized or a persistence operation failed; reopen before use');
  }
  private async save(): Promise<void> {
    if ((await readOptional(this.path)) !== this.original) {
      throw new StoreCompatibilityError(
        this.path,
        'file changed outside this process; stop all other writers and reopen',
      );
    }
    const documents = this.searchEngine.export();
    parseDocuments(documents, this.path);
    if (documents.some((doc) => doc.vector.length !== this.embedding!.dimensions)) {
      throw new StoreCompatibilityError(this.path, 'provider returned an unexpected vector dimension');
    }
    const envelope: StoreEnvelope = { format: 'mcp-semantic-store/1', embedding: this.embedding!, documents };
    await writeAtomic(this.path, envelope);
    this.original = JSON.stringify(envelope, null, 2);
  }
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const job = this.tail.then(async () => {
      this.assertReady();
      try {
        const result = await operation();
        await this.save();
        return result;
      } catch (error) {
        // Do not serve in-memory state after an unknown/failed persistence outcome.
        this.ready = false;
        throw error;
      }
    });
    this.tail = job.catch(() => undefined);
    return job;
  }
  addDocument(doc: Parameters<SemanticSearch['addDocument']>[0]) {
    return this.mutate(() => this.searchEngine.addDocument(doc));
  }
  addDocuments(docs: Parameters<SemanticSearch['addDocuments']>[0]) {
    return this.mutate(() => this.searchEngine.addDocuments(docs));
  }
  remove(id: string) {
    return this.mutate(() => this.searchEngine.remove(id));
  }
  clear() {
    return this.mutate(() => this.searchEngine.clear());
  }
  async search(...args: Parameters<SemanticSearch['search']>) {
    await this.tail;
    this.assertReady();
    return this.searchEngine.search(...args);
  }
  size() {
    this.assertReady();
    return this.searchEngine.size();
  }
  export(): StoredDocument[] {
    this.assertReady();
    return this.searchEngine.export();
  }
}
