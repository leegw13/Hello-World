(() => {
  const $ = id => document.getElementById(id);
  class OfflineHost {
    constructor({ api, getRoom, send, message, canRecord = () => true }) {
      Object.assign(this, { api, getRoom, send, message, canRecord });
      this.ready = false; this.recording = false; this.drafts = []; this.modeVersion = 0; this.editorVersion = 0;
      this.microphone = new LiveAudio.Microphone({
        onSegment: audio => this.enqueue({ type: 'audio', audio }),
        onLevel: level => { $('micLevel').value = level; },
        onState: text => { $('micStatus').textContent = text; },
        onError: text => { this.stop(); message(text); },
      });
      this.queue = new LiveInferenceQueue({
        run: (job, signal) => {
          const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(120000) : null;
          const requestSignal = timeout && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal;
          return api(`/api/rooms/${job.room.id}/${job.type === 'audio' ? 'audio' : 'translate'}`, {
          method: 'POST', signal: requestSignal,
          headers: { Authorization: `Bearer ${job.room.token}`, 'X-Live-Revision': String(job.room.revision ?? 0), 'Content-Type': job.type === 'audio' ? 'audio/wav' : 'application/json' },
          body: job.type === 'audio' ? job.audio : JSON.stringify({ text: job.text }),
        }); },
        onResult: (result, job) => this.result(result, job),
        onError: error => { this.stop(); message(error.name === 'TimeoutError' ? '처리 시간이 초과되었습니다. 문장을 짧게 나누어 다시 말해 주세요.' : `${error.message} 처리 대기를 취소했습니다. 원문 입력으로 다시 시도할 수 있습니다.`); },
        onChange: size => { $('queueStatus').textContent = size ? `${size}개 발화를 순서대로 처리 중입니다.` : ''; },
      });
      $('micStart').onclick = () => this.start(); $('micStop').onclick = () => this.stop();
      $('engineRefresh').onclick = () => this.refresh(true);
      $('autoSend').checked = true;
      $('autoSend').onchange = () => { this.modeVersion++; $('autoSendState').textContent = $('autoSend').checked ? 'ON' : 'OFF'; };
      $('translateLocal').onclick = () => {
        const text = $('original').value.trim();
        if (!text || text.length > 500) return message('자동 번역할 원문을 1~500자로 입력하세요.');
        this.enqueue({ type: 'translate', text, editorVersion: this.editorVersion });
      };
      for (const id of ['original', 'translated']) $(id).addEventListener('input', () => { this.editorVersion++; });
    }
    update() {
      const room = this.getRoom();
      const directionKey = `${room?.id}:${room?.sourceLang}:${room?.targetLang}`;
      if (directionKey !== this.roomId) { this.stop(); this.drafts = []; this.selectedId = null; this.renderDrafts(); this.roomId = directionKey; }
      if (room?.status !== 'live' && this.recording) this.stop();
      $('micStart').disabled = !this.ready || this.speechReady === false || !this.canRecord() || room?.status !== 'live' || this.recording;
      $('micStop').disabled = !this.recording;
      $('translateLocal').disabled = !this.ready || !room || room.status === 'ended';
      $('autoSend').disabled = room?.status !== 'live';
    }
    async refresh(manual = false) {
      if (this.refreshing) return;
      this.refreshing = true;
      if (manual) { $('engineCard').dataset.state = 'loading'; $('engineBadge').textContent = '확인 중…'; $('engineRefresh').disabled = true; }
      try {
        const state = await this.api('/api/offline');
        this.ready = state.state === 'ready'; this.speechReady = state.speechReady;
        $('engineCard').dataset.state = !this.ready ? 'error' : state.speechReady === false ? 'loading' : 'ready';
        $('engineBadge').textContent = !this.ready ? '설정 오류' : state.speechReady === false ? '음성 인식 준비 중' : '사용 준비됨';
        $('engineDetail').textContent = '상태 확인: ' + new Date().toLocaleTimeString() + ' · Gemini 연결은 번역 요청 시 확인 · 로컬 VRAM 사용량: 미측정';
        $('engineStatus').textContent = `${state.message}${state.speechMessage ? ` · ${state.speechMessage}` : ''}${state.device ? ` · ${state.device === 'cuda' ? 'GPU 사용' : 'CPU 사용'}` : ''}`;
      } catch { $('engineCard').dataset.state = 'error'; $('engineBadge').textContent = '연결 오류'; this.ready = false; $('engineStatus').textContent = '로컬 서버에 연결할 수 없습니다.'; }
      this.refreshing = false; $('engineRefresh').disabled = false;
      if (!this.ready && this.recording) this.stop();
      this.update();
    }
    async start() {
      if (!this.ready || this.speechReady === false || !this.canRecord() || this.getRoom()?.status !== 'live' || this.recording) return;
      this.recording = true; this.update();
      try { await this.microphone.start(); }
      catch (error) { this.stop(); this.message(error.message); }
    }
    stop() {
      this.recording = false; this.modeVersion++; this.queue?.cancel(); this.microphone.stop();
      $('autoSendState').textContent = $('autoSend').checked ? 'ON' : 'OFF';
      $('micStart').disabled = !this.ready || this.speechReady === false || !this.canRecord() || this.getRoom()?.status !== 'live'; $('micStop').disabled = true;
    }
    enqueue(job) {
      const room = this.getRoom();
      if (!room || !this.ready || (job.type === 'audio' && (!this.recording || room.status !== 'live'))) return;
      if (this.drafts.length >= 15 || !this.queue.add({ ...job, room: { ...room }, auto: job.type === 'audio' && $('autoSend').checked, modeVersion: this.modeVersion })) {
        this.stop(); this.message('처리가 밀려 마이크와 처리 대기를 멈췄습니다. 검토 대기함을 정리한 뒤 마지막 문장부터 다시 말해 주세요.');
      }
    }
    async result(result, job) {
      if (result.silent) return;
      if (this.getRoom()?.id !== job.room.id || this.getRoom()?.status === 'ended') return;
      if (this.getRoom()?.sourceLang !== job.room.sourceLang || this.getRoom()?.targetLang !== job.room.targetLang) return;
      if (!result.original || !result.translated) throw new Error('인식 또는 번역 결과가 비어 있습니다.');
      const candidate = { ...result, id: crypto.randomUUID() };
      if (job.auto && job.modeVersion === this.modeVersion && $('autoSend').checked && this.getRoom()?.status === 'live') {
        if (await this.send('caption', { original: result.original, translated: result.translated, expectedRevision: job.room.revision })) return;
        this.stop();
      }
      this.drafts.push(candidate); this.renderDrafts();
      if ((job.type === 'translate' && job.editorVersion === this.editorVersion && $('original').value.trim() === job.text) || (!$('original').value && !$('translated').value)) this.select(candidate);
    }
    select(candidate) {
      $('original').value = candidate.original; $('translated').value = candidate.translated;
      this.editorVersion++; this.selectedId = candidate.id;
      this.message('번역문을 확인·수정한 뒤 자막 전송을 누르세요.');
    }
    sent() { if (this.selectedId) { this.drafts = this.drafts.filter(item => item.id !== this.selectedId); this.selectedId = null; this.renderDrafts(); } }
    renderDrafts() {
      $('drafts').replaceChildren();
      for (const draft of this.drafts) {
        const card = document.createElement('div'); card.className = 'draft';
        const original = document.createElement('p'); original.textContent = draft.original;
        const translated = document.createElement('p'); translated.textContent = draft.translated;
        const detail = document.createElement('small'); detail.textContent = `${draft.provider} · ${(draft.elapsedMs / 1000).toFixed(1)}초`;
        const review = document.createElement('button'); review.type = 'button'; review.className = 'secondary'; review.textContent = '검토'; review.onclick = () => this.select(draft);
        const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.className = 'secondary'; dismiss.textContent = '대기함에서 제외'; dismiss.onclick = () => { this.drafts = this.drafts.filter(item => item.id !== draft.id); this.renderDrafts(); };
        card.append(original, translated, detail, review, dismiss); $('drafts').append(card);
      }
    }
  }
  globalThis.LiveOfflineHost = OfflineHost;
})();
