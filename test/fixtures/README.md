# Persisted-store regression fixtures

- `store-embeddings-0.6.json`: generated through the actual installed
  `@nacho-labs/nachos-embeddings` 0.6.0 `SemanticSearch.init/addDocuments/persist`
  API, then repository-formatted. The provider is a deterministic **synthetic**
  two-dimensional provider returning `[0, 1]`; this is not an e5 model output or
  a live integration result. Includes stored chunk IDs, parent IDs, timestamps,
  reserved metadata and custom fields to detect data loss during reindex.
- `store-mcp-v1-synthetic.json`: same documents, generated through the new
  MCP `CompatibleSearch` wrapper using actual embeddings 0.7.0's in-memory
  search engine. Explicit `synthetic/1` identity and vectors `[1, 0]` distinguish
  it from the old fixture. It is a stable read/reopen fixture independent of the
  writer used during each regression execution, not a real model artifact.
- `reindex-interrupted.mjs`: subprocess fixture stalls a synthetic provider
  during actual reindex, allowing the permanent test to send SIGKILL and check
  that no partial destination is published and original bytes survive.

Real MiniLM inference, 384-dimensional persistence, reopening, querying,
appending, compiled SDK tools and the actual migration CLI are exercised by the
integration suite. Those tests are separate from the synthetic cases. No fixture
requires or claims Bedrock/AWS inference. Constructor-only Bedrock identity tests
do not initialize a client or resolve credentials.
