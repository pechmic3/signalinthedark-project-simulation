// Node — one device in the mesh. The same code runs on every device.
//
// A node owns two things the operator sees:
//   1. messaging  — the raw inbox/outbox (the "walkie-talkie")
//   2. watchdog   — the LLM-aggregated view of everything it has RECEIVED
//
// A node is fully isolated: its only window onto the rest of the world is
// `link.transmit(packet)` and the `receive(packet)` callback the link invokes.

import { EventEmitter } from 'node:events';

let counter = 0;
const nextId = () => `m${Date.now().toString(36)}-${(counter++).toString(36)}`;

export class Node extends EventEmitter {
  constructor({ id, name, role, link, watchdog, peer }) {
    super();
    this.id = id;
    this.name = name;
    this.role = role;
    this.link = link;
    this.watchdog = watchdog;
    this.peer = peer; // { id, name }

    this.inbox = [];
    this.outbox = [];
    this.watch = { markdown: '_No messages received yet._', backend: '-', model: '-', updatedAt: null, busy: false };

    this._debounce = null;

    link.register(id, (packet) => this.receive(packet));
  }

  // Operator composes and sends a message to the peer node.
  send(kind, text) {
    const packet = {
      id: nextId(),
      from: this.id,
      fromName: this.name,
      to: this.peer.id,
      kind,
      text: String(text || '').trim(),
      ts: Date.now(),
    };
    if (!packet.text) return null;
    this.outbox.push(packet);
    const tx = this.link.transmit(packet);
    this.emit('update', { reason: 'sent', packet, tx });
    return packet;
  }

  // The link delivers an incoming packet here.
  receive(packet) {
    const received = { ...packet, receivedAt: Date.now() };
    this.inbox.push(received);
    this.emit('update', { reason: 'received', packet: received });
    this._scheduleWatchdog();
  }

  // Re-run the watchdog a moment after activity settles (debounced) so we don't
  // hammer the LLM on every single message in a burst.
  _scheduleWatchdog(delay = 1200) {
    clearTimeout(this._debounce);
    this._debounce = setTimeout(() => this.runWatchdog(), delay);
  }

  async runWatchdog() {
    if (this.watch.busy) {
      this._scheduleWatchdog(400);
      return;
    }
    this.watch.busy = true;
    this.emit('update', { reason: 'watchdog-start' });
    try {
      const recent = this.inbox.slice(-25);
      const result = await this.watchdog.aggregate(this, recent);
      this.watch = {
        markdown: result.markdown,
        backend: result.backend,
        model: result.model,
        fallbackFrom: result.fallbackFrom || null,
        sources: recent.length,
        updatedAt: Date.now(),
        busy: false,
      };
    } catch (err) {
      this.watch = { ...this.watch, busy: false, error: err.message };
    }
    this.emit('update', { reason: 'watchdog-done' });
  }

  // Serializable snapshot for the UI.
  snapshot() {
    return {
      id: this.id,
      name: this.name,
      role: this.role,
      peer: this.peer,
      inbox: this.inbox,
      outbox: this.outbox,
      watch: this.watch,
      counts: { sent: this.outbox.length, received: this.inbox.length },
    };
  }
}
