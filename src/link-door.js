// A computer's second line to this server. The first is plain SSH on port 22, which some networks
// cut while everything else works. The second is the same SSH with the same keys inside a WebSocket
// on 443 (scripts/link/ssh-over-https.mjs on the computer), from outside one more HTTPS connection
// to this site. It is handed to this server's own SSH server, which alone decides who may do what;
// the key a computer shows here only keeps strangers from knocking there. How to: docs/links.md.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { connect } from 'node:net';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { acceptUpgrade, bridge, rejectUpgrade } from './ws.js';

export const LINK_PATH = '/link';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const digest = (key) => createHash('sha256').update(key).digest();

/** The keys of <configDir>/link-keys.json: { name: { hash, createdAt } }. Read at every knock, so a key counts, or stops counting, at once. */
export class LinkKeys {
  constructor(configDir) { this.file = join(configDir, 'link-keys.json'); }

  all() { return readJson(this.file, {}); }

  /** A new key for `name` (its old one ends); this is the only time it can be seen. */
  async issue(name) {
    if (!NAME_RE.test(name)) throw new Error('名字只能用字母、数字、点、横线和下划线');
    const key = randomBytes(32).toString('base64url');
    await writeJsonAtomic(this.file, { ...await this.all(), [name]: { hash: digest(key).toString('hex'), createdAt: new Date().toISOString() } });
    return key;
  }

  async revoke(name) {
    const { [name]: gone, ...rest } = await this.all();
    if (gone) await writeJsonAtomic(this.file, rest);
    return Boolean(gone);
  }

  /** The computer a request's key belongs to, or null. */
  async ownerOf(header) {
    const key = /^Bearer ([\w-]{43})$/.exec(header || '')?.[1];
    if (!key) return null;
    const shown = digest(key);
    return Object.entries(await this.all()).find(([, k]) => /^[0-9a-f]{64}$/.test(k?.hash) && timingSafeEqual(shown, Buffer.from(k.hash, 'hex')))?.[0] || null;
  }
}

/** @param port  where this server's SSH server listens */
export function createLinkDoor({ configDir, port = 22, log = console }) {
  const keys = new LinkKeys(configDir);

  async function open(req, socket, head) {
    // A browser always says where a page comes from, and has no business here.
    const name = req.headers.origin ? null : await keys.ownerOf(req.headers.authorization);
    if (socket.destroyed) return;
    if (!name) { rejectUpgrade(socket, 401, 'Unauthorized'); return; }
    const ssh = connect({ host: '127.0.0.1', port });
    ssh.setNoDelay(true);
    socket.setNoDelay?.(true);
    const refused = () => { log.warn(`第二条线路接不上本机的 SSH 服务 ${name}`); rejectUpgrade(socket, 502, 'Bad Gateway'); };
    const left = () => ssh.destroy();
    ssh.once('error', refused);
    socket.once('close', left);
    ssh.once('connect', () => {
      ssh.off('error', refused);
      socket.off('close', left);
      if (!acceptUpgrade(req, socket)) { ssh.destroy(); return; }
      if (head.length) socket.unshift(head);
      const since = Date.now();
      log.info(`第二条线路已接通 ${name}`);
      bridge(socket, ssh, { onClose: () => log.info(`第二条线路已断开 ${name}，用了 ${Math.round((Date.now() - since) / 1000)} 秒`) });
    });
  }

  return {
    handleUpgrade(req, socket, head) {
      if (String(req.url).split('?')[0] !== LINK_PATH) return false;
      socket.on('error', () => socket.destroy());
      open(req, socket, head).catch((err) => { log.warn('第二条线路', err.message); socket.destroy(); });
      return true;
    },
  };
}
