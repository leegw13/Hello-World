import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { startGroqEngine } from './offline-engine.mjs';
import { GeminiProvider } from './translation-provider.mjs';
import { CloudGate } from './cloud-gate.mjs';
import { createLiveServer } from './server.mjs';
import { createTranslationEngine } from './translation-engine.mjs';

test('host Groq key overrides server key, stays out of Gemini and status/results', async () => {
  const auth = [];
  const speech = startGroqEngine({ apiKey: 'server-key', intervalMs: 0, fetchImpl: async (_, options) => {
    auth.push(options.headers.Authorization); return Response.json({ text: '교회' });
  } });
  const engine = createTranslationEngine({ speech, provider: { translate: async data => {
    assert.equal(data.groqApiKey, undefined); return { original: data.text, translated: 'gereja' };
  }, getStatus: () => ({ state: 'ready' }) } });
  const result = await engine.run('audio', { audio: wave, ...input, groqApiKey: 'host-key' });
  await engine.run('audio', { audio: wave, ...input });
  assert.deepEqual(auth, ['Bearer host-key', 'Bearer server-key']);
  assert(!JSON.stringify([result, engine.getStatus()]).includes('host-key')); engine.close();
  const browserOnly = startGroqEngine({ apiKey: '', intervalMs: 0, fetchImpl: async (_, options) => {
    assert.equal(options.headers.Authorization, 'Bearer browser-key'); return Response.json({ text: '교회' });
  } });
  assert.equal(browserOnly.getStatus().requiresKey, true);
  assert.equal((await browserOnly.run('audio', { audio: wave, ...input, groqApiKey: 'browser-key' })).original, '교회'); browserOnly.close();
});

const asset = { sttKeywords: 'Jakarta, church', nmtGlossary: { 교회: 'gereja' }, domainSystemInstruction: 'A meeting in Jakarta.' };
const wave = Buffer.alloc(48); wave.write('RIFF'); wave.write('WAVE', 8);
const input = { isFinal: true, text: '교회', sourceLang: 'ko', targetLang: 'id' };
const answer = text => new Response(`data: ${JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] })}\n\n`);

test('Groq uploads WAV and compiled prompt; partials spend no requests; noisy segments are discarded', async () => {
  let calls = 0;
  const speech = startGroqEngine({ apiKey: 'groq-test', intervalMs: 0, fetchImpl: async (url, options) => {
    calls++; assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
    assert.equal(options.headers.Authorization, 'Bearer groq-test');
    assert.equal(options.body.get('model'), 'whisper-large-v3'); assert.equal(options.body.get('prompt'), asset.sttKeywords);
    assert.equal(options.body.get('language'), 'ko'); assert.deepEqual(Buffer.from(await options.body.get('file').arrayBuffer()), wave);
    return Response.json({ segments: [{ text: '...', no_speech_prob: 0.9 }, { text: 'loop', compression_ratio: 3 }, { text: '교회... 교회... 교회...' }] });
  } });
  assert((await speech.run('partial', {})).silent); assert.equal(calls, 0);
  const result = await speech.run('audio', { audio: wave, ...input, compiledContext: asset });
  assert.equal(result.original, '교회'); assert.equal(calls, 1); assert(result.whisperQueueWaitMs >= 0); speech.close();
});

test('a known pause hallucination is suppressed before it can be auto-broadcast', async () => {
  const speech = startGroqEngine({ apiKey: 'groq-test', intervalMs: 0, fetchImpl: async () =>
    Response.json({ segments: [{ text: '감사합니다.', no_speech_prob: 0.1, compression_ratio: 1 }] }) });
  const result = await speech.run('audio', { audio: wave, ...input, speechVoiceMs: 160 });
  assert.equal(result.silent, true); assert.equal(result.hallucinated, true); speech.close();
});

test('cloud cancellation aborts active fetch, drops queued work, and never spawns a worker', async () => {
  const started = Promise.withResolvers(); let aborted = false, calls = 0;
  const speech = startGroqEngine({ apiKey: 'test', intervalMs: 0, fetchImpl: async (_, { signal }) => {
    calls++; started.resolve();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true }));
  } });
  const first = new AbortController(), second = new AbortController();
  const running = speech.run('audio', { ...input, audio: wave, signal: first.signal });
  await started.promise;
  const queued = speech.run('audio', { ...input, audio: wave, signal: second.signal });
  const failures = [assert.rejects(running, { name: 'AbortError' }), assert.rejects(queued, { name: 'AbortError' })];
  second.abort(); first.abort(); await Promise.all(failures);
  assert(aborted); assert.equal(calls, 1); speech.close();
});

test('Gemini requires explicit final flag; compiles once and injects the structured glossary', async () => {
  let calls = 0;
  const provider = new GeminiProvider({ apiKey: 'test', intervalMs: 0, fetchImpl: async (url, options) => {
    calls++; const body = JSON.parse(options.body);
    if (url.endsWith(':generateContent')) {
      assert.equal(body.generationConfig.responseMimeType, 'application/json');
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(asset) }] } }] });
    }
    const prompt = JSON.parse(body.contents[0].parts[0].text);
    assert.deepEqual(prompt.nmtGlossary, asset.nmtGlossary); assert.equal(prompt.domainContext, asset.domainSystemInstruction);
    return answer('gereja');
  } });
  await provider.translate({ ...input, isFinal: false }); await provider.translate({ ...input, isFinal: undefined }); assert.equal(calls, 0);
  const compiledContext = await provider.compileContext({ ...input, input: 'Jakarta church' }); assert.equal(calls, 1);
  assert.equal((await provider.translate({ ...input, compiledContext })).translated, 'gereja'); assert.equal(calls, 2); provider.close();
});

