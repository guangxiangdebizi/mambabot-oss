// Run as the service account. Codes are never printed; the signed-in owner picks them up in the app.
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { VisitStore } from '../src/visit-store.js';

const USAGE = `Usage:
  node scripts/invite-readers.mjs --all-existing <batch UUID> <hours> <name> [name ...]
  node scripts/invite-readers.mjs --project <project ID> [--project ...] <batch UUID> <hours> <name> [name ...]
  node scripts/invite-readers.mjs (--all-existing | --project <project ID>) --dry-run
Options:
  --dry-run            show what would be opened and what was found, issue nothing
  --exclude <ID>       leave out this conversation (can be repeated)
  --include-findings   also open conversations with credentials or identity numbers, with those hidden
Without --include-findings such conversations are left out. Values are never printed.`;

function readCommand() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'all-existing': { type: 'boolean' }, project: { type: 'string', multiple: true, default: [] },
      exclude: { type: 'string', multiple: true, default: [] }, 'include-findings': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    },
  });
  const [batch, hours, ...names] = positionals;
  const dryRun = Boolean(values['dry-run']);
  if (Boolean(values['all-existing']) === values.project.length > 0) throw new Error('Give either --all-existing or --project');
  if (!dryRun && (!batch || !hours || !names.length)) throw new Error('Batch, hours and names are needed');
  return { batch, hours, names, dryRun,
    scope: { projects: values.project, exclude: values.exclude, withFindings: Boolean(values['include-findings']) } };
}

let command;
try { command = readCommand(); } catch (err) {
  console.error(`${err.message}\n${USAGE}`);
  process.exit(2);
}
const { batch, hours, names, dryRun, scope } = command;
const visits = new VisitStore(loadConfig());
if (dryRun) {
  const { index, findings, leftOut, commonValues } = await visits.survey(scope);
  console.log(JSON.stringify({ dryRun: true, conversations: index.length, leftOut, commonValues, findings }, null, 2));
} else {
  const readers = await visits.issue(batch, names, Number(hours) * 3600000, scope);
  const manifest = await visits.manifest(batch);
  const [{ leftOut = 0 }] = await visits.readers(batch);
  console.log(JSON.stringify({
    readers: readers.length, invitations: readers.filter((v) => !v.joinedAt && !v.revokedAt && v.expiresAt > Date.now()).length,
    conversations: manifest.length, withText: manifest.filter((r) => r.items.length).length, leftOut,
    createdAt: new Date(readers[0].createdAt).toISOString(), expiresAt: new Date(readers[0].expiresAt).toISOString(),
  }));
}
