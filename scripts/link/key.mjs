#!/usr/bin/env node
// The keys with which computers may use the second line (docs/links.md).
//   node scripts/link/key.mjs add <name> | remove <name> | list
// `add` prints the key once: it belongs into a file on that computer that only its owner can read.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LinkKeys } from '../../src/link-door.js';

const keys = new LinkKeys(process.env.AW_CONFIG_DIR || join(homedir(), '.config/assistant-web'));
const [what, name] = process.argv.slice(2);
if (what === 'add' && name) console.log(await keys.issue(name));
else if (what === 'remove' && name) console.log(await keys.revoke(name) ? `removed ${name}` : `no key for ${name}`);
else if (what === 'list') for (const [n, k] of Object.entries(await keys.all())) console.log(`${n}  since ${k.createdAt}`);
else { console.error('usage: key.mjs add <name> | remove <name> | list'); process.exit(2); }
