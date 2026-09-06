/* Plain script so static/file entry points can still display setup instructions. */
(() => {
  function wavBytes(samples, sourceRate) {
    const length = Math.floor(samples.length * 16000 / sourceRate);
    const buffer = new ArrayBuffer(44 + length * 2);
    const view = new DataView(buffer);
    const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
    text(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, length * 2, true);
    for (let i = 0; i < length; i++) {
      const start = Math.floor(i * sourceRate / 16000), end = Math.max(start + 1, Math.floor((i + 1) * sourceRate / 16000));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j] || 0;
      const sample = Math.max(-1, Math.min(1, sum / (end - start)));
      view.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
    }
    return buffer;
  }
  class Segmenter {
    constructor(rate, onSegment, onLevel) { this.rate = rate; this.onSegment = onSegment; this.onLevel = onLevel; this.reset(); }
    reset() { this.frames = []; this.pre = []; this.preCount = 0; this.count = 0; this.voice = 0; this.silence = 0; }
    push(frame) {
      const rms = Math.sqrt(frame.reduce((sum, value) => sum + value * value, 0) / frame.length);
      this.onLevel?.(rms);
      if (!this.frames.length) {
        this.pre.push(frame); this.preCount += frame.length;
        if (rms < 0.008) {
          while (this.preCount > this.rate * 0.25 && this.pre.length > 1) this.preCount -= this.pre.shift().length;
          return;
        }
        this.frames = this.pre; this.count = this.preCount; this.pre = []; this.preCount = 0;
      } else { this.frames.push(frame); this.count += frame.length; }
      if (rms >= 0.008) { this.voice += frame.length; this.silence = 0; } else this.silence += frame.length;
      if (this.silence >= this.rate * 0.4 || this.count >= this.rate * 8) {
        const frames = this.frames, count = this.count, voice = this.voice;
        this.reset();
        if (voice >= this.rate * 0.25) {
          const samples = new Float32Array(count); let offset = 0;
          for (const part of frames) { samples.set(part, offset); offset += part.length; }
          this.onSegment(wavBytes(samples, this.rate));
        }
      }
    }
  }
  class Microphone {
    constructor({ onSegment, onLevel, onState, onError }) { Object.assign(this, { onSegment, onLevel, onState, onError }); this.generation = 0; }
    async start() {
      const generation = ++this.generation;
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error('마이크는 노트북의 http://localhost:8080/live/ 또는 HTTPS에서 열어 주세요.');
      this.onState('마이크 권한 확인 중');
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
        if (generation !== this.generation) { stream.getTracks().forEach(track => track.stop()); return; }
        this.stream = stream;
        const Context = window.AudioContext || window.webkitAudioContext;
        this.context = new Context();
        const context = this.context;
        await context.audioWorklet.addModule('./pcm-worklet.js');
        if (generation !== this.generation) return;
        this.segmenter = new Segmenter(context.sampleRate, this.onSegment, this.onLevel);
        this.node = new AudioWorkletNode(context, 'live-pcm');
        this.node.port.onmessage = event => { if (generation === this.generation) this.segmenter.push(event.data); };
        this.source = context.createMediaStreamSource(stream);
        this.source.connect(this.node); this.node.connect(context.destination);
        await context.resume();
        if (generation !== this.generation) return;
        stream.getAudioTracks()[0].onended = () => { this.stop(); this.onError('마이크 연결이 끊겼습니다. 장치를 확인하세요.'); };
        this.onState('듣는 중 · 잠깐 쉬면 문장을 처리합니다 (약 0.4초)');
      } catch (error) {
        stream?.getTracks().forEach(track => track.stop());
        if (generation !== this.generation) return;
        this.stop();
        throw new Error(error.name === 'NotAllowedError' ? '마이크 권한이 거부되었습니다. 브라우저 권한을 확인하세요.' : `마이크를 시작하지 못했습니다: ${error.message}`);
      }
    }
    stop() {
      this.generation++;
      this.stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
      this.node?.disconnect(); this.source?.disconnect();
      this.context?.close().catch(() => {});
      this.stream = this.node = this.source = this.context = null;
      this.segmenter?.reset(); this.onLevel?.(0); this.onState('마이크 꺼짐');
    }
  }
  globalThis.LiveAudio = { Microphone, Segmenter, wavBytes };
})();
