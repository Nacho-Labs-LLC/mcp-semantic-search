// Subprocess crash fixture: synthetic provider stalls during actual reindex work.
import { setTimeout } from 'node:timers';
import { reindexStore } from '../../dist/reindex.js';
const provider = {
  name: 'synthetic',
  init: async () => {},
  isInitialized: () => true,
  getModelId: () => 'synthetic-interrupted',
  getDimension: async () => 2,
  embed: async () => [1, 0],
  async embedBatch() {
    process.stdout.write('EMBEDDING_STARTED\n');
    await new Promise(() => {
      setTimeout(() => {}, 60_000);
    });
    return [];
  },
};
await reindexStore(process.argv[2], process.argv[3], provider, {
  engine: 'synthetic/1',
  provider: 'synthetic',
  model: 'synthetic-interrupted',
  settings: {},
});
