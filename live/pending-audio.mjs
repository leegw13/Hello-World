import { PcmRing } from './audio-session.mjs';

// One active pipeline request and one bounded next buffer, including during final flush.
export class PendingAudio {
  constructor({ run, cancel = () => {}, warn = () => {}, valid = () => true, maxBytes = 512000 }) {
    Object.assign(this, { run, cancel, warn, valid, maxBytes });
    this.pending = null; this.active = null;
  }
  enqueue(chunk) {
    if (!this.valid()) { this.cancel(chunk); return; }
    if (!this.pending) this.pending = { chunk: { ...chunk, pcm: undefined }, ring: new PcmRing(this.maxBytes) };
    else if (chunk.utteranceId !== this.pending.chunk.utteranceId) this.cancel(chunk);
    const pending = this.pending;
    const dropped = Math.max(0, pending.ring.size + chunk.pcm.length - this.maxBytes);
    pending.ring.push(chunk.pcm);
    pending.chunk.silenceMs = chunk.silenceMs;
    if (dropped) this.warn(`처리가 지연되어 대기 음성 중 오래된 ${(dropped / 32000).toFixed(1)}초를 건너뛰었습니다. 마이크는 유지됩니다.`);
    this.kick();
  }
  kick() {
    if (!this.active) this.active = this.drain().finally(() => { this.active = null; if (this.pending) this.kick(); });
  }
  async drain() {
    while (this.pending) {
      const pending = this.pending; this.pending = null;
      if (!this.valid()) { this.cancel(pending.chunk); continue; }
      const pcm = pending.ring.tail();
      await this.run({ ...pending.chunk, pcm, samples: pcm.length / 2 });
    }
  }
  discard() { if (this.pending) this.cancel(this.pending.chunk); this.pending = null; }
  async idle() { while (this.active) await this.active; }
}
