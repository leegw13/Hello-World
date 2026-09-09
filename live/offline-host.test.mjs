import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
const scripts = await Promise.all(['inference-queue.js', 'offline-host.js'].map(name => readFile(new URL(name, import.meta.url), 'utf8')));
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async (pending, result) => { for (let i = 0; i < 10 && !pending.length; i++) await new Promise(resolve => setTimeout(resolve, 1)); const resolve = pending.shift(); assert.ok(resolve, 'inference request was not started'); resolve(result); };
async function fixture() {
  const elements = new Map();
  const element = () => ({ dataset: {}, value: '', checked: false, disabled: false, addEventListener(name, action) { this[name] = action; }, replaceChildren() {}, append() {} });
  const $ = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const storage = new Map();
  const scope = vm.createContext({ AbortController, localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }, crypto: { randomUUID }, document: { getElementById: $, createElement: element }, LiveAudio: { Microphone: class { constructor(options) { Object.assign(this, options); } stop() {} } } });
  scripts.forEach(script => vm.runInContext(script, scope));
  const sent = [], pending = []; const room = { id: 'room', token: 'token', status: 'live', sourceLang: 'ko', targetLang: 'id', revision: 0 };
  const host = new scope.LiveOfflineHost({ api: () => new Promise(resolve => pending.push(resolve)), getRoom: () => room, send: async (...args) => { sent.push(args); return true; }, message() {} });
  host.ready = true; host.speechReady = true; host.update(); host.recording = true;
  // Keep this fixture deterministic across queue scheduling changes.
  host.queue.add = job => { pending.push(result => { if (job.type === 'audio' && !host.recording) return; return host.result(result, job); }); return true; };
  return { host, $, pending, sent, room };
}
test('auto-send defaults ON, switching OFF retains results for review', async () => {
  const { host, $, pending, sent } = await fixture();
  host.enqueue({ type: 'audio', audio: new ArrayBuffer(0) });
  await settle(pending, { original: '첫 문장', translated: 'First', elapsedMs: 10 });
  assert.equal($('autoSend').checked, true); assert.equal(sent.length, 1); assert.equal(host.drafts.length, 0);
  $('autoSend').checked = false; $('autoSend').onchange();
  host.enqueue({ type: 'audio', audio: new ArrayBuffer(0) });
  await settle(pending, { original: '둘째 문장', translated: 'Second', elapsedMs: 10 });
  assert.equal(sent.length, 1); assert.equal(host.drafts.length, 1); assert.equal($('translated').value, 'Second');
});
test('admin saves/removes Groq key and microphone readiness respects browser key', async () => {
  const { host, $, pending } = await fixture(); host.recording = false;
  const status = { state: 'ready', speechReady: false, speechNeedsKey: true, message: 'Gemini ready' };
  $('groqApiKey').value = 'browser-groq'; $('saveGroqApiKey').click();
  await settle(pending, status); await tick();
  assert.equal(host.speechReady, true); assert.equal($('micStart').disabled, false);
  assert.equal(host.microphone.socketConfig().groqApiKey, 'browser-groq');
  $('groqApiKey').value = ''; $('saveGroqApiKey').click();
  await settle(pending, status); await tick();
  assert.equal(host.speechReady, false); assert.equal($('micStart').disabled, true);
  assert.equal(host.microphone.socketConfig().groqApiKey, '');
});
test('host does not stop recording for processing lag callbacks', async () => {
  const { host } = await fixture();
  host.microphone.onError('Final queue full'); assert.equal(host.recording, true);
  host.queue.onError(new Error('Groq 요청 실패 (503)')); assert.equal(host.recording, true);
  host.queue.onError({ name: 'TimeoutError' }); assert.equal(host.recording, true);
});
test('context save blocks live changes, waits before returning, and caches by input and direction', async () => {
  const { host, $, pending, room } = await fixture();
  $('contextKeywords').value = 'Jakarta';
  await assert.rejects(host.prepareContext(true), /일시정지/); assert.equal(pending.length, 0);
  room.status = 'paused';
  const saving = host.prepareContext(true);
  assert.equal(host.compiling, true); assert.equal($('saveContext').disabled, true);
  await settle(pending, { compiled: true }); await saving;
  assert.equal(host.compiling, false); assert.match($('settingsStatus').textContent, /저장 완료/);
  await host.prepareContext(); assert.equal(pending.length, 0);
  room.sourceLang = 'id'; room.targetLang = 'ko';
  const changed = host.prepareContext(); assert.equal(pending.length, 1);
  await settle(pending, { compiled: true }); await changed;
});

test('STT-only fallback auto-sends original without target-language leakage', async () => {
  const { host, pending, sent } = await fixture();
  host.enqueue({ type: 'audio', audio: new ArrayBuffer(0) });
  await settle(pending, { original: '한국어 원문', translated: '', fallback: 'stt', elapsedMs: 10 });
  assert.equal(sent.length, 1); assert.equal(sent[0][1].translated, ''); assert.equal(sent[0][1].fallback, 'stt');
});
test('turning off auto-send during inference keeps result for review', async () => {
  const { host, $, pending, sent } = await fixture();
  $('autoSend').checked = true; $('autoSend').onchange();
  host.enqueue({ type: 'audio', audio: new ArrayBuffer(0) });
  $('autoSend').checked = false; $('autoSend').onchange();
  await settle(pending, { original: '문장', translated: 'Sentence', elapsedMs: 10 });
  assert.equal(sent.length, 0); assert.equal(host.drafts.length, 1);
});
test('late translation does not overwrite operator edits', async () => {
  const { host, $, pending, sent } = await fixture();
  $('original').value = '처음 원문';
  host.enqueue({ type: 'translate', text: '처음 원문', editorVersion: host.editorVersion });
  $('original').value = '수정한 원문'; $('original').input();
  $('translated').value = 'Edited translation'; $('translated').input();
  await settle(pending, { original: '처음 원문', translated: 'Old translation', elapsedMs: 10 });
  assert.equal($('original').value, '수정한 원문'); assert.equal($('translated').value, 'Edited translation');
  assert.equal(host.drafts.length, 1); assert.equal(sent.length, 0);
});
test('stopping capture drops late inference without publishing or editing', async () => {
  const { host, $, pending, sent } = await fixture();
  $('autoSend').checked = true;
  host.enqueue({ type: 'audio', audio: new ArrayBuffer(0) }); host.stop();
  await settle(pending, { original: '이전 발화', translated: 'Old', elapsedMs: 10 });
  assert.equal(sent.length, 0); assert.equal(host.drafts.length, 0); assert.equal($('translated').value, '');
  assert.equal(host.recording, false); assert.equal($('autoSend').checked, true);
});

test('changing direction clears pending review and rejects late old-language output', async () => {
  const { host, pending, sent, room } = await fixture();
  room.sourceLang = 'ko'; room.targetLang = 'id'; host.update(); host.recording = true;
  host.enqueue({ type: 'audio', audio: new ArrayBuffer(0) });
  room.sourceLang = 'id'; room.targetLang = 'ko'; host.update();
  await settle(pending, { original: 'old', translated: 'old translation', elapsedMs: 10 });
  assert.equal(host.drafts.length, 0); assert.equal(sent.length, 0); assert.equal(host.recording, false);
});
