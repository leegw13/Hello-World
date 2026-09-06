import test from 'node:test';
import assert from 'node:assert/strict';
import { GeminiProvider, createTranslationProvider } from './translation-provider.mjs';
import { createTranslationEngine } from './translation-engine.mjs';
const answer = value => ({ ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ translated: value }) }] } }] }) });
test('Gemini sends bounded context and key only in header, parses translation', async () => {
  const provider = new GeminiProvider({ apiKey: 'test-secret', fetchImpl: async (url, options) => {
    assert(!url.includes('test-secret')); assert.equal(options.headers['x-goog-api-key'], 'test-secret');
    const body = JSON.parse(options.body); const input = JSON.parse(body.contents[0].parts[0].text);
    assert.equal(input.previousSentences.length, 5); assert.equal(input.targetLang, 'ko');
    assert(!options.body.includes('audio')); return answer('좋은 아침입니다.');
  } });
  const result = await provider.translate({ text: 'Selamat pagi.', sourceLang: 'id', targetLang: 'ko', context: Array(8).fill('earlier') });
  assert.equal(result.translated, '좋은 아침입니다.');
});
test('missing key, rate limit, malformed and unfinished outputs fail closed', async () => {
  const input = { text: 'hello', sourceLang: 'en', targetLang: 'ko' };
  await assert.rejects(new GeminiProvider({ apiKey: '' }).translate(input), /GEMINI_API_KEY/);
  for (const response of [{ ok: false, status: 429 }, answer(''), { ok: true, json: async () => ({ candidates: [{ finishReason: 'MAX_TOKENS' }] }) }]) {
    await assert.rejects(new GeminiProvider({ apiKey: 'secret', fetchImpl: async () => response }).translate(input));
  }
});
test('provider injection supports local strategy and speech stays separate', async () => {
  let translated = 0;
  const local = { getStatus: () => ({ state: 'ready' }), translate: async data => { translated++; return { original: data.text, translated: 'local result' }; } };
  assert.equal(createTranslationProvider('local', { local: () => local }), local);
  const engine = createTranslationEngine({ provider: local, speech: { getStatus: () => ({ state: 'error' }), run: async () => ({ original: '', silent: true }), close() {} } });
  assert.equal(engine.getStatus().state, 'ready'); assert.equal(engine.getStatus().speechReady, false);
  assert.equal((await engine.run('translate', { text: 'hello' })).translated, 'local result');
  assert((await engine.run('audio', {})).silent); assert.equal(translated, 1);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(engine.run('translate', { text: 'hello', signal: controller.signal }));
  assert.equal(translated, 1);
});
