/**
 * RemoteSemanticSearch — presents the subset of @nacho-labs/nachos-embeddings'
 * SemanticSearch surface that index.ts actually uses, backed by nachos-server
 * (the company-brain HTTP API) instead of a local JSON file.
 *
 * This is the "mcp-semantic-search remote mode" piece of the company-brain
 * design (~/.hermes/plans/2026-12-07_153300-nachos-v1-company-brain.md):
 * Claude Code/Codex/Cursor already install mcp-semantic-search via `claude mcp
 * add` / `.mcp.json` — pointing the SAME package at a server URL + token
 * means they share the identical memory Hermes gateways use through
 * RemoteHTTPStore, with zero new install story.
 *
 * Known, deliberate feature gaps vs local SemanticSearch (document these to
 * users, don't silently drop functionality):
 *   - Arbitrary metadata is NOT supported. nachos-server's schema has a
 *     `category` column, not a generic JSON metadata bag. Only
 *     `metadata.kind` round-trips (mapped to/from `category`); `tags`,
 *     `since`, `parentId`, and anything else in a caller's metadata object
 *     is accepted on write but silently has nowhere to live server-side,
 *     and `search`'s `tags`/`since` filters never match anything remotely.
 *   - `clear()` is NOT implemented. In local mode it wipes one person's
 *     file; in remote mode "clear everything this principal can see" could
 *     delete common/team entries that aren't solely theirs to destroy. This
 *     throws rather than guessing at a safer scope.
 *   - No chunking/dedup — those are index-time features of local
 *     SemanticSearch's embedder pipeline; nachos-server does its own
 *     embedding server-side and has no equivalent yet.
 */

export interface RemoteDocument {
  id: string;
  text: string;
  metadata?: Record<string, unknown> | undefined;
}

export interface RemoteSearchOptions {
  limit?: number;
  minSimilarity?: number;
  filter?: (metadata?: Record<string, unknown>) => boolean;
}

export interface RemoteSearchResult {
  id: string;
  text: string;
  similarity: number;
  metadata?: Record<string, unknown>;
}

interface ServerEntry {
  key: string;
  title: string;
  summary: string;
  category: string;
  body: string;
  visibility: string;
  teamId: string | null;
  createdAt: string;
  updatedAt: string;
}

const REQUEST_TIMEOUT_MS = 8_000;

export class RemoteSemanticSearch {
  private readonly baseUrl: string;
  private readonly token: string;
  private lastKnownSize = 0;
  // export() must be SYNCHRONOUS to match SemanticSearch's signature (several
  // call sites in index.ts call it from non-async functions). Cache refreshed
  // on init() and after every write THIS instance makes; writes from other
  // principals/processes won't appear here until the next refresh. The
  // resources/* MCP surface (manifest/stats/document browsing) can lag by
  // design; semantic_search/semantic_index/semantic_remove always hit the
  // server live and are never affected by this cache.
  private cachedExport: Array<{ id: string; text: string; metadata?: Record<string, unknown> }> = [];

  constructor(baseUrl: string, token: string) {
    if (!baseUrl) throw new Error('RemoteSemanticSearch requires a base URL (MCP_SEMANTIC_REMOTE_URL)');
    if (!token) throw new Error('RemoteSemanticSearch requires a token (MCP_SEMANTIC_REMOTE_TOKEN)');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`nachos-server ${method} ${path} -> ${res.status}: ${text}`);
      }
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clearTimeout(timeout);
    }
  }

  async init(): Promise<void> {
    // Warm the size counter and fail fast if the server is unreachable --
    // better to know at startup than on the first tool call.
    await this.refreshExportCache();
  }

  private async refreshExportCache(): Promise<void> {
    const payload = await this.request<{ entries: ServerEntry[] }>('GET', '/v1/entries');
    this.lastKnownSize = payload.entries.length;
    this.cachedExport = payload.entries.map((e) => ({ id: e.key, text: e.body, metadata: { kind: e.category } }));
  }

  size(): number {
    return this.lastKnownSize;
  }

  isInitialized(): boolean {
    return true;
  }

  async addDocument(doc: RemoteDocument): Promise<void> {
    const kind = typeof doc.metadata?.kind === 'string' ? (doc.metadata.kind as string) : 'general';
    await this.request('POST', '/v1/entries', {
      key: doc.id,
      title: doc.id,
      summary: firstLine(doc.text) || doc.id,
      category: kind,
      body: doc.text,
    });
    await this.refreshExportCache();
  }

  async addDocuments(docs: RemoteDocument[]): Promise<void> {
    for (const doc of docs) {
      await this.addDocument(doc);
      // nachos-server rate-limits per principal; a few ms between calls in a
      // batch keeps bulk indexing from tripping it the way the untouched
      // Component 6 migration script did against the same server.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async remove(id: string): Promise<boolean> {
    try {
      await this.request('DELETE', `/v1/entries/${encodeURIComponent(id)}`);
      await this.refreshExportCache();
      return true;
    } catch (err) {
      if (err instanceof Error && err.message.includes('-> 404')) return false;
      throw err;
    }
  }

  async clear(): Promise<void> {
    throw new Error(
      'clear() is not supported in remote mode: this is a shared company-brain backend, and "everything ' +
        'this principal can see" is not a safe stand-in for "everything this principal owns." Remove ' +
        "entries individually via semantic_remove, or use nachos-server's admin tooling directly.",
    );
  }

  async search(query: string, options: RemoteSearchOptions = {}): Promise<RemoteSearchResult[]> {
    const params = new URLSearchParams({ q: query });
    if (options.limit) params.set('limit', String(options.limit));
    const payload = await this.request<{ results: Array<ServerEntry & { rank: number }> }>(
      'GET',
      `/v1/search?${params.toString()}`,
    );
    let results: RemoteSearchResult[] = payload.results.map((r) => ({
      id: r.key,
      text: r.body,
      similarity: r.rank,
      metadata: { kind: r.category },
    }));
    if (options.minSimilarity !== undefined) {
      results = results.filter((r) => r.similarity >= options.minSimilarity!);
    }
    if (options.filter) {
      // Client-side, same as local SemanticSearch's filter option -- but
      // applied AFTER the server's top-K ranking, so a tight filter can
      // return fewer than `limit` even when more matches exist server-side.
      results = results.filter((r) => options.filter!(r.metadata));
    }
    return results;
  }

  export(): Array<{ id: string; text: string; metadata?: Record<string, unknown> }> {
    return this.cachedExport;
  }
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ''
  );
}
