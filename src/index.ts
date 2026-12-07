#!/usr/bin/env node
// Storage selection is independent of local embedding-provider selection.
const index = process.argv.indexOf('--storage');
const storage = process.env.MCP_SEMANTIC_STORAGE ?? (index < 0 ? 'local' : process.argv[index + 1]);
if (storage === 'remote') await import('./remote-index.js');
else if (storage === 'local') await import('./local-index.js');
else throw new Error('Unsupported storage mode');
export {};
