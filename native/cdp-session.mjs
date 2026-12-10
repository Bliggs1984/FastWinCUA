// One CDP WebSocket connection (split out of cdp-client.mjs, refactor plan 2026-12-10 step 3).

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map(); // CDP event method -> Set<fn(params, sessionId)>
  }

  // Persistent event listeners. `sessionId` is set for events from a flat child session.
  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(fn);
    return this;
  }

  off(method, fn) {
    const set = this.listeners.get(method);
    if (set) {
      set.delete(fn);
      if (!set.size) this.listeners.delete(method);
    }
    return this;
  }

  emit(method, params, sessionId) {
    const set = this.listeners.get(method);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(params, sessionId); } catch {}
    }
  }

  async connect(timeoutMs = 5000) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${ev.message || "connection failed"}`));
      });
      ws.addEventListener("message", (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (!entry) return; // a call we stopped waiting for (timeout, or raced by a dialog)
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        } else if (msg.method) {
          this.emit(msg.method, msg.params || {}, msg.sessionId);
        }
      });
      ws.addEventListener("close", () => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
        if (this.ws === ws) this.ws = null;
      });
    });
  }

  // `sessionId` addresses a flat child session (Target.attachToTarget {flatten:true}) over this same socket.
  send(method, params = {}, timeoutMs = 10000, sessionId = undefined) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP WebSocket not open"));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  // One-shot wait for an event (optionally only one that passes `predicate`); resolves null on timeout.
  waitForEvent(method, timeoutMs = 6000, predicate = null) {
    return new Promise((resolve) => {
      const done = (val) => {
        clearTimeout(timer);
        this.off(method, onEvent);
        resolve(val);
      };
      const onEvent = (params) => {
        if (!predicate || predicate(params)) done(params || {});
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      this.on(method, onEvent);
    });
  }

  close() {
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}
