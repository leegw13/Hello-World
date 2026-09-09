import { randomUUID } from 'node:crypto';

export class PcmRing {
  constructor(bytes = 80000) { this.buffer = Buffer.alloc(bytes); this.offset = 0; this.size = 0; }
  push(pcm) {
    if (pcm.length >= this.buffer.length) { pcm.copy(this.buffer, 0, pcm.length - this.buffer.length); this.offset = 0; this.size = this.buffer.length; return; }
    const first = Math.min(pcm.length, this.buffer.length - this.offset);
    pcm.copy(this.buffer, this.offset, 0, first); pcm.copy(this.buffer, 0, first);
    this.offset = (this.offset + pcm.length) % this.buffer.length;
    this.size = Math.min(this.size + pcm.length, this.buffer.length);
  }
  tail(bytes = this.size) {
    const length = Math.min(bytes, this.size), start = (this.offset - length + this.buffer.length) % this.buffer.length;
    return Buffer.concat([this.buffer.subarray(start, Math.min(start + length, this.buffer.length)), this.buffer.subarray(0, Math.max(0, start + length - this.buffer.length))]);
  }
  clear() { this.size = this.offset = 0; }
}

export class AudioSession {
  constructor({ onOnset, onPartial, onFinal, onDiscard = () => {}, threshold = 0.02, minVoiceFrames = 5, now = () => performance.now() }) {
    Object.assign(this, { onOnset, onPartial, onFinal, onDiscard, threshold, minVoiceFrames, now });
    this.pre = new PcmRing(); // Fixed 2.5s ring; only last 250ms goes to Whisper.
    this.current = null;
  }
  push(pcm) {
    // Split large valid packets so VAD/max-duration behave identically across framing.
    for (let offset = 0; offset < pcm.length; offset += 640) this.frame(pcm.subarray(offset, offset + 640));
  }
  frame(pcm) {
    let energy = 0;
    for (let i = 0; i < pcm.length; i += 2) energy += (pcm.readInt16LE(i) / 32768) ** 2;
    const rms = Math.sqrt(energy / (pcm.length / 2));
    const active = rms >= this.threshold;
    const now = this.now();
    if (!this.current) {
      if (!active) { this.pre.push(pcm); return; }
      this.current = { utteranceId: randomUUID(), pcm: [this.pre.tail(8000)], samples: 0,
        silenceMs: 0, startedAt: now, lastVoiceAt: now, partialSamples: 0, voiceFrames: 0, voiceRmsTotal: 0 };
      this.pre.clear();
      this.onOnset(this.current);
    }
    const utterance = this.current;
    utterance.pcm.push(Buffer.from(pcm)); utterance.samples += pcm.length / 2;
    if (active) { utterance.silenceMs = 0; utterance.lastVoiceAt = now; utterance.voiceFrames++; utterance.voiceRmsTotal += rms; }
    else utterance.silenceMs += pcm.length / 32;
    if (utterance.silenceMs >= 360 || utterance.samples >= 64000) this.flush();
    else if (utterance.samples >= 12800 && utterance.samples - utterance.partialSamples >= 11200) {
      utterance.partialSamples = utterance.samples;
      this.onPartial({ ...utterance, pcm: Buffer.concat(utterance.pcm) });
    }
  }
  flush() {
    if (!this.current) return;
    const utterance = this.current; this.current = null;
    const chunk = { ...utterance, pcm: Buffer.concat(utterance.pcm), finalAt: this.now() };
    if (chunk.voiceFrames < this.minVoiceFrames) { this.onDiscard(chunk); return; }
    this.onFinal(chunk);
  }
  discard() { this.current = null; this.pre.clear(); }
}
