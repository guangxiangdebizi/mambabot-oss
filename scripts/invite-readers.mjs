// Run as the service account. Codes are never printed; the signed-in owner picks them up in the app.
import { loadConfig } from '../src/config.js';
import { VisitStore } from '../src/visit-store.js';

const [scope, batch, hours, ...names] = process.argv.slice(2);
if (scope !== '--all-existing' || !batch || !hours || !names.length) {
  throw new Error('Usage: node scripts/invite-readers.mjs --all-existing <batch UUID> <hours> <name> [name ...]');
}
const visits = new VisitStore(loadConfig());
const readers = await visits.issue(batch, names, Number(hours) * 3600000);
const manifest = await visits.manifest(batch);
console.log(JSON.stringify({
  readers: readers.length, invitations: readers.filter((v) => !v.joinedAt && !v.revokedAt && v.expiresAt > Date.now()).length,
  conversations: manifest.length, withText: manifest.filter((r) => r.items.length).length,
  createdAt: new Date(readers[0].createdAt).toISOString(), expiresAt: new Date(readers[0].expiresAt).toISOString(),
}));
