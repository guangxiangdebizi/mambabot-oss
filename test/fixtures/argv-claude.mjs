// fake-claude.mjs that first notes its command line in <cwd>/claude-argv.jsonl (CLI-settings tests).
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

appendFileSync(join(process.cwd(), 'claude-argv.jsonl'), `${JSON.stringify(process.argv.slice(2))}\n`);
await import('./fake-claude.mjs');
