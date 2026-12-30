// Lightweight global Server-Sent Events hub for cross-tab / AI-driven live UI sync.
// Uses a single shared keepalive heartbeat timer instead of one timer per connected client.

// The heartbeat of every event stream. A named event, because a page cannot see SSE comments:
// one that hears nothing for a while knows its connection is dead (public/live.js).
export const PING = 'event: ping\ndata: {}\n\n';
const HEARTBEAT_MS = 15 * 1000;
const MAX_CLIENTS = 32;
// A page reads the conversation list and the open conversation while its stream is still
// connecting (the boot preloads, static-assets.js), and a reconnect misses what happened while
// it was away: a new stream first gets the latest change of each conversation from the last minute.
const REPLAY_MS = 60 * 1000;
const REPLAY_MAX = 64;

/**
 * Headers of every event stream. `Content-Encoding: identity` tells a reverse proxy that the body
 * is already in its final form: compressors (Caddy's `encode`, nginx's gzip) skip a response that
 * names an encoding, while some of them ignore `no-transform` and hold small events back until
 * their buffer fills, which the page then takes for a dead connection.
 */
export const STREAM_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Content-Encoding': 'identity',
  'Cache-Control': 'no-store, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

class EventClients {
  constructor(onFirst, onEmpty) {
    this.clients = new Set();
    this.heartbeat = null;
    this.onFirst = onFirst;
    this.onEmpty = onEmpty;
  }

  add(res) {
    this.clients.add(res);
    if (!this.heartbeat) {
      this.onFirst?.();
      this.heartbeat = setInterval(() => this.broadcast(PING), HEARTBEAT_MS);
      this.heartbeat.unref?.();
    }
    const drop = () => {
      this.clients.delete(res);
      if (!this.clients.size) this.stopHeartbeat();
    };
    res.on('close', drop);
    res.on('error', drop);
    return drop;
  }

  broadcast(frame) {
    for (const res of this.clients) {
      if (res.writableEnded || res.destroyed) this.clients.delete(res);
      else {
        try { res.write(frame); } catch { this.clients.delete(res); }
      }
    }
    if (!this.clients.size) this.stopHeartbeat();
  }

  stopHeartbeat() {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.onEmpty?.();
  }

  closeAll() {
    this.stopHeartbeat();
    for (const res of [...this.clients]) {
      try { res.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
  }
}

/** One per source, only for routes whose subscribers all see the same snapshot. */
export function snapshotStream(source, snapshot) {
  const frame = () => `data: ${JSON.stringify(snapshot())}\n\n`;
  const changed = () => clients.broadcast(frame());
  const clients = new EventClients(() => source.on('change', changed), () => source.off('change', changed));
  return (res) => {
    res.writeHead(200, STREAM_HEADERS);
    res.write(frame());
    clients.add(res);
  };
}

export class AppEvents extends EventClients {
  constructor() {
    super();
    this.recent = new Map(); // conversation id -> { at, frame } of its latest 'conv' event
  }

  /** Registers an SSE response and returns an unsubscribe callback. */
  subscribe(res, initial = null) {
    if (this.clients.size >= MAX_CLIENTS) {
      const oldest = this.clients.values().next().value;
      if (oldest) {
        this.clients.delete(oldest);
        try { oldest.end(); } catch { /* ignore */ }
      }
    }
    res.writeHead(200, STREAM_HEADERS);
    res.write(': ok\n\n');
    if (initial) {
      for (const [event, data] of Object.entries(initial)) {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    }
    const since = Date.now() - REPLAY_MS;
    for (const { at, frame } of this.recent.values()) if (at >= since && !res.writableEnded) res.write(frame);
    return this.add(res);
  }

  /** Broadcasts a named JSON event to all connected clients. */
  emit(event, data) {
    const id = event === 'conv' ? (data?.conversation?.id || data?.id) : null;
    if (id) this.onConversation?.(id, data.conversation);
    if (!this.clients.size && !id) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    if (id) {
      this.recent.delete(id);
      this.recent.set(id, { at: Date.now(), frame });
      if (this.recent.size > REPLAY_MAX) this.recent.delete(this.recent.keys().next().value);
    }
    this.broadcast(frame);
  }
}
