# @nacho-labs/mcp-semantic-search

MCP server that gives AI coding tools persistent semantic memory. Index
decisions, patterns, and project context — recall them by meaning, not keywords.

Powered by [@nacho-labs/nachos-embeddings](https://github.com/nacho-labs-llc/nachos-embeddings).
Local mode uses Transformers.js by default (initial model download required). Optional Bedrock sends data to AWS and may incur charges. Opt-in [remote storage](REMOTE.md) uses nachos-server API v2 for storage, embeddings, retrieval and authorization; it exposes `nachos_remote` and UUID resources instead of local `semantic_*` tools, with no history/batch/reconciliation parity or stale fallback. Quickstart/features below are local unless marked otherwise. Candidate0.6.0 is unpublished; version strings are not registry availability.

## Prerequisites

- **Node.js 20.9+**
- **Internet on first run** to download the embedding model (~25MB, cached in a per-user directory)

## Quick start

### Claude Code

```bash
claude mcp add --transport stdio semantic-search -- npx @nacho-labs/mcp-semantic-search
```

### Cursor / VS Code / any MCP client

Add to your MCP config (`.mcp.json`, `mcp.json`, or client-specific config):

```json
{
  "mcpServers": {
    "semantic-search": {
      "type": "stdio",
      "command": "npx",
      "args": ["@nacho-labs/mcp-semantic-search"]
    }
  }
}
```

That's it. Your AI tool now has seven semantic memory tools.

## Tools

| Tool                   | Description                                            |
| ---------------------- | ------------------------------------------------------ |
| `semantic_health`      | Check server health, metrics, and active configuration |
| `semantic_search`      | Search indexed documents by meaning                    |
| `semantic_index`       | Add a document to the index                            |
| `semantic_index_batch` | Add multiple documents at once                         |
| `semantic_remove`      | Remove a document by ID                                |
| `semantic_stats`       | Get index size, store location, and config             |
| `semantic_clear`       | Remove all documents (requires confirmation)           |

## What it does

```text
You ask Claude: "How do we handle rate limiting?"
                 |
Claude calls:    semantic_search("rate limiting")
                 |
Server embeds:   query -> 384-dimension vector
                 |
Cosine search:   against all indexed vectors
                 |
Returns:         "We throttle API requests using sliding windows..."
                 (matched by meaning, not keywords)
```

The embedding model understands meaning:

| Query            | Finds                                             |
| ---------------- | ------------------------------------------------- |
| "rate limiting"  | "We throttle API requests using sliding windows"  |
| "how to deploy"  | "Production runs via docker compose up with..."   |
| "error handling" | "We use Result types instead of try/catch for..." |

## What to index

High-value content for project memory:

**Architecture decisions** — "We chose PostgreSQL over DynamoDB because we need
complex joins for the reporting module."

**Code patterns** — "Authentication middleware is in src/middleware/auth.ts.
Uses JWT with RS256, tokens expire after 1 hour, refresh tokens after 30 days."

**Conventions** — "All API endpoints return { data, error, meta } shape.
Errors use RFC 7807 problem details format."

**Debugging insights** — "If the worker queue backs up, check Redis memory.
The default maxmemory-policy is noeviction which causes write failures."

## Configuration

### CLI arguments

```bash
npx @nacho-labs/mcp-semantic-search \
  --store /path/to/store.json \
  --similarity 0.5 \
  --model Xenova/all-mpnet-base-v2 \
  --cache-dir /tmp/models
```

### Environment variables

| Variable                              | Description                                                                    | Default                    |
| ------------------------------------- | ------------------------------------------------------------------------------ | -------------------------- |
| `MCP_SEMANTIC_STORE`                  | Path to persistence file                                                       | `.semantic-store.json`     |
| `MCP_SEMANTIC_SIMILARITY`             | Min similarity threshold (0-1)                                                 | `0.4`                      |
| `MCP_SEMANTIC_MODEL`                  | Embedding model                                                                | `Xenova/all-MiniLM-L6-v2`  |
| `MCP_SEMANTIC_CACHE_DIR`              | Model cache directory                                                          | per-user cache (see below) |
| `MCP_SEMANTIC_ON_CORRUPT_STORE`       | `throw` or `quarantine` when the store file is corrupt                         | `throw`                    |
| `MCP_SEMANTIC_DEDUPLICATE_EXACT`      | Exact-duplicate detection (maps to `deduplicate: 'normalized'`)                | `true`                     |
| `MCP_SEMANTIC_DEDUPLICATE_SIMILARITY` | Near-duplicate threshold; `> 0` takes precedence over exact (`{ similarity }`) | `0.95`                     |

Both dedup settings off (`false` and `0`) disables deduplication.

### Model cache

Unless `MCP_SEMANTIC_CACHE_DIR` is set, models are cached per user and shared
across projects: `$NACHOS_EMBEDDINGS_CACHE`, else the XDG cache directory, else
`~/.cache/nachos-embeddings`. Earlier versions used `.cache/transformers` in the
working directory; set `MCP_SEMANTIC_CACHE_DIR` to that path to keep using an
existing cache instead of re-downloading (~90MB).

### Corrupt store

If the store file cannot be parsed, the server exits with a non-zero status and
a message naming the file; it does not retry. Repair or delete the file, or set
`MCP_SEMANTIC_ON_CORRUPT_STORE=quarantine` to rename the corrupt file aside and
start with an empty index.

### With environment variables in MCP config

```json
{
  "mcpServers": {
    "semantic-search": {
      "type": "stdio",
      "command": "npx",
      "args": ["@nacho-labs/mcp-semantic-search"],
      "env": {
        "MCP_SEMANTIC_STORE": "/home/user/.semantic-memory/project.json",
        "MCP_SEMANTIC_SIMILARITY": "0.5"
      }
    }
  }
}
```

## Performance

| Operation                     | Time     |
| ----------------------------- | -------- |
| Server startup (model cached) | ~500ms   |
| Server startup (first run)    | ~2-5s    |
| Index a document              | ~10-50ms |
| Search 1000 documents         | ~5-10ms  |

**Memory:** ~100MB for model + ~1.5KB per document.

The in-memory store works well up to ~10K documents. Beyond that, consider a
dedicated vector database.

## Persistence

The index is saved to disk automatically after every write operation (index,
remove, clear). On startup, the server loads the existing store if present.

Default location: `.semantic-store.json` in the working directory.

## How it's built

This MCP server is a thin wrapper around two packages:

- **[@nacho-labs/nachos-embeddings](https://www.npmjs.com/package/@nacho-labs/nachos-embeddings)** — Local vector embeddings and semantic search
- **[@modelcontextprotocol/sdk](https://www.npmjs.com/package/@modelcontextprotocol/sdk)** — Official MCP TypeScript SDK

The embeddings package can also be used directly in your own code. See its
[README](https://github.com/nacho-labs-llc/nachos-embeddings) for the
standalone API.

## Development

### Storage and metadata boundary

`MCP_SEMANTIC_STORAGE` (or `--storage`) selects local or remote; environment values take precedence. Local uses the configured JSON index. `MCP_SEMANTIC_PROVIDER` / `--provider` selects local embeddings (transformers/bedrock), not storage. Remote requires absolute `MCP_SEMANTIC_REMOTE_HOME`, that home's nachos/config.json and named .env token; local model/store options do not configure server access or embeddings. See [REMOTE.md](REMOTE.md). No billed provider is needed for default tests.

Both index tools validate reserved metadata before persistent mutation: timestamp
is an integer epoch-millisecond date within JavaScript's valid Date range; tags is
a string array; kind/parentId are strings; chunkIndex is a nonnegative integer.
Custom string/finite-number/boolean/string-array fields remain compatible. Limits
are 100 fields, 256-character keys, 100 array items, one million characters per
string and one million serialized metadata characters in total. This does not
repair malformed metadata already present in legacy stores.

Product runtime remains **Node.js 20.9+**. Use Node 24 for development lint tooling
(Babel 8/ESLint 10), formatting and publication checks. CI runs runtime build/types,
unit and actual model integration on Node 20 and 24; modern lint/format only on 24.
The documented format check and CI use the same checkout-native line-ending policy.

```bash
git clone https://github.com/nacho-labs-llc/mcp-semantic-search.git
cd mcp-semantic-search
npm install
npm run build
npm start
```

### Quality checks

```bash
npm run format:check
npm run lint
npm run typecheck
npm test
npm run test:integration
```

`npm test` runs deterministic unit/contract tests only; it builds the
server but does not download a model.

`npm run test:integration` runs the network/model-backed compiled MCP stdio
smoke. It builds `dist/`, starts the server with `StdioClientTransport`, lists
tools, calls `semantic_health`, then indexes and searches a real document.

The integration smoke uses the real default Transformers.js provider. On its
first run, it needs internet access to download the model (about 25 MB); later
runs can reuse the configured model cache. Unprivileged CI caches that directory
between runs; the publisher deliberately does not restore/save package or model
caches. Network availability is required on a cache miss. The quarantine test waits
for the supported verbose Ready signal after actual model initialization and stdio
connection, with a 180-second deadline and child cleanup, not a fixed 8-second kill.
Without MCP_SEMANTIC_TEST_CACHE_DIR, integration cases use fresh disposable caches.

## License

MIT
