import { startOfflineEngine } from './offline-engine.mjs';
import { createTranslationProvider } from './translation-provider.mjs';

export function createTranslationEngine({ speech = startOfflineEngine(), provider = createTranslationProvider() } = {}) {
  let pending = 0;
  return {
    getStatus() { const status = provider.getStatus(); const stt = speech.getStatus(); return { ...status, speechReady: stt.state === 'ready', speechMessage: stt.message }; },
    async run(type, data) {
      if (pending >= 4) throw new Error('번역 요청이 밀리고 있습니다. 잠시 후 다시 시도하세요.');
      pending++; const started = Date.now();
      try {
        data.signal?.throwIfAborted();
        const recognized = type === 'audio' ? await speech.run('audio', data) : { original: data.text };
        data.signal?.throwIfAborted();
        if (recognized.silent) return recognized;
        const result = await provider.translate({ ...data, text: recognized.original });
        return { ...result, elapsedMs: Date.now() - started };
      } finally { pending--; }
    },
    close() { speech.close(); provider.close?.(); },
  };
}
