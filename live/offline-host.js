(() => {
  const $ = id => document.getElementById(id);
  const processingLag = text => /queue full|시간.*초과|처리.*지연|요청이 밀리고|\b(?:429|503)\b/i.test(text || '');
  const createClientId = () => {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
    const words = new Uint32Array(4); globalThis.crypto?.getRandomValues?.(words);
    return words.some(Boolean) ? [...words].map(word => word.toString(36)).join('-') : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  };
  const groqKey = () => { try { return localStorage.getItem('helloworld-groq-key') || ''; } catch { return ''; } };
  const contextHeader = () => { const value = JSON.stringify({ keywords: ($('contextKeywords')?.value || '').split(',').map(s => s.trim()).filter(Boolean) }); return btoa(unescape(encodeURIComponent(value))); };
  class OfflineHost {
    constructor({ api, getRoom, send, message, canRecord = () => true }) {
      Object.assign(this, { api, getRoom, send, message, canRecord });
      this.ready = false; this.recording = false; this.drafts = []; this.modeVersion = 0; this.editorVersion = 0;
      this.microphone = new LiveAudio.Microphone({
        onSegment: (audio, telemetry = {}) => this.enqueue({ type: 'audio', audio, ...telemetry }),
        onPartial: (audio, telemetry = {}) => this.enqueue({ type: 'partial', audio, ...telemetry }),
        onLevel: level => { $('micLevel').value = level; },
        onState: text => { $('micStatus').textContent = text; },
        onError: text => { if (!processingLag(text)) this.stop(); message(text); },
        socketConfig: () => { const room = this.getRoom(); return { roomId: room?.id, token: room?.token, revision: room?.revision, sourceLang: room?.sourceLang, targetLang: room?.targetLang, apiKey: localStorage.getItem('helloworld-gemini-key') || '', groqApiKey: groqKey(), context: { keywords: ($('contextKeywords')?.value || '').split(',').map(s => s.trim()).filter(Boolean) } }; },
        onResult: result => {
          const room = this.getRoom();
          if (result.roomId !== room?.id || result.revision !== room?.revision) return;
          return this.result(result, { type: 'audio', room: { ...room }, auto: $('autoSend').checked, modeVersion: this.modeVersion });
        },
      });
      this.queue = new LiveInferenceQueue({ limit: 3, dropOldest: true, onDrop: () => { $('queueStatus').textContent = '처리 지연으로 오래된 음성 청크를 건너뛰었습니다.'; },
        run: (job, signal) => {
          const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(120000) : null;
          const requestSignal = timeout && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal;
          return api(`/api/rooms/${job.room.id}/${job.type === 'audio' || job.type === 'partial' ? (job.type === 'partial' ? 'partial' : 'audio') : 'translate'}`, {
          method: 'POST', signal: requestSignal,
          headers: { Authorization: `Bearer ${job.room.token}`, ...(job.utteranceId ? { 'X-Utterance-Id': job.utteranceId } : {}), 'X-Live-Revision': String(job.room.revision ?? 0), 'X-Gemini-API-Key': localStorage.getItem('helloworld-gemini-key') || '', 'X-Groq-API-Key': job.type === 'audio' || job.type === 'partial' ? groqKey() : '', 'X-Live-Context': contextHeader(), 'X-VAD-Wait-Ms': String(job.vadWaitMs || 0), 'Content-Type': job.type === 'audio' || job.type === 'partial' ? 'audio/wav' : 'application/json' },
          body: job.type === 'audio' || job.type === 'partial' ? job.audio : JSON.stringify({ text: job.text }),
        }); },
        onResult: (result, job) => this.result(result, job),
        onError: error => {
          if (error.name === 'TimeoutError' || processingLag(error.message)) { message('처리가 지연되어 해당 음성을 건너뛰었습니다. 마이크는 유지됩니다.'); return; }
          this.stop(); message(`${error.message} 처리 대기를 취소했습니다. 원문 입력으로 다시 시도할 수 있습니다.`);
        },
        onChange: size => { $('queueStatus').textContent = size ? `${size}개 발화를 순서대로 처리 중입니다.` : ''; },
      });
      $('micStart').onclick = () => this.start(); $('micStop').onclick = () => this.stop();
      this.wakeLock = null;
      if ($('groqApiKey')) $('groqApiKey').value = groqKey();
      $('saveGroqApiKey')?.addEventListener('click', () => {
        try {
          const key = $('groqApiKey').value.trim();
          if (key.length > 512 || /\s/.test(key)) throw new Error('Groq API 키 형식을 확인하세요.');
          if (key) localStorage.setItem('helloworld-groq-key', key); else localStorage.removeItem('helloworld-groq-key');
          $('groqSettingsStatus').textContent = key ? 'Groq 키를 저장했습니다. 마이크를 다시 켜면 적용됩니다.' : '브라우저 Groq 키를 삭제했습니다. 서버 기본 키를 사용합니다.';
          void this.refresh();
        } catch (error) { this.message(error.message || '브라우저 저장소를 사용할 수 없습니다.'); }
      });
      try { if ($('geminiApiKey')) $('geminiApiKey').value = localStorage.getItem('helloworld-gemini-key') || ''; } catch {}
      $('saveApiKey')?.addEventListener('click', () => {
        try {
          const key = $('geminiApiKey').value.trim();
          if (key) localStorage.setItem('helloworld-gemini-key', key); else localStorage.removeItem('helloworld-gemini-key');
          if ($('settingsStatus')) $('settingsStatus').textContent = key ? 'API 키를 저장했습니다. 마이크를 다시 켜면 적용됩니다.' : '브라우저에 저장된 API 키를 삭제했습니다.';
        } catch { this.message('브라우저 저장소를 사용할 수 없습니다. 개인정보 보호 설정을 확인하세요.'); }
      });
      // API keys remain in browser storage. Translation context is session-only.
      try { localStorage.removeItem('helloworld-live-context'); } catch {}
      $('saveContext')?.addEventListener('click', () => this.prepareContext(true).catch(error => this.message(error.message)));
      $('engineRefresh').onclick = () => this.refresh(true);
      $('autoSend').checked = true;
      $('autoSend').onchange = () => { this.modeVersion++; $('autoSendState').textContent = $('autoSend').checked ? 'ON' : 'OFF'; };
      $('translateLocal').onclick = async () => {
        const text = $('original').value.trim();
        if (!text || text.length > 500) return message('자동 번역할 원문을 1~500자로 입력하세요.');
        if (this.getRoom()?.status !== 'live') { try { await this.prepareContext(); } catch (error) { return message(error.message); } }
        this.enqueue({ type: 'translate', text, editorVersion: this.editorVersion });
      };
      for (const id of ['original', 'translated']) $(id).addEventListener('input', () => { this.editorVersion++; });
    }
    setContextProgress(active, percent = 0, text = '') {
      const panel = $('contextProgress'), bar = $('contextProgressBar'), label = $('contextProgressText'), value = $('contextProgressPercent');
      if (!panel) return;
      panel.hidden = !active;
      if (bar) bar.value = percent;
      if (label && text) label.textContent = text;
      if (value) value.textContent = `${percent}%`;
    }
    async prepareContext(force = false) {
      const room = this.getRoom(), input = ($('contextKeywords')?.value || '').trim();
      if (!room) throw new Error('먼저 방을 만드세요.');
      const signature = JSON.stringify([room.id, room.sourceLang, room.targetLang, input]);
      if (this.compiledSignature === signature || (!force && !input && !this.compiledSignature)) return;
      if (room.status === 'live') throw new Error('송출을 일시정지한 뒤 문맥을 저장하세요.');
      if (this.compiling) throw new Error('문맥 저장이 진행 중입니다.');
      this.compiling = true; this.setContextProgress(true, 15, '문맥과 용어를 준비하는 중…'); this.update();
      try {
        $('settingsStatus').textContent = '문맥 사전 컴파일 중';
        this.setContextProgress(true, 55, '번역 용어집을 생성하는 중…');
        await this.api(`/api/rooms/${room.id}/context-compile`, { method: 'POST',
          headers: { Authorization: `Bearer ${room.token}`, 'X-Live-Revision': String(room.revision), 'X-Gemini-API-Key': localStorage.getItem('helloworld-gemini-key') || '' },
          body: JSON.stringify({ input }) });
        this.compiledSignature = signature;
        this.setContextProgress(true, 100, '문맥 저장을 완료했습니다.');
        $('settingsStatus').textContent = '문맥 저장 완료 · 음성 키워드와 번역 용어집을 적용합니다.';
      } catch (error) { this.setContextProgress(true, 0, '문맥 저장에 실패했습니다.'); $('settingsStatus').textContent = '문맥 저장 실패 · 다시 저장한 뒤 송출하세요.'; throw error; }
      finally {
        this.compiling = false; this.update();
        if (!$('contextProgressText')?.textContent.includes('실패')) {
          if (typeof setTimeout === 'function') setTimeout(() => this.setContextProgress(false), 900);
          else this.setContextProgress(false);
        }
      }
    }
    update() {
      const room = this.getRoom();
      const directionKey = `${room?.id}:${room?.sourceLang}:${room?.targetLang}`;
      if (directionKey !== this.roomId) { this.stop(); this.drafts = []; this.selectedId = null; this.selectedUtteranceId = null; this.renderDrafts(); this.roomId = directionKey; }
      if (room?.status !== 'live' && this.recording) this.stop();
      $('micStart').disabled = !this.ready || this.speechReady === false || !this.canRecord() || room?.status !== 'live' || this.recording;
      $('micStop').disabled = !this.recording;
      $('translateLocal').disabled = !this.ready || !room || room.status === 'ended';
      $('autoSend').disabled = room?.status !== 'live';
      const guide = $('broadcastGuide');
      if (guide) {
        guide.textContent = room?.status === 'ended' ? '방이 종료되었습니다. 새 방을 만들어 다시 시작하세요.'
          : !this.ready || this.speechReady === false ? '음성 인식 준비 상태를 확인하세요. 필요한 API 키는 아래 설정에서 입력할 수 있습니다.'
          : !this.canRecord() ? '이 기기에서는 마이크를 사용할 수 없습니다. 직접 입력해서 자막 보내기를 이용하세요.'
          : room?.status !== 'live' ? '준비되었습니다. 송출 시작을 누른 뒤 마이크를 켜세요.'
          : this.recording ? '마이크로 듣고 있습니다. 아래 입력 크기와 처리 상태를 확인하세요.'
          : '송출 중입니다. 마이크 켜기를 누르면 음성 인식을 시작합니다.';
      }
      if ($('saveContext')) $('saveContext').disabled = this.compiling || !room || ['live', 'ended'].includes(room.status);
      if ($('contextKeywords')) $('contextKeywords').disabled = this.compiling || ['live', 'ended'].includes(room?.status);
    }
    async refresh(manual = false) {
      if (this.refreshing) return;
      this.refreshing = true;
      if (manual) { $('engineCard').dataset.state = 'loading'; $('engineBadge').textContent = '확인 중…'; $('engineRefresh').disabled = true; }
      try {
        const state = await this.api('/api/offline');
        this.ready = state.state === 'ready'; this.speechReady = state.speechReady || (state.speechNeedsKey === true && Boolean(groqKey()));
        $('engineCard').dataset.state = !this.ready ? 'error' : this.speechReady === false ? 'loading' : 'ready';
        $('engineBadge').textContent = !this.ready ? '설정 오류' : this.speechReady === false ? '음성 인식 준비 중' : '사용 준비됨';
        $('engineDetail').textContent = '상태 확인: ' + new Date().toLocaleTimeString() + ' · Groq/Gemini 클라우드 · API 연결은 요청 시 확인';
        $('engineStatus').textContent = `${state.message}${state.speechNeedsKey && groqKey() ? ' · Groq 브라우저 키 설정 완료 (연결은 음성 인식 시 확인)' : state.speechMessage ? ` · ${state.speechMessage}` : ''}${state.device ? ` · ${state.device === 'cuda' ? 'GPU 사용' : 'CPU 사용'}` : ''}`;
      } catch { $('engineCard').dataset.state = 'error'; $('engineBadge').textContent = '연결 오류'; this.ready = false; $('engineStatus').textContent = '로컬 서버에 연결할 수 없습니다.'; }
      this.refreshing = false; $('engineRefresh').disabled = false;
      if (!this.ready && this.recording) this.stop();
      this.update();
    }
    async start() {
      if (!this.ready || this.speechReady === false || !this.canRecord() || this.getRoom()?.status !== 'live' || this.recording) return;
      this.recording = true; this.update();
      try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
      try { await this.microphone.start(); }
      catch (error) { this.stop(); this.message(error.message); }
    }
    stop() {
      this.recording = false; this.modeVersion++; this.queue?.cancel(); this.microphone.stop();
      this.wakeLock?.release?.().catch?.(() => {}); this.wakeLock = null;
      $('autoSendState').textContent = $('autoSend').checked ? 'ON' : 'OFF';
      $('micStart').disabled = !this.ready || this.speechReady === false || !this.canRecord() || this.getRoom()?.status !== 'live'; $('micStop').disabled = true;
      if ($('broadcastGuide')) $('broadcastGuide').textContent = '마이크가 꺼져 있습니다. 준비 상태를 확인한 뒤 다시 켜세요.';
    }
    enqueue(job) {
      const room = this.getRoom();
      if (!room || !this.ready || (job.type === 'audio' && (!this.recording || room.status !== 'live'))) return;
      if (this.drafts.length >= 15) this.drafts.shift();
      if (!this.queue.add({ ...job, room: { ...room }, auto: job.type === 'audio' && $('autoSend').checked, modeVersion: this.modeVersion })) this.message('처리가 지연되어 오래된 음성 청크를 건너뛰었습니다.');
    }
    async result(result, job) {
      if (result.silent) return;
      if (job.type === 'partial') return;
      if (this.getRoom()?.id !== job.room.id || this.getRoom()?.status === 'ended') return;
      if (this.getRoom()?.sourceLang !== job.room.sourceLang || this.getRoom()?.targetLang !== job.room.targetLang) return;
      if (!result.original || (!result.translated && result.fallback !== 'stt')) throw new Error('인식 또는 번역 결과가 비어 있습니다.');
      const candidate = { ...result, id: createClientId() };
      if (job.auto && job.modeVersion === this.modeVersion && $('autoSend').checked && this.getRoom()?.status === 'live') {
        if (await this.send('caption', { original: result.original, translated: result.translated, fallback: result.fallback, utteranceId: result.utteranceId, expectedRevision: job.room.revision })) return;
        this.stop();
      }
      this.drafts.push(candidate); this.renderDrafts();
      if ((job.type === 'translate' && job.editorVersion === this.editorVersion && $('original').value.trim() === job.text) || (!$('original').value && !$('translated').value)) this.select(candidate);
    }
    select(candidate) {
      const editor = $('original').closest?.('.manual-caption');
      if (editor) editor.open = true;
      $('original').value = candidate.original; $('translated').value = candidate.translated;
      this.editorVersion++; this.selectedId = candidate.id; this.selectedUtteranceId = candidate.utteranceId;
      this.message('번역문을 확인·수정한 뒤 자막 전송을 누르세요.');
    }
    sent() { this.selectedUtteranceId = null; if (this.selectedId) { this.drafts = this.drafts.filter(item => item.id !== this.selectedId); this.selectedId = null; this.renderDrafts(); } }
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
