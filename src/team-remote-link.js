// The program that serves shared files on the owner's computers (team-remote-worker.js): started
// over SSH when it is first needed, kept for the next request for a minute, a few at most on one
// computer. The owner's own work there comes first.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 60 * 1000;
const IDLE_MS = 60 * 1000;
const MAX_WAITING = 12;

// One policy on both sides: steering.js goes along with the program that uses it.
const moduleText = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
export const PROGRAM = `${moduleText('./steering.js')}\n${moduleText('./team-remote-worker.js').replace(/^import .* from '\.\/steering\.js';\r?$/m, '')}`;
const PROGRAM_LINE = `${Buffer.from(PROGRAM).toString('base64')}\n`;
// The program is the first line of stdin: a command line is too short for it on Windows.
export const BOOT = [
  'let b=Buffer.alloc(0);const i=process.stdin;',
  'const f=async c=>{b=Buffer.concat([b,c]);const n=b.indexOf(10);if(n<0)return;i.off("data",f);i.pause();',
  'const r=b.subarray(n+1);if(r.length)i.unshift(r);',
  'const m=await import("data:text/javascript;base64,"+b.subarray(0,n).toString("latin1"));',
  'await m.serve();process.exitCode=0;i.destroy()};i.on("data",f)',
].join('');

/** `lost`: the connection or the program ended; `committed`: after it had been told to go ahead. */
export class LinkError extends Error {
  constructor(message, facts = {}) {
    super(message);
    Object.assign(this, { lost: false, busy: false, committed: false, missing: false, ...facts });
  }
}

/** A few places for whoever comes; the others wait in line, up to a limit. */
export class Lanes {
  constructor() { this.lanes = new Map(); }

  /** Resolves to a function that gives the place back. */
  async place(name, most) {
    if (!this.lanes.has(name)) this.lanes.set(name, { running: 0, waiting: [] });
    const lane = this.lanes.get(name);
    if (lane.running >= most) {
      if (lane.waiting.length >= MAX_WAITING) throw new LinkError('busy', { busy: true });
      await new Promise((go) => { lane.waiting.push(go); });
    } else lane.running += 1;
    let mine = true;
    return () => {
      if (!mine) return;
      mine = false;
      const next = lane.waiting.shift();
      if (next) next(); else lane.running -= 1;
    };
  }
}

/** One running program: a request at a time, each line of its output an answer. */
class Program {
  constructor(child) {
    this.child = child;
    this.said = '';
    this.ended = false;
    this.asked = null;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (s) => { if (this.said.length < 4000) this.said += s; });
    child.once('error', () => this.end());
    child.once('close', () => this.end());
    child.stdin.on('error', () => this.end());
    createInterface({ input: child.stdout }).on('line', (line) => this.asked?.line(line));
    child.stdin.write(PROGRAM_LINE);
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.idle);
    this.child.stdin.end();
    this.child.kill();
    this.asked?.lost();
  }

  /** `permit(facts)`: asked before a change; resolves to the bytes to write, or throws to stop it. */
  ask(input, permit) {
    let committed = false;
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer);
        this.asked = null;
        if (error) reject(error); else resolve(value);
      };
      const lost = () => finish(new LinkError('lost', { lost: true, committed, missing: /MAMBABOT_NO_BIN/.test(this.said) }));
      const timer = setTimeout(() => this.end(), TIMEOUT_MS);
      this.asked = {
        lost,
        line: async (line) => {
          let answer;
          try { answer = JSON.parse(line); } catch { this.end(); return; }
          if (!answer.ready) { finish(null, answer); return; }
          try {
            const data = await permit(answer);
            if (this.ended) return;
            committed = true;
            this.child.stdin.write(`${JSON.stringify({ commit: true, ...(data ? { data: data.toString('base64') } : {}) })}\n`);
          } catch (err) {
            finish(err); // it still waits for a word: that program is not asked again
            this.end();
          }
        },
      };
      this.child.stdin.write(`${JSON.stringify(input)}\n`);
    });
  }
}

export class RemotePrograms {
  constructor(hosts, { idleMs = IDLE_MS } = {}) {
    Object.assign(this, { hosts, idleMs });
    this.resting = new Map(); // host -> programs waiting for the next request
    this.all = new Set();
  }

  start(host) {
    const program = new Program(this.hosts.spawn(host, 'node', ['--input-type=module', '-e', BOOT]));
    this.all.add(program);
    program.child.once('close', () => this.all.delete(program));
    return program;
  }

  /** `{ result }` or `{ status, reason }` from the program; a LinkError when there is no answer. */
  async ask(host, input, permit) {
    const rest = this.resting.get(host) || [];
    let program = rest.pop();
    while (program?.ended) program = rest.pop();
    const used = Boolean(program);
    program ||= this.start(host);
    clearTimeout(program.idle);
    try {
      return await program.ask(input, permit);
    } catch (err) {
      // One that rested may have lost its connection meanwhile; nothing was changed, so try anew.
      if (used && err.lost && !err.committed) return await this.ask(host, input, permit);
      throw err;
    } finally {
      if (!program.ended) this.rest(host, program);
    }
  }

  rest(host, program) {
    if (!this.resting.has(host)) this.resting.set(host, []);
    const rest = this.resting.get(host);
    rest.push(program);
    program.idle = setTimeout(() => {
      const i = rest.indexOf(program);
      if (i >= 0) rest.splice(i, 1);
      program.end();
    }, this.idleMs);
    program.idle.unref?.();
  }

  close() { for (const program of this.all) program.end(); }
}
