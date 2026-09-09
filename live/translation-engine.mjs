import { startGroqEngine } from './offline-engine.mjs';
import { createTranslationProvider } from './translation-provider.mjs';

export function createTranslationEngine({ speech = startGroqEngine(), provider = createTranslationProvider() } = {}) {
  let pending = 0;
  return {
    compileContext(data) { return provider.compileContext(data); },
    getStatus() { const status = provider.getStatus(); const stt = speech.getStatus(); return { ...status, speechReady: stt.state === 'ready', speechNeedsKey: stt.requiresKey === true, speechMessage: stt.message }; },
    async run(type, data) {
      pending++; const started = performance.now();
      try {
        data.signal?.throwIfAborted();
        const speechStarted = performance.now();
        const recognized = type === 'audio' || type === 'partial' ? await speech.run(type, data) : { original: data.text };
        const speechMs = performance.now() - speechStarted;
        data.signal?.throwIfAborted();
        if (recognized.silent) return recognized;
        if (type === 'partial') return { ...recognized, isFinal: false, elapsedMs: performance.now() - started, speechMs, translationMs: 0 };
        if (data.acceptRecognition && !data.acceptRecognition(recognized.original)) return { ...recognized, silent: true, hallucinated: true };
        data.onRecognized?.(recognized.original);
        const translationStarted = performance.now();
        const { groqApiKey, ...translationData } = data;
        const result = await provider.translate({ ...translationData, text: recognized.original, isFinal: true,
          onDraft: draft => data.onDraft?.(draft) });
        const whisperInferenceMs = recognized.whisperInferenceMs ?? speechMs;
        return { ...result, elapsedMs: performance.now() - started, speechMs, translationMs: performance.now() - translationStarted, vadWaitMs: Number(data.vadWaitMs) || 0, whisperInferenceMs, whisperQueueWaitMs: recognized.whisperQueueWaitMs ?? 0 };
      } finally { pending--; }
    },
    close() { speech.close(); provider.close?.(); },
  };
}
