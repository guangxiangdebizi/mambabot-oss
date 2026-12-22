import { randomBytes } from 'node:crypto';

// Runs on the selected computer. Read tickets from stdin, never argv or a URL.
function receiver() {
  const fs = require('node:fs');
  const path = require('node:path');
  const { pipeline } = require('node:stream/promises');
  const root = path.join(require('node:os').homedir(), '.mambabot', 'uploads');
  const accept = async (line) => {
    const { url, files } = JSON.parse(line);
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    for (const { name, ticket, size } of files) {
      if (path.basename(name) !== name || /[\\/:]/.test(name)) throw Error();
      const res = await fetch(url, { redirect: 'error', headers: { Authorization: 'Bearer ' + ticket } });
      if (res.status !== 200 || Number(res.headers.get('content-length')) !== size) throw Error();
      const temp = path.join(root, require('node:crypto').randomUUID() + '.part');
      try {
        await pipeline(res.body, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
        if ((await fs.promises.stat(temp)).size !== size) throw Error();
        await fs.promises.rename(temp, path.join(root, name));
      } finally { await fs.promises.unlink(temp).catch(() => {}); }
    }
  };
  require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
    accept(line).then(() => process.exit(0), () => process.exit(1));
  });
}

export class AttachmentPull {
  constructor(origin, hosts) {
    this.hosts = hosts;
    this.pending = new Map();
    if (!origin) return;
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('AW_ATTACHMENT_ORIGIN 需要不含路径、凭据和参数的 HTTPS 站点地址');
    }
    this.url = parsed.origin + '/api/attachment-pull';
  }

  claim(header) {
    const key = /^Bearer ([a-f0-9]{64})$/.exec(header || '')?.[1];
    const row = this.pending.get(key);
    if (!row) return null;
    this.pending.delete(key);
    if (Date.now() >= row.expires || this.hosts.get(row.device.host) !== row.device) return null;
    return row.file;
  }

  async transfer(host, files, nameOf, bytes) {
    const device = this.hosts.get(host);
    if (!this.url || !device || bytes < 256 * 1024) return false;
    const timeout = Math.min(600000, Math.max(60000, Math.ceil(bytes / 32768) * 1000));
    const expires = Date.now() + timeout;
    const batch = files.map(file => {
      const ticket = randomBytes(32).toString('hex');
      this.pending.set(ticket, { device, file, expires });
      return { name: nameOf(file), size: file.size, ticket };
    });
    let timer;
    try {
      const child = this.hosts.spawn(host, 'node', ['-e', '(' + receiver.toString() + ')()']);
      return await new Promise(resolve => {
        timer = setTimeout(() => { child.kill(); resolve(false); }, timeout);
        child.once('error', () => resolve(false));
        child.once('close', code => resolve(code === 0 && batch.every(f => !this.pending.has(f.ticket))));
        child.stderr.resume();
        child.stdin.on('error', () => resolve(false));
        child.stdin.write(JSON.stringify({ url: this.url, files: batch }) + '\n');
      });
    } catch { return false; }
    finally {
      clearTimeout(timer);
      for (const { ticket } of batch) this.pending.delete(ticket);
    }
  }
}
