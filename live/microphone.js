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
    constructor(rate, onSegment, onLevel, silenceSeconds = 0.4, maxSeconds = 8, onPartial) { this.rate = rate; this.onSegment = onSegment; this.onLevel = onLevel; this.silenceSeconds = silenceSeconds; this.maxSeconds = maxSeconds; this.onPartial = onPartial; this.partialAt = 0; this.reset(); }
    reset() { this.frames = []; this.pre = []; this.preCount = 0; this.count = 0; this.voice = 0; this.silence = 0; this.partialAt = 0; this.utteranceId = null; }
    push(frame) {
      const rms = Math.sqrt(frame.reduce((sum, value) => sum + value * value, 0) / frame.length);
      this.onLevel?.(rms);
      if (!this.frames.length) {
        this.pre.push(frame); this.preCount += frame.length;
        if (rms < 0.008) {
          while (this.preCount > this.rate * 0.25 && this.pre.length > 1) this.preCount -= this.pre.shift().length;
          return;
        }
        this.utteranceId = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        this.frames = this.pre; this.count = this.preCount; this.pre = []; this.preCount = 0;
      } else { this.frames.push(frame); this.count += frame.length; if (this.count - this.partialAt >= this.rate * 0.45 && this.count >= this.rate * 0.8) { this.partialAt = this.count; const samples = new Float32Array(this.count); let offset = 0; for (const part of this.frames) { samples.set(part, offset); offset += part.length; } this.onPartial?.(wavBytes(samples, this.rate), { utteranceId: this.utteranceId }); } }
      if (rms >= 0.008) { this.voice += frame.length; this.silence = 0; } else this.silence += frame.length;
      if (this.silence >= this.rate * this.silenceSeconds || this.count >= this.rate * this.maxSeconds) {
        const frames = this.frames, count = this.count, voice = this.voice, vadWaitMs = Math.round(this.silence / this.rate * 1000), utteranceId = this.utteranceId;
        this.reset();
        if (voice >= this.rate * 0.25) {
          const samples = new Float32Array(count); let offset = 0;
          for (const part of frames) { samples.set(part, offset); offset += part.length; }
          this.onSegment(wavBytes(samples, this.rate), { vadWaitMs, utteranceId });
        }
      }
    }
  }
  class Microphone {
    constructor({ onSegment, onPartial, onLevel, onState, onError, socketConfig, onResult }) { Object.assign(this, { onSegment, onPartial, onLevel, onState, onError, socketConfig, onResult }); this.generation = 0; }
    async start() {
      if (this.stopping) await this.stopping;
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
        if (this.socketConfig) await this.openSocket(generation, context.sampleRate);
        else this.segmenter = new Segmenter(context.sampleRate, this.onSegment, undefined, 0.36, 4, this.onPartial);
        this.node = new AudioWorkletNode(context, 'live-pcm');
        this.node.port.onmessage = event => { if (generation !== this.generation) return; if (event.data?.type === 'flushed') { this.flushWorklet?.(); return; } this.captureFrame(event.data, context.sampleRate); };
        this.source = context.createMediaStreamSource(stream);
        this.source.connect(this.node); this.node.connect(context.destination);
        this.startLevelMeter(context, generation);
        await context.resume();
        if (generation !== this.generation) return;
        stream.getAudioTracks()[0].onended = () => { this.stop(); this.onError('마이크 연결이 끊겼습니다. 장치를 확인하세요.'); };
        this.onState('듣는 중 · 잠깐 쉬면 문장을 처리합니다 (약 0.36초)');
      } catch (error) {
        stream?.getTracks().forEach(track => track.stop());
        if (generation !== this.generation) return;
        this.stop();
        throw new Error(error.name === 'NotAllowedError' ? '마이크 권한이 거부되었습니다. 브라우저 권한을 확인하세요.' : `마이크를 시작하지 못했습니다: ${error.message}`);
      }
    }
    async openSocket(generation, sourceRate) {
      const config = this.socketConfig(); const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = this.socket = new WebSocket(`${protocol}//${location.host}/live-audio`); socket.binaryType = 'arraybuffer';
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.close(); reject(new Error('실시간 오디오 연결 시간 초과')); }, 5000);
        const fail = () => { clearTimeout(timer); reject(new Error('실시간 오디오 연결을 열지 못했습니다.')); };
        socket.onopen = () => socket.send(JSON.stringify({ type: 'start', ...config, sampleRate: 16000 }));
        socket.onerror = socket.onclose = fail;
        socket.onmessage = event => {
          if (generation !== this.generation) return;
          try {
            const message = JSON.parse(event.data);
            if (message.type === 'ready') { clearTimeout(timer); resolve(); }
            else if (message.type === 'result') this.onResult?.(message.result);
            else if (message.type === 'flushed') this.flushSocket?.();
            else if (message.type === 'pong') this.networkRttMs = Math.max(0, performance.now() - message.clientAt);
            else if (message.type === 'warning' || (message.type === 'error' && /queue full|처리 지연|시간 초과/i.test(message.error))) this.onState(message.error);
            else if (message.type === 'error') this.onError(message.error);
          } catch (error) { this.onError(error.message); }
        };
      });
      this.pingTimer = setInterval(() => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping', clientAt: performance.now() })); }, 5000);
      socket.onclose = event => { this.flushSocket?.(); if (generation === this.generation) { this.onState('실시간 오디오 연결 종료'); if (event.code !== 1000) this.onError('실시간 오디오 연결이 서버에서 종료되었습니다. 마지막 전송 결과를 확인하세요.'); } };
      this.sourceRate = sourceRate;
    }
    startLevelMeter(context, generation) {
      if (!context.createAnalyser || typeof requestAnimationFrame !== 'function') return;
      const analyser = this.analyser = context.createAnalyser(); analyser.fftSize = 2048;
      this.source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const measure = () => {
        if (this.stopping || generation !== this.generation || this.analyser !== analyser) return;
        analyser.getFloatTimeDomainData(samples);
        let energy = 0; for (const value of samples) energy += value * value;
        this.onLevel?.(Math.sqrt(energy / samples.length));
        this.levelFrame = requestAnimationFrame(measure);
      };
      this.levelFrame = requestAnimationFrame(measure);
    }
    captureFrame(frame, sourceRate) {
      if (!this.analyser && !this.stopping && frame.length) {
        let energy = 0; for (const sample of frame) energy += sample * sample;
        this.pendingLevel = Math.sqrt(energy / frame.length);
        if (typeof requestAnimationFrame === 'function') {
          if (this.levelFrame == null) this.levelFrame = requestAnimationFrame(() => { this.levelFrame = null; this.onLevel?.(this.pendingLevel); });
        } else this.onLevel?.(this.pendingLevel);
      }
      if (this.socket) this.sendPcm(frame, sourceRate); else this.segmenter?.push(frame);
    }
    sendPcm(frame, sourceRate) {
      if (this.socket?.readyState !== WebSocket.OPEN) return;
      if (this.socket.bufferedAmount > 65536) {
        // Bounded loss under upload congestion: keep the worklet and microphone alive.
        if (!this.backpressure) { this.backpressure = true; this.onState('업로드 지연으로 일부 음성을 건너뜁니다. 마이크는 유지됩니다.'); }
        return;
      }
      if (this.backpressure) { this.backpressure = false; this.onState('듣는 중 · 오디오 업로드가 재개되었습니다.'); }
      const length = Math.floor(frame.length * 16000 / sourceRate); const pcm = new Int16Array(length);
      for (let i = 0; i < length; i++) { const start = Math.floor(i * sourceRate / 16000), end = Math.max(start + 1, Math.floor((i + 1) * sourceRate / 16000)); let total = 0; for (let j = start; j < end; j++) total += frame[j] || 0; pcm[i] = Math.max(-32768, Math.min(32767, Math.round(total / (end - start) * 32767))); }
      const packet = new ArrayBuffer(8 + pcm.byteLength); const view = new DataView(packet);
      view.setFloat64(0, performance.now(), true); new Int16Array(packet, 8).set(pcm);
      if (packet.byteLength > 65536) { this.onError('오디오 프레임이 너무 큽니다.'); return; }
      this.socket.send(packet);
    }
    stop() {
      this.analyser?.disconnect(); this.analyser = null;
      if (this.levelFrame != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.levelFrame);
      this.levelFrame = null; this.pendingLevel = 0; this.onLevel?.(0);
      if (this.stopping) return this.stopping;
      this.stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
      if (!this.node) { this.generation++; this.socket?.close(); this.socket = null; this.context?.close().catch(() => {}); this.stream = this.context = null; this.onState('마이크 꺼짐'); return Promise.resolve(); }
      this.source?.disconnect();
      this.stopping = (async () => {
        const wait = (property, timeout, action) => new Promise(resolve => {
          const timer = setTimeout(() => { this[property] = null; this.onError('마지막 오디오 전송 확인 시간이 초과되었습니다.'); resolve(); }, timeout);
          this[property] = () => { clearTimeout(timer); this[property] = null; resolve(); }; action();
        });
        await wait('flushWorklet', 1500, () => this.node.port.postMessage({ type: 'flush' }));
        if (this.socket?.readyState === WebSocket.OPEN) await wait('flushSocket', 180000, () => this.socket.send(JSON.stringify({ type: 'flush' })));
        this.generation++; clearInterval(this.pingTimer);
        this.node?.disconnect(); this.socket?.close(1000); this.socket = null;
        await this.context?.close().catch(() => {});
        this.stream = this.node = this.source = this.context = null;
        this.segmenter?.reset(); this.backpressure = false; this.onLevel?.(0); this.onState('마이크 꺼짐');
      })().finally(() => { this.stopping = null; });
      return this.stopping;
    }
  }
  globalThis.LiveAudio = { Microphone, Segmenter, wavBytes };
})();
