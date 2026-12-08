# Changelog

## 0.6.1 (candidate; unpublished)

- Refresh compatible runtime/development graphs, embeddings range to ^0.7.0 and sharp0.35.6. Preserve Node >=20.9.0 and compatible cross-spawn7.1.2.
- Advance pinned publisher actions, preserving least privilege, no-cache and gate-order regressions. Handshake versions derive from shipped package metadata.
- Local persistence now uses a tagged `mcp-semantic-store/1` envelope binding vectors to embedding identity. Startup conservatively refuses untagged legacy stores and incompatible identities or dimensions without rewriting or quarantining incompatible data.
- Migrate explicitly with `--reindex-from ORIGINAL --store NEW_PATH`: re-embed stored text into a separate new store, preserving IDs, text and metadata without overwriting the original or an existing destination. See README.md for configuration precedence, backup and rollback instructions; there is no automatic or in-place migration.
- The default `Xenova/all-MiniLM-L6-v2` model (384 dimensions), remote API and sharing contract are unchanged.

## 0.6.0 (published source release)

- Opt-in profile-scoped remote storage against nachos-server 0.2.0 API v2; local storage remains the default. No old memories are imported automatically.
- Fresh authorized retrieval and bounded native resources/stats, immutable UUID references, exact owner aliases and private-at-creation writes with separate explicit sharing.
- Remote mode rejects unsupported local features and does not rebuild private corpora or fall back to stale local data. See REMOTE.md for configuration, custody, timeout and unknown-outcome semantics.
- Retain the compatible cross-spawn security override and existing protected Node 20/24 gates. Publish only through the existing npm-publish release workflow/environment after exact-head CI and merge; a GitHub release alone is not npm publication.

## 0.5.0

### Changed

- Adopt `@nacho-labs/nachos-embeddings` 0.6: use `SemanticSearch` (replaces the deprecated `EnhancedSemanticSearch`) and the new `deduplicate` option. Existing `MCP_SEMANTIC_DEDUPLICATE_*` variables behave as before: similarity > 0 becomes `{ similarity }`, exact only becomes `'normalized'`, both off becomes `'off'`.
- **Model cache now defaults to a per-user directory** (`$NACHOS_EMBEDDINGS_CACHE`, else XDG, else `~/.cache/nachos-embeddings`) instead of `.cache/transformers` in the working directory. If you have an existing cache, set `MCP_SEMANTIC_CACHE_DIR` to the old path to avoid a ~90MB re-download.
- Library logging is silent unless `MCP_SEMANTIC_VERBOSE` is set; temporal boost is now applied before the result limit.
- Startup failures no longer blame the network for non-network errors.

### Added

- Corrupt store handling: startup exits non-zero with an actionable message naming the file, without retrying. New `MCP_SEMANTIC_ON_CORRUPT_STORE` (`throw` | `quarantine`, default `throw`); `quarantine` renames the corrupt file aside and starts empty.

### Fixed

- Dependency updates (Dependabot #83-#88): MCP SDK 1.32.2, proxy-addr 2.0.8 (IP-spoofing security fix), zod 4.6.7, sharp 0.35.5 and adm-zip 0.6.1 overrides (clears all `npm audit` findings), eslint 10.14, @babel/core 8.0.10, @types/node 26.6.6, @aws-sdk/client-bedrock-runtime 3.1161.
- Server-reported version and `server.json` now match the package version.
