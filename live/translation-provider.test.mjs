import test from 'node:test';
import assert from 'node:assert/strict';
import { GeminiProvider, FastTranslationProvider, TwoPassTranslationProvider, createTranslationProvider, validateTranslationOutput, stripRepeatedText } from './translation-provider.mjs';
import { createTranslationEngine } from './translation-engine.mjs';
const answer = value => new Response(`data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: value }] } }] })}\n\n`, {headers:{'Content-Type':'text/event-stream'}});
test('Gemini sends bounded context and key only in header, parses translation', async () => {
  const provider = new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash', apiKey: 'test-secret', fetchImpl: async (url, options) => {
    assert(!url.includes('test-secret')); assert.equal(options.headers['x-goog-api-key'], 'test-secret');
    const body = JSON.parse(options.body); const input = JSON.parse(body.contents[0].parts[0].text);
    assert.equal(input.previousSentences.length, 2); assert.equal(input.targetLang, 'ko');
    assert.equal(body.generationConfig.temperature, 0.3); assert.equal(body.generationConfig.maxOutputTokens, 200);
    assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 0);
    assert(!options.body.includes('audio')); return answer('좋은 아침입니다.');
  } });
  const result = await provider.translate({ isFinal: true, text: 'Selamat pagi.', sourceLang: 'id', targetLang: 'ko', context: Array(8).fill('earlier') });
  assert.equal(result.translated, '좋은 아침입니다.');
});
test('missing key, rate limit, malformed and unfinished outputs fail closed', async () => {
  const input = { isFinal: true, text: 'hello', sourceLang: 'en', targetLang: 'ko' };
  await assert.rejects(new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash', apiKey: '' }).translate(input), /GEMINI_API_KEY/);
  for (const response of [answer(''), { ok: true, json: async () => ({ candidates: [{ finishReason: 'MAX_TOKENS' }] }) }]) {
    await assert.rejects(new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash', apiKey: 'secret', fetchImpl: async () => response }).translate(input));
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
test('recognition guard drops a repeated pause hallucination before translation starts', async () => {
  let calls = 0;
  const engine = createTranslationEngine({ speech: { getStatus: () => ({ state: 'ready' }), close() {}, run: async () => ({ original: '감사합니다.' }) },
    provider: { getStatus: () => ({ state: 'ready' }), close() {}, translate: async () => { calls++; return { translated: 'Terima kasih.' }; } } });
  const result = await engine.run('audio', { acceptRecognition: () => false });
  assert.equal(result.silent, true); assert.equal(result.hallucinated, true); assert.equal(calls, 0);
});
test('429, 503, and rate-limit streams immediately retain the source transcript', async () => {
  for (const failure of [
    () => ({ ok: false, status: 429 }),
    () => ({ ok: false, status: 503 }),
    () => new Response(`data: ${JSON.stringify({ error: { code: 429, message: 'RESOURCE_EXHAUSTED quota' } })}\n\n`),
  ]) {
    let calls = 0;
    const provider = new GeminiProvider({ apiKey: 'test', intervalMs: 0, fetchImpl: async () => { calls++; return failure(); } });
    const result = await provider.translate({ isFinal: true, text: 'hello', sourceLang: 'en', targetLang: 'ko' });
    assert.equal(result.original, 'hello'); assert.equal(result.translated, ''); assert.equal(result.fallback, 'stt');
    assert.equal(calls, 1);
  }
});
test('two-pass provider publishes a fast draft before Gemini patch and retains it on Gemini quota failure', async () => {
  let request, published;
  const fast = new FastTranslationProvider({ apiKey: 'fast-key', fetchImpl: async (_, options) => {
    request = options; return Response.json({ data: { translations: [{ translatedText: 'gereja &amp; sekolah' }] } });
  } });
  const patch = { getStatus: () => ({ state: 'ready', message: 'Gemini ready' }), close() {},
    translate: async () => ({ original: '교회와 학교', translated: '', fallback: 'stt' }), compileContext: async () => ({}) };
  const provider = new TwoPassTranslationProvider({ fast, patch });
  const result = await provider.translate({ isFinal: true, text: '교회와 학교', sourceLang: 'ko', targetLang: 'id', onDraft: value => { published = value; } });
  assert.equal(request.headers['x-goog-api-key'], 'fast-key');
  assert.deepEqual(JSON.parse(request.body), { q: '교회와 학교', source: 'ko', target: 'id', format: 'text' });
  assert.equal(published.translated, 'gereja & sekolah');
  assert.equal(result.translated, 'gereja & sekolah'); assert.equal(result.translationStatus, 'draft-only');
});
test('Gemini refinement returns corrected source and target together', async () => {
  let request;
  const provider = new GeminiProvider({ apiKey: 'test', intervalMs: 0, fetchImpl: async (_, options) => {
    request = JSON.parse(options.body);
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ correctedSource: '하나님의 은혜', correctedTarget: 'anugerah Allah' }) }] } }] });
  } });
  const result = await provider.refine({ text: '하나님 은혜', draftTranslation: 'anugerah tuhan', sourceLang: 'ko', targetLang: 'id', compiledContext: { nmtGlossary: { 은혜: 'anugerah' } } });
  assert.equal(result.original, '하나님의 은혜'); assert.equal(result.translated, 'anugerah Allah');
  assert.equal(JSON.parse(request.contents[0].parts[0].text).draftTranslation, 'anugerah tuhan'); provider.close();
});
test('tokens arrive before stream completion across split UTF8 and CRLF boundaries', async () => {
  let controller;
  const first = Promise.withResolvers(); const tokens = [];
  const provider = new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash', apiKey: 'test', fallbackModels: [], fetchImpl: async () => new Response(new ReadableStream({ start(c) { controller = c; } })) });
  const pending = provider.translate({ isFinal: true,text:'Hello',sourceLang:'en',targetLang:'ko',onToken(token) {tokens.push(token);first.resolve();}});
  await new Promise(resolve => setImmediate(resolve));
  const packet = new TextEncoder().encode(`data: ${JSON.stringify({candidates:[{content:{parts:[{thought:true,text:'hidden'},{text:'안녕'}]}}]})}\r\n\r\n`);
  for (const byte of packet) controller.enqueue(Uint8Array.of(byte));
  await first.promise;
  assert.deepEqual(tokens,['안녕']);
  controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:'하세요'}]}}]})}`));
  controller.close();
  assert.equal((await pending).translated,'안녕하세요');
});
test('truncated streamed output is never accepted as final', async () => {
  const provider = new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash',apiKey:'test', fetchImpl:async()=>new Response(`data: ${JSON.stringify({candidates:[{finishReason:'MAX_TOKENS',content:{parts:[{text:'incomplete'}]}}]})}\n\n`)});
  await assert.rejects(provider.translate({ isFinal: true,text:'hello',sourceLang:'en',targetLang:'ko'}), /완전한/);
});

test('target language is explicit and recognition metadata cannot change Gemini direction', async () => {
  let request;
  const provider = new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash', apiKey: 'test', fetchImpl: async (_, options) => { request = JSON.parse(options.body); return answer('Selamat pagi.'); } });
  const engine = createTranslationEngine({ provider, speech: { run: async () => ({ original: '좋은 아침입니다.', sourceLang: 'id', targetLang: 'ko' }) } });
  const result = await engine.run('audio', { sourceLang: 'ko', targetLang: 'id' });
  assert.equal(result.targetLang, 'id');
  assert.equal(JSON.parse(request.contents[0].parts[0].text).targetLang, 'id');
  assert.match(request.systemInstruction.parts[0].text, /strictly into id \(Language Code\/Name: Indonesian\)/);
  assert.match(request.systemInstruction.parts[0].text, /Do NOT output in ko/);
  assert.match(request.systemInstruction.parts[0].text, /repetitive/);
  await assert.rejects(provider.translate({ isFinal: true, text: 'hello', sourceLang: 'ko' }), /언어/);
});

test('Korean leakage is rejected before tokens while repetition is stripped', async () => {
  const tokens = [];
  const provider = new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash', apiKey: 'test', fetchImpl: async () => answer('너무 너무 안 될까?') });
  await assert.rejects(provider.translate({ isFinal: true, text: 'source', sourceLang: 'ko', targetLang: 'id', onToken: token => tokens.push(token) }), /도착 언어/);
  assert.deepEqual(tokens, []);
  assert.equal(stripRepeatedText('너무 너무 안 될까? 너무 너무 안 될까? 너무 너무 안 될까?'), '너무 너무 안 될까?');
  assert.equal(stripRepeatedText('sangat sangat sangat bagus'), 'sangat bagus');
  assert.doesNotThrow(() => validateTranslationOutput('Anak-anak sangat senang.', 'id'));
  assert.equal(stripRepeatedText('너무 너무 좋아요.'), '너무 너무 좋아요.');
});

test('repetitions across SSE events replace only accumulated translation and finish cleanly', async () => {
  const packets = ['sangat ', 'sangat ', 'sangat ', 'sangat ', 'bagus.'].map(text =>
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`).join('') +
    `data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP' }] })}\n\n`;
  let visible = '', replacements = 0, request;
  const provider = new GeminiProvider({ intervalMs: 0, model: 'gemini-2.5-flash', apiKey: 'test', fetchImpl: async (_, options) => { request = JSON.parse(options.body); return new Response(packets); } });
  const result = await provider.translate({ isFinal: true, text: 'hello hello hello', sourceLang: 'en', targetLang: 'id',
    onToken: (text, metrics) => { if (typeof metrics.replaceText === 'string') { visible = metrics.replaceText; replacements++; } else visible += text; } });
  assert.equal(JSON.parse(request.contents[0].parts[0].text).currentText, 'hello');
  assert.equal(result.translated, 'sangat bagus.'); assert.equal(visible, result.translated);
  assert.equal(replacements, 1);
});
