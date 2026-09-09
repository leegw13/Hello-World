import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { AudioSession, PcmRing } from './audio-session.mjs';
import { receiveFrames } from './websocket.mjs';
import { createTranslationEngine } from './translation-engine.mjs';
import { createLiveServer } from './server.mjs';

const pcm = (samples, voice = true) => { const bytes = Buffer.alloc(samples * 2); if (voice) for (let i = 0; i < samples; i++) bytes.writeInt16LE(4000, i * 2); return bytes; };
const until = async predicate => { const end = performance.now() + 4000; while (!predicate()) { if (performance.now() > end) throw new Error('Condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };

test('fixed pre-roll ring wraps exactly; long silence never consumes utterance budget', () => {
  const ring = new PcmRing(6); ring.push(Buffer.from('abcd')); ring.push(Buffer.from('efgh'));
  assert.equal(ring.tail().toString(), 'cdefgh'); assert.equal(ring.tail(3).toString(), 'fgh');
  const onset = [], partial = [], finals = [];
  const audio = new AudioSession({ onOnset: c => onset.push(c.utteranceId), onPartial: c => partial.push(c), onFinal: c => finals.push(c) });
  for (let i = 0; i < 60; i++) audio.push(pcm(16000, false));
  assert.equal(audio.pre.size, 80000); assert.equal(finals.length, 0);
  audio.push(pcm(16000)); assert.equal(onset.length, 1); assert.equal(finals.length, 0);
  assert.equal(partial[0].utteranceId, onset[0]);
  audio.push(pcm(16000)); assert.equal(finals.length, 0);
  audio.push(pcm(32000)); assert.equal(finals.length, 1);
  assert.equal(finals[0].pcm.length, 136000); // 4s speech + 250ms pre-roll, not 60s silence.
  audio.push(pcm(1600)); audio.flush(); audio.flush();
  assert.equal(finals.length, 2); assert.notEqual(finals[0].utteranceId, finals[1].utteranceId);
  assert.equal(finals[1].samples, 1600);
});

function masked(opcode, payload, indicator) {
  const ext = indicator === 127 ? 8 : indicator === 126 ? 2 : 0;
  const head = Buffer.alloc(6 + ext); head[0] = 128 | opcode; head[1] = 128 | (indicator ?? payload.length);
  if (ext === 8) head.writeBigUInt64BE(BigInt(payload.length), 2);
  if (ext === 2) head.writeUInt16BE(payload.length, 2);
  const key = Buffer.from([1, 2, 3, 4]); key.copy(head, 2 + ext);
  const data = Buffer.from(payload); for (let i = 0; i < data.length; i++) data[i] ^= key[i % 4];
  return Buffer.concat([head, data]);
}
class Socket extends EventEmitter {
  writes = []; writableLength = 0;
  write(bytes) { this.writes.push(bytes); return true; }
  end() { this.writableEnded = true; }
  destroy() { this.destroyed = true; }
}
test('WS parser handles split/coalesced 126/127 frames and rejects oversized headers immediately', () => {
  const socket = new Socket(), frames = []; receiveFrames(socket, (op, data) => frames.push([op, data]));
  const frame = masked(2, Buffer.alloc(65536, 7), 127);
  socket.emit('data', frame.subarray(0, 7)); socket.emit('data', frame.subarray(7));
  socket.emit('data', Buffer.concat([masked(1, Buffer.alloc(200), 126), masked(9, Buffer.from('ping'))]));
  assert.deepEqual(frames.map(([op, data]) => [op, data.length]), [[2, 65536], [1, 200], [9, 4]]);
  const bad = new Socket(); receiveFrames(bad, () => assert.fail('Oversized frame accepted'));
  const header = Buffer.alloc(10); header[0] = 130; header[1] = 255; header.writeBigUInt64BE(65537n, 2);
  bad.emit('data', header); assert.equal(bad.writableEnded, true); assert.equal(bad.writes[0].readUInt16BE(2), 1009);
  const unmasked = new Socket(); receiveFrames(unmasked, () => assert.fail()); unmasked.emit('data', Buffer.from([130, 1]));
  assert.equal(unmasked.writableEnded, true);
});

test('partial priority survives translation engine boundary and never calls Gemini', async () => {
  const calls = [];
  const engine = createTranslationEngine({ speech: { run: async type => { calls.push(type); return { original: 'hi', whisperQueueWaitMs: 12 }; }, close() {} },
    provider: { translate: async () => { calls.push('Gemini'); return { translated: '안녕' }; } } });
  await engine.run('partial', {}); assert.deepEqual(calls, ['partial']);
  const result = await engine.run('audio', { onRecognized: () => calls.push('recognized') });
  assert.deepEqual(calls, ['partial', 'audio', 'recognized', 'Gemini']); assert.equal(result.whisperQueueWaitMs, 12);
  assert(result.elapsedMs >= 0);
});

// Minimal DOM with real tree operations, sufficient to test text, promotion and late event guards.
class Element {
  constructor(tag) { this.tag = tag; this.dataset = {}; this.children = []; this.textContent = ''; this.className = ''; }
  append(...elements) { for (const element of elements) { element.parent = this; this.children.push(element); } }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
  replaceChildren(...elements) { this.children = []; this.append(...elements); }
  get lastElementChild() { return this.children.at(-1); }
  querySelector(selector) {
    const [first, ...rest] = selector.split(' ');
    const matches = element => first.startsWith('.') ? element.className.split(' ').includes(first.slice(1)) : element.tag === first;
    for (const child of this.children) {
      if (matches(child)) { const result = rest.length ? child.querySelector(rest.join(' ')) : child; if (result) return result; }
      const result = child.querySelector(selector); if (result) return result;
    }
    return null;
  }
}
test('ellipsis-only onset is invisible; split token dots and aborted tiles never survive in DOM', async () => {
  const scope = vm.createContext({ Intl, document: { createElement: tag => new Element(tag) } });
  vm.runInContext(await readFile(new URL('./captions.js', import.meta.url), 'utf8'), scope);
  const api = scope.LiveCaptions, list = new Element('ul'), event = { utteranceId: 'dots', sourceLang: 'ko', targetLang: 'id' };
  api.renderDraft(list, { ...event, original: '...' }); assert.equal(list.children.length, 0);
  for (const token of ['.', '.', '.', '…']) { api.appendToken(list, { ...event, token }); assert.equal(list.children.length, 0); }
  api.appendToken(list, { ...event, token: 'Halo' }); assert.equal(list.children.length, 1);
  for (const token of ['.', '.', '.']) { api.appendToken(list, { ...event, token }); assert.equal(list.children[0].querySelector('.target-text p').textContent, 'Halo'); }
  api.patchDraft(list, { ...event, original: '...안녕…', translated: '...Halo….' });
  assert.equal(list.children[0].querySelector('.source-text p').textContent, '안녕');
  assert.equal(list.children[0].querySelector('.target-text p').textContent, 'Halo.');
  api.renderDraft(list, { ...event, status: 'aborted' }); assert.equal(list.children.length, 0);
  api.appendToken(list, { ...event, token: '취소됨' }); assert.equal(list.children.length, 0);
});
test('progressive tokens render before completion; patch atomically corrects both fields; snapshot preserves other streams', async () => {
  const scope = vm.createContext({ Intl, document: { createElement: tag => new Element(tag) } });
  vm.runInContext(await readFile(new URL('./captions.js', import.meta.url), 'utf8'), scope);
  const api = scope.LiveCaptions, list = new Element('ul');
  api.configure(list, { mergeWindowMs: 0, minCardIntervalMs: 0 });
  const a = { utteranceId: 'a', sourceLang: 'id', targetLang: 'ko', original: 'partial' };
  api.renderDraft(list, a); api.appendToken(list, { ...a, token: '안녕' });
  assert.equal(list.children[0].querySelector('.target-text p').textContent, '안녕');
  api.appendToken(list, { ...a, token: '하세요' });
  api.renderDraft(list, { ...a, original: 'better partial' });
  assert.equal(list.children[0].querySelector('.target-text p').textContent, '안녕하세요');
  api.patchDraft(list, { ...a, original: 'final original', translated: '최종 번역' });
  api.appendToken(list, { ...a, token: 'STALE' }); api.renderDraft(list, a);
  assert.equal(list.children[0].querySelector('.source-text p').textContent, 'final original');
  assert.equal(list.children[0].querySelector('.target-text p').textContent, '최종 번역');
  api.renderDraft(list, { ...a, utteranceId: 'b' });
  api.render(list, []); assert.equal(list.children.length, 2);
  api.render(list, [{ ...a, id: 1, time: 0, translated: 'committed' }]); assert.equal(list.children.length, 2);
  assert.equal(list.children[0].dataset.id, 1); assert.equal(list.children[1].dataset.utteranceId, 'b');
  api.patchDraft(list, { ...a, utteranceId: 'missing', original: 'restored', translated: 'patch without draft' });
  assert.equal(list.children[2].querySelector('.source-text p').textContent, 'restored');
});

test('noise onset creates no tile; cancellation removes drafts silently and rejects late events', async () => {
  const scope = vm.createContext({ Intl, document: { createElement: tag => new Element(tag) } });
  vm.runInContext(await readFile(new URL('./captions.js', import.meta.url), 'utf8'), scope);
  const api = scope.LiveCaptions, list = new Element('ul');
  const event = { utteranceId: 'noise', sourceLang: 'ko', targetLang: 'id' };
  api.renderDraft(list, { ...event, original: '  ' });
  api.appendToken(list, { ...event, token: '\n' });
  assert.equal(list.children.length, 0);
  api.cancelDraft(list, event); assert.equal(list.children.length, 0);
  api.renderDraft(list, { ...event, original: 'late recognition' });
  api.appendToken(list, { ...event, token: 'late' });
  api.patchDraft(list, { ...event, original: 'late', translated: 'late' });
  assert.equal(list.children.length, 0);
  for (const status of ['aborted', 'cancelled', 'canceled']) {
    const active = { ...event, utteranceId: status };
    api.appendToken(list, { ...active, token: 'Halo' }); assert.equal(list.children.length, 1);
    api.renderDraft(list, { ...active, status }); assert.equal(list.children.length, 0);
    api.patchDraft(list, { ...active, original: 'late', translated: 'late' }); assert.equal(list.children.length, 0);
    assert.equal(api.isAborted({ status }), true);
  }
  api.render(list, [{ ...event, utteranceId: 'committed', id: 1, time: 0, original: 'hi', translated: 'Halo' }]);
  api.cancelDraft(list, { utteranceId: 'committed' }); assert.equal(list.children.length, 1, 'committed history must survive cancellation');
});

test('onset within 1.5s merges despite late STT; patch/cancel/commit remain utterance-scoped', async () => {
  let now = 0;
  const scope = vm.createContext({ Intl, document: { createElement: tag => new Element(tag) } });
  vm.runInContext(await readFile(new URL('./captions.js', import.meta.url), 'utf8'), scope);
  const api = scope.LiveCaptions, list = new Element('ul'); api.configure(list, { now: () => now });
  const a = { utteranceId: 'a', sourceLang: 'ko', targetLang: 'id', revision: 1 };
  api.renderDraft(list, { ...a, original: '첫 문장' }); now = 100;
  api.patchDraft(list, { ...a, original: '첫 문장.', translated: 'Pertama.' });
  now = 1600; const b = { ...a, utteranceId: 'b' };
  api.renderDraft(list, { ...b, original: '' }); assert.equal(list.children.length, 1);
  now = 5000; api.appendToken(list, { ...b, token: 'Kedua.' });
  assert.equal(list.children.length, 1, 'group uses onset time, not slow STT completion time');
  assert.equal(list.children[0].querySelector('.target-text p').textContent, 'Pertama. Kedua'); // Trailing dot held until completion.
  api.appendToken(list, { ...b, token: '', replaceText: 'Kedua benar.' });
  assert.equal(list.children[0].querySelector('.target-text p').textContent, 'Pertama. Kedua benar');
  api.render(list, [{ ...a, id: 1, time: 100, original: '첫 문장.', translated: 'Pertama.' }]);
  api.cancelDraft(list, b);
  assert.equal(list.children.length, 1); assert.equal(list.children[0].querySelector('.target-text p').textContent, 'Pertama.');
  api.appendToken(list, { ...b, token: 'LATE' }); assert.equal(list.children.length, 1);
  now = 8000;
  const c = { ...a, utteranceId: 'c' };
  api.renderDraft(list, { ...c, original: '다음 문장' }); assert.equal(list.children.length, 2);
  api.patchDraft(list, { ...c, original: '다음.', translated: 'Berikut.' });
  now = 9000; api.renderDraft(list, { ...a, utteranceId: 'd', original: '이어 말함' });
  assert.equal(list.children.length, 2);
  api.clearTransient(list); assert.equal(list.children.length, 1);
});

test('burst cards are paced without dropping text; distinct languages never merge', async () => {
  let now = 0;
  const scope = vm.createContext({ Intl, document: { createElement: tag => new Element(tag) } });
  vm.runInContext(await readFile(new URL('./captions.js', import.meta.url), 'utf8'), scope);
  const api = scope.LiveCaptions, list = new Element('ul'); api.configure(list, { now: () => now, mergeWindowMs: 0 });
  for (let i = 0; i < 10; i++) {
    now = i * 250;
    api.patchDraft(list, { utteranceId: String(i), sourceLang: 'ko', targetLang: 'id', original: `원문${i}`, translated: `text${i}` });
  }
  assert.equal(list.children.length, 1);
  for (let i = 0; i < 10; i++) assert(list.children[0].querySelector('.target-text p').textContent.includes(`text${i}`));
  now = 3000; api.renderDraft(list, { utteranceId: 'later', sourceLang: 'ko', targetLang: 'id', original: 'later' });
  assert.equal(list.children.length, 2);
  api.renderDraft(list, { utteranceId: 'english', sourceLang: 'ko', targetLang: 'en', original: 'English' });
  assert.equal(list.children.length, 3);
});

test('auto-scroll coalesces token bursts, limits frame movement, and stops for manual reading', async () => {
  const frames = new Map(); let next = 0;
  const scope = vm.createContext({ Intl, requestAnimationFrame: callback => { frames.set(++next, callback); return next; }, cancelAnimationFrame: id => frames.delete(id) });
  vm.runInContext(await readFile(new URL('./captions.js', import.meta.url), 'utf8'), scope);
  const api = scope.LiveCaptions, list = { scrollHeight: 2000, clientHeight: 500, scrollTop: 0 };
  for (let i = 0; i < 20; i++) api.followScroll(list);
  assert.equal(frames.size, 1);
  const [id, frame] = frames.entries().next().value; frames.delete(id); frame(16);
  assert(list.scrollTop > 0 && list.scrollTop <= 48); assert.equal(frames.size, 1);
  api.stopFollowing(list); assert.equal(frames.size, 0); assert.equal(api.isFollowing(list), false);
});

test('WS serializes finals, drains pending on flush, and HTTP shares scoped SSE events', async () => {
  const calls = [], events = [], messages = [];
  const engine = { getStatus: () => ({ state: 'ready' }), run(type, data) {
    if (type === 'partial') return new Promise((resolve, reject) => data.signal.addEventListener('abort', () => reject(data.signal.reason), { once: true }));
    return new Promise(resolve => calls.push({ data, resolve }));
  } };
  const { server } = createLiveServer({ engine }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, controller = new AbortController();
  let socket;
  const post = (path, data, token) => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  try {
    const room = await (await post('/api/rooms', {})).json(), path = `/api/rooms/${room.id}`;
    const state = await (await post(path, { action: 'live' }, room.token)).json();
    const stream = await fetch(base + path + '/events', { signal: controller.signal });
    const reader = stream.body.getReader();
    const pumping = (async () => { let buffer = ''; try { while (true) { const { value, done } = await reader.read(); if (done) break; buffer += new TextDecoder().decode(value); let index; while ((index = buffer.indexOf('\n\n')) >= 0) { const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2); if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6))); } } } catch {} })();
    socket = new WebSocket(base.replace('http:', 'ws:') + '/live-audio');
    socket.onmessage = e => messages.push(JSON.parse(e.data));
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.send(JSON.stringify({ type: 'start', roomId: room.id, token: room.token, revision: state.revision, sampleRate: 16000, groqApiKey: 'ws-host-key' }));
    await until(() => messages.some(e => e.type === 'ready'));
    const audio = data => socket.send(Buffer.concat([Buffer.alloc(8), data]));
    for (let i = 0; i < 10; i++) audio(pcm(16000, false));
    audio(pcm(16000)); await until(() => events.some(e => e.type === 'caption:draft'));
    const first = events.find(e => e.type === 'caption:draft').utteranceId;
    assert.equal(calls.length, 0, 'Onset must precede completed STT');
    audio(pcm(16000)); audio(pcm(16000)); audio(pcm(16000)); await until(() => calls.length === 1);
    // Simulate 40 seconds of continued capture while the first API call is held open.
    for (let i = 0; i < 40; i++) audio(pcm(16000));
    audio(pcm(1600)); socket.send(JSON.stringify({ type: 'flush' }));
    await until(() => messages.some(e => e.type === 'warning')); assert.equal(calls.length, 1);
    assert.equal(socket.readyState, WebSocket.OPEN);
    assert(!messages.some(e => e.type === 'error'));
    assert(!messages.some(e => e.type === 'flushed'));
    calls[0].data.onToken('first-token'); calls[0].resolve({ original: 'first', translated: 'first-final' });
    await until(() => calls.length === 2);
    assert.equal(calls[1].data.audio.length, 512044, 'only the bounded newest 16 seconds are dispatched');
    const second = calls[1].data.utteranceId; assert.notEqual(first, second);
    assert.equal(calls[0].data.sourceLang, 'ko'); assert.equal(calls[0].data.targetLang, 'id');
    assert.equal(calls[1].data.targetLang, 'id');
    assert.equal(calls[0].data.groqApiKey, 'ws-host-key');
    assert.equal(calls[1].data.groqApiKey, 'ws-host-key');
    calls[1].data.onToken('second-token'); calls[1].resolve({ original: 'second', translated: 'second-final' });
    await until(() => messages.some(e => e.result?.utteranceId === second));
    await until(() => messages.some(e => e.type === 'flushed'));
    await until(() => events.filter(e => e.type === 'caption:patch').length === 2);
    assert.deepEqual(events.filter(e => e.type === 'caption:patch').map(e => e.utteranceId), [first, second]);
    assert.deepEqual(events.filter(e => e.type === 'caption:stream').map(e => e.utteranceId), [first, second]);
    await post(path, { action: 'caption', utteranceId: first, original: 'first', translated: 'first-final' }, room.token);
    await until(() => events.some(e => e.type === 'caption:final' && e.utteranceId === first));
    const http = post(path + '/translate', { text: 'HTTP' }, room.token);
    await until(() => calls.length === 3); calls[2].data.onToken('http-token'); calls[2].resolve({ original: 'HTTP', translated: 'http-final' });
    const result = await (await http).json();
    await until(() => events.some(e => e.type === 'caption:patch' && e.utteranceId === result.utteranceId));
    assert.deepEqual(Object.keys(result.telemetry).sort(), Object.keys(messages.find(e => e.result)?.result.telemetry).sort());
    controller.abort(); await pumping;
    assert(!JSON.stringify([events, messages]).includes('ws-host-key'));
  } finally {
    socket?.close(); controller.abort(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
