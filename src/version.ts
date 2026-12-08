import { readFileSync } from 'node:fs';

// Resolve from this module, never cwd: identical in compiled checkout and npm payload.
export const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
