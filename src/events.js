// Lightweight global Server-Sent Events hub for cross-tab / AI-driven live UI sync.
// Uses a single shared keepalive heartbeat timer instead of one timer per connected client.

// The heartbeat of every event stream. A named event, because a page cannot see SSE comments:
// one that hears nothing for a while knows its connection is dead (public/live.js).
export const PING = 'event: ping\ndata: {}\n\n';
const HEARTBEAT_MS = 15 * 1000;
const MAX_CLIENTS = 32;

export class AppEvents {
  constructor() {
    this.clients = new Set();
    this.heartbeat = null;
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
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': ok\n\n');
    if (initial) {
      for (const [event, data] of Object.entries(initial)) {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    }
    this.clients.add(res);
    this.ensureHeartbeat();
    const drop = () => {
      this.clients.delete(res);
      if (!this.clients.size) this.stopHeartbeat();
    };
    res.on('close', drop);
    res.on('error', drop);
    return drop;
  }

  /** Broadcasts a named JSON event to all connected clients. */
  emit(event, data) {
    if (!this.clients.size) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...this.clients]) {
      if (res.writableEnded || res.destroyed) {
        this.clients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        this.clients.delete(res);
      }
    }
    if (!this.clients.size) this.stopHeartbeat();
  }

  ensureHeartbeat() {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const res of [...this.clients]) {
        if (res.writableEnded || res.destroyed) this.clients.delete(res);
        else {
          try { res.write(PING); } catch { this.clients.delete(res); }
        }
      }
      if (!this.clients.size) this.stopHeartbeat();
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  stopHeartbeat() {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  closeAll() {
    this.stopHeartbeat();
    for (const res of [...this.clients]) {
      try { res.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
  }
}