test('invalid compilation fails without retries or accepting truncated JSON', async () => {
  for (const value of [{ ...asset, nmtGlossary: [] }, { ...asset, sttKeywords: 42 }]) {
    let calls = 0;
    const provider = new GeminiProvider({ apiKey: 'test', intervalMs: 0, fetchImpl: async () => { calls++; return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(value) }] } }] }); } });
    await assert.rejects(provider.compileContext({ ...input, input: 'context' })); assert.equal(calls, 1); provider.close();
  }
});

test('split dots never appear as ellipses in progressive Gemini output', async () => {
  const parts = ['.', '.', '.', 'gereja', '.', '.', '.', ' di Jakarta', '…', '.'];
  const wire = parts.map(text => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`).join('') + `data: {"candidates":[{"finishReason":"STOP"}]}\n\n`;
  const provider = new GeminiProvider({ apiKey: 'test', intervalMs: 0, fetchImpl: async () => new Response(wire) });
  let visible = '';
  const result = await provider.translate({ ...input, onToken: (token, metadata) => { visible = metadata.replaceText ?? visible + token; assert(!/\.{2,}|…/.test(visible)); } });
  assert.equal(result.translated, 'gereja di Jakarta.'); assert.equal(visible, result.translated); provider.close();
});

test('bounded gate serializes starts and removes cancelled queued jobs', async () => {
  const gate = new CloudGate({ intervalMs: 20, limit: 1 }), hold = Promise.withResolvers();
  const starts = [];
  const first = gate.run(() => { starts.push(performance.now()); return hold.promise; });
  const cancel = new AbortController();
  const second = gate.run(() => assert.fail('cancelled queue ran'), cancel.signal);
  await assert.rejects(gate.run(() => {}), /queue full/);
  const cancelled = assert.rejects(second); cancel.abort(); await cancelled;
  const third = gate.run(() => { starts.push(performance.now()); }); hold.resolve();
  await Promise.all([first, third]); assert(starts[1] - starts[0] >= 18); gate.close();
});

test('room context compile is authenticated, cached, direction-scoped, and blocks streaming during save', async t => {
  const hold = Promise.withResolvers(); let calls = 0, translated;
  const engine = { getStatus: () => ({ state: 'ready' }), compileContext: async data => { calls++; await hold.promise; return { ...asset, sttKeywords: data.input }; },
    run: async (_, data) => { translated = data; return { original: data.text, translated: 'gereja' }; } };
  const { server } = createLiveServer({ port: 0, engine }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const create = await fetch(`${base}/api/rooms`, { method: 'POST', body: JSON.stringify({ sourceLang: 'ko', targetLang: 'id' }) });
  const room = await create.json(), headers = { Authorization: `Bearer ${room.token}`, 'Content-Type': 'application/json' };
  const post = (path, data) => fetch(`${base}/api/rooms/${room.id}${path}`, { method: 'POST', headers, body: JSON.stringify(data) });
  assert.equal((await fetch(`${base}/api/rooms/${room.id}/context-compile`, { method: 'POST', body: '{}' })).status, 403);
  const saving = post('/context-compile', { input: 'Jakarta' });
  for (let i = 0; i < 100 && !calls; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal((await post('', { action: 'live' })).status, 409); hold.resolve(); assert.equal((await saving).status, 200);
  assert.equal((await post('/context-compile', { input: 'Jakarta' })).status, 200); assert.equal(calls, 1);
  assert.equal((await post('/translate', { text: '교회' })).status, 200); assert.equal(translated.compiledContext.sttKeywords, 'Jakarta'); assert.equal(translated.isFinal, true);
  await post('', { action: 'live' }); assert.equal((await post('/context-compile', { input: 'new' })).status, 409);
  const audioResponse = await fetch(`${base}/api/rooms/${room.id}/audio`, { method: 'POST', headers: { ...headers, 'X-Groq-API-Key': 'http-host-key' }, body: wave });
  assert.equal(audioResponse.status, 200); assert.equal(translated.groqApiKey, 'http-host-key');
  assert(!(await audioResponse.text()).includes('http-host-key'));
  assert(!(await (await fetch(`${base}/api/rooms/${room.id}`)).text()).includes('http-host-key'));
  await post('', { action: 'languages', sourceLang: 'id', targetLang: 'ko' });
  await post('/translate', { text: 'gereja' }); assert.equal(translated.compiledContext, null);
  await post('', { action: 'live' });
  assert.equal((await post('', { action: 'caption', original: '원문', translated: '', fallback: 'stt' })).status, 200);
  const snapshot = await (await fetch(`${base}/api/rooms/${room.id}`)).json(); assert.equal(snapshot.caption.fallback, 'stt'); assert.equal(snapshot.caption.translated, '');
});
