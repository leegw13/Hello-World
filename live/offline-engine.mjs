import { CloudGate } from './cloud-gate.mjs';
import { stripRepeatedText } from './translation-provider.mjs';
import { speechSupported } from './languages.mjs';

// Compatibility filename/export only: the live runtime never starts Python or GPU workers.
export function startGroqEngine({ apiKey = process.env.GROQ_API_KEY, fetchImpl = fetch,
  intervalMs = 3100 } = {}) {
  const gate = new CloudGate({ intervalMs, limit: 8 });
  return {
    getStatus: () => ({ state: apiKey ? 'ready' : 'error', requiresKey: !apiKey, provider: 'groq', model: 'whisper-large-v3',
      message: apiKey ? 'Groq Whisper · 클라우드 음성 인식 (무료 계정 한도 적용)' : '진행자 설정에서 Groq API 키를 저장하거나 .env에 GROQ_API_KEY를 설정하세요.' }),
    async run(type, data) {
      data.signal?.throwIfAborted();
      // Free Whisper has a small RPM allowance. Never spend it on superseded partials.
      if (type === 'partial') return { silent: true, isFinal: false };
      const key = typeof data.groqApiKey === 'string' && data.groqApiKey.trim() ? data.groqApiKey.trim() : apiKey;
      if (!key || key.length > 512 || /\s/.test(key)) throw new Error('진행자 설정의 Groq API 키를 확인하세요.');
      if (!speechSupported(data.sourceLang)) throw new Error('Unsupported speech language');
      const audio = Buffer.isBuffer(data.audio) ? data.audio : Buffer.from(data.audio, 'base64');
      if (audio.length < 44 || audio.length > 512044 || audio.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Invalid WAV audio');
      const queued = performance.now();
      return gate.run(async signal => {
        const started = performance.now();
        const form = new FormData();
        form.set('file', new Blob([audio], { type: 'audio/wav' }), 'utterance.wav');
        form.set('model', 'whisper-large-v3'); form.set('language', data.sourceLang);
        form.set('response_format', 'verbose_json'); form.set('temperature', '0');
        const prompt = String(data.compiledContext?.sttKeywords || '').slice(0, 800);
        if (prompt) form.set('prompt', prompt);
        const response = await fetchImpl('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        });
        if (!response.ok) { const error = new Error(`Groq 음성 인식 실패 (${response.status}). 무료 할당량과 API 키를 확인하세요.`); error.status = response.status; throw error; }
        const result = await response.json();
        signal.throwIfAborted();
        const usable = Array.isArray(result.segments) ? result.segments.filter(s =>
          !(s.no_speech_prob >= 0.45 || s.compression_ratio > 2.2)).map(s => s.text || '').join(' ') : result.text;
        const original = stripRepeatedText(String(usable || '')).trim().slice(0, 2000);
        const pausePhrase = original.replace(/[.…\s]+/gu, '').toLocaleLowerCase('ko');
        const likelyPauseHallucination = Number(data.speechVoiceMs || 0) < 700 &&
          /^(감사합니다|다운|앱은|thankyou|subtitles?)$/u.test(pausePhrase);
        if (likelyPauseHallucination) return { original: '', silent: true, hallucinated: true,
          whisperQueueWaitMs: Math.round(started - queued), whisperInferenceMs: Math.round(performance.now() - started) };
        return { original, silent: !original, sourceLang: data.sourceLang, targetLang: data.targetLang,
          whisperQueueWaitMs: Math.round(started - queued), whisperInferenceMs: Math.round(performance.now() - started) };
      }, data.signal ? AbortSignal.any([data.signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000));
    },
    close() { gate.close(); },
  };
}
export const startOfflineEngine = startGroqEngine;
