// MeshLink — the simulated radio channel between two nodes.
//
// This is the ONLY path by which one node can reach another. Nodes never touch
// each other's state directly; they hand a packet to the link and the link
// delivers it after a LoRa-like delay. Every transmission is also "tapped" so
// the visualizer can render the packet flying across the airwaves.
//
// In the real product this object would be backed by an actual Reticulum/LoRa
// transport. Swapping it out would not change a single line of Node code.

import { EventEmitter } from 'node:events';

export class MeshLink extends EventEmitter {
  /**
   * @param {[number, number]} latencyRange  one-way transmission time in ms
   */
  constructor(latencyRange = [700, 1500]) {
    super();
    this.latencyRange = latencyRange;
    this.endpoints = new Map(); // nodeId -> deliver(packet)
    this.seq = 0;
  }

  register(nodeId, deliver) {
    this.endpoints.set(nodeId, deliver);
  }

  _latency() {
    const [lo, hi] = this.latencyRange;
    return Math.round(lo + Math.random() * (hi - lo));
  }

  // Link quality drifts a little so the visualizer feels alive (and so the
  // demo shows that radio is not a perfect wire).
  _quality() {
    return 0.7 + Math.random() * 0.3; // 0.7 .. 1.0
  }

  /**
   * Transmit a packet from one node to another. Returns immediately; delivery
   * is asynchronous to mimic over-the-air propagation + airtime.
   */
  transmit(packet) {
    const deliver = this.endpoints.get(packet.to);
    const latency = this._latency();
    const quality = this._quality();
    const txId = ++this.seq;

    // Tap: the transmission has started leaving the sender.
    this.emit('tx', { ...packet, txId, latency, quality, phase: 'start' });

    setTimeout(() => {
      if (deliver) deliver(packet);
      // Tap: the packet has arrived at the receiver.
      this.emit('tx', { ...packet, txId, latency, quality, phase: 'deliver' });
    }, latency);

    return { txId, latency, quality };
  }
}
