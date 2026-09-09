import test from 'node:test';
test('server warnings and legacy queue-full notifications do not stop microphone', async () => {
  const notices = [], errors = []; let socket, stopped = 0;
  class FakeWebSocket {
    static OPEN = 1;
    constructor() { socket = this; this.readyState = 1; queueMicrotask(() => this.onopen()); }
    send(data) { if (JSON.parse(data).type === 'start') queueMicrotask(() => this.onmessage({ data: '{"type":"ready"}' })); }
    close() {}
  }
  const local = vm.createContext({ Float32Array, WebSocket: FakeWebSocket, location: { protocol: 'http:', host: 'localhost' }, setTimeout, clearTimeout, setInterval, clearInterval });
  vm.runInContext(await readFile(new URL('./microphone.js', import.meta.url), 'utf8'), local);
  const mic = new local.LiveAudio.Microphone({ socketConfig: () => ({}), onState: text => notices.push(text), onError: text => errors.push(text) });
  mic.stop = () => stopped++;
  try {
    await mic.openSocket(mic.generation, 48000);
    for (const message of [{ type: 'warning', error: '처리 지연' }, { type: 'error', error: 'Final queue full' }]) socket.onmessage({ data: JSON.stringify(message) });
    assert.equal(stopped, 0); assert.equal(errors.length, 0); assert.equal(notices.length, 2); assert.equal(socket.readyState, 1);
  } finally { clearInterval(mic.pingTimer); }
});
test('AnalyserNode drives RMS animation and disconnects/reset on stop', async () => {
  const frames = new Map(), levels = []; let index = 0, disconnected = false, connected;
  const local = vm.createContext({ Float32Array, requestAnimationFrame: callback => { frames.set(++index, callback); return index; }, cancelAnimationFrame: id => frames.delete(id) });
  vm.runInContext(await readFile(new URL('./microphone.js', import.meta.url), 'utf8'), local);
  const mic = new local.LiveAudio.Microphone({ onLevel: value => levels.push(value), onState() {} });
  const analyser = { fftSize: 0, getFloatTimeDomainData(samples) { samples.fill(0.1); }, disconnect() { disconnected = true; } };
  mic.source = { connect(node) { connected = node; } };
  mic.startLevelMeter({ createAnalyser: () => analyser }, mic.generation);
  assert.equal(connected, analyser); assert.equal(analyser.fftSize, 2048);
  const [id, step] = frames.entries().next().value; frames.delete(id); step();
  assert(Math.abs(levels[0] - 0.1) < 0.00001); assert.equal(frames.size, 1);
  await mic.stop(); assert(disconnected); assert.equal(frames.size, 0); assert.equal(levels.at(-1), 0);
});
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const scope = vm.createContext({ AbortController, Float32Array, ArrayBuffer, DataView });
vm.runInContext(await readFile(new URL('./microphone.js', import.meta.url), 'utf8'), scope);
vm.runInContext(await readFile(new URL('./inference-queue.js', import.meta.url), 'utf8'), scope);
const { wavBytes, Segmenter } = scope.LiveAudio;
const Queue = scope.LiveInferenceQueue;
const tick = () => new Promise(resolve => setImmediate(resolve));

test('audio worklet mixes stereo into PCM packets', async () => {
  let Processor; const packets = [];
  const worklet = vm.createContext({ Float32Array, AudioWorkletProcessor: class { constructor() { this.port = { postMessage: packet => packets.push(packet) }; } }, registerProcessor: (name, value) => { Processor = value; } });
  vm.runInContext(await readFile(new URL('./pcm-worklet.js', import.meta.url), 'utf8'), worklet);
  const processor = new Processor();
  for (let i = 0; i < 16; i++) processor.process([[new Float32Array(128).fill(0.2), new Float32Array(128).fill(0.4)]]);
  assert.equal(packets.length, 1); assert.equal(packets[0].length, 2048);
  assert.ok(Math.abs(packets[0][0] - 0.3) < 0.0001);
});

test('microphone PCM becomes bounded 16kHz mono WAV', () => {
  const wav = new DataView(wavBytes(new Float32Array(48000).fill(0.5), 48000));
  assert.equal(wav.getUint32(24, true), 16000);
  assert.equal(wav.getUint32(40, true), 32000);
  assert.equal(wav.getUint16(22, true), 1);
  assert.equal(wav.getInt16(44, true), 16384);
});
test('silence is skipped, speech ends at a pause, long speech is bounded', () => {
  const results = [];
  const segmenter = new Segmenter(16000, bytes => results.push(bytes));
  const silence = new Float32Array(1600), voice = new Float32Array(1600).fill(0.1);
  for (let i = 0; i < 200; i++) segmenter.push(silence);
  assert.equal(results.length, 0);
  assert.ok(segmenter.preCount <= 4800);
  for (let i = 0; i < 10; i++) segmenter.push(voice);
  for (let i = 0; i < 9; i++) segmenter.push(silence);
  assert.equal(results.length, 1);
  for (let i = 0; i < 130; i++) segmenter.push(voice);
  assert.equal(results.length, 2);
  assert.ok(results[1].byteLength <= 16 * 32000 + 44);
  segmenter.reset(); assert.equal(segmenter.count, 0);
});
test('inference order is serial and overflow is explicit', async () => {
  const completed = [], releases = [];
  const queue = new Queue({ limit: 2, run: job => new Promise(resolve => releases.push(() => resolve(job.text))), onResult: text => completed.push(text), onError: error => { throw error; } });
  assert.equal(queue.add({ text: 'one' }), true);
  assert.equal(queue.add({ text: 'two' }), true);
  assert.equal(queue.add({ text: 'three' }), false);
  assert.equal(releases.length, 1);
  releases[0](); await tick();
  assert.equal(releases.length, 2); releases[1](); await tick();
  assert.deepEqual(completed, ['one', 'two']);
});
test('pause cancels queued jobs and ignores a late result', async () => {
  const completed = []; let release;
  const queue = new Queue({ run: () => new Promise(resolve => { release = resolve; }), onResult: result => completed.push(result), onError: error => { throw error; } });
  queue.add({ text: 'one' }); queue.add({ text: 'two' }); queue.cancel();
  release('late'); await tick();
  assert.deepEqual(completed, []); assert.equal(queue.size, 0);
});

test('a late microphone permission grant cannot restart capture after stop', async () => {
  let grant; let stopped = 0;
  const local = vm.createContext({
    Float32Array, ArrayBuffer, DataView,
    window: { isSecureContext: true },
    navigator: { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve; }) } },
  });
  vm.runInContext(await readFile(new URL('./microphone.js', import.meta.url), 'utf8'), local);
  const mic = new local.LiveAudio.Microphone({ onSegment() {}, onState() {}, onError() {} });
  const starting = mic.start(); mic.stop();
  grant({ getTracks: () => [{ stop: () => stopped++ }] }); await starting;
  assert.equal(stopped, 1); assert.equal(mic.stream, null);
});

test('worklet flush emits its short tail before acknowledging and stops capture', async () => {
  let Processor; const messages = [];
  const scope = vm.createContext({ Float32Array, AudioWorkletProcessor: class { constructor() { this.port = { postMessage: message => messages.push(message) }; } }, registerProcessor: (_, value) => { Processor = value; } });
  vm.runInContext(await readFile(new URL('./pcm-worklet.js', import.meta.url), 'utf8'), scope);
  const processor = new Processor(); processor.process([[new Float32Array(128).fill(0.2)]]);
  processor.port.onmessage({ data: { type: 'flush' } });
  assert.equal(messages[0].length, 128); assert.equal(messages[1].type, 'flushed');
  processor.process([[new Float32Array(2048)]]); assert.equal(messages.length, 2);
});

test('microphone stop flushes worklet, sends final control and waits before closing socket', async () => {
  const commands = [];
  const local = vm.createContext({ Float32Array, ArrayBuffer, DataView, Int16Array, performance,
    setTimeout, clearTimeout, setInterval, clearInterval, WebSocket: { OPEN: 1 } });
  vm.runInContext(await readFile(new URL('./microphone.js', import.meta.url), 'utf8'), local);
  const mic = new local.LiveAudio.Microphone({ onState() {}, onError: error => assert.fail(error) });
  mic.node = { disconnect() {}, port: { postMessage(data) { commands.push(data.type); mic.flushWorklet(); } } };
  mic.socket = { readyState: 1, bufferedAmount: 0, send(data) { commands.push(JSON.parse(data).type); }, close() { commands.push('close'); } };
  mic.context = { close: async () => {} };
  const stopping = mic.stop(); await tick();
  assert.deepEqual(commands, ['flush', 'flush']); assert(mic.socket);
  mic.flushSocket(); await stopping;
  assert.deepEqual(commands, ['flush', 'flush', 'close']); assert.equal(mic.socket, null);
});

test('upload congestion warns once without stopping capture and resumes when drained', async () => {
  const errors = [];
  const local = vm.createContext({ Float32Array, ArrayBuffer, DataView, Int16Array, performance, WebSocket: { OPEN: 1 } });
  vm.runInContext(await readFile(new URL('./microphone.js', import.meta.url), 'utf8'), local);
  const notices = [];
  const mic = new local.LiveAudio.Microphone({ onState: text => notices.push(text), onError: error => errors.push(error) });
  let stopped = 0, sent = 0; mic.stop = () => stopped++;
  mic.socket = { readyState: 1, bufferedAmount: 65537, send() { sent++; } };
  mic.sendPcm(new Float32Array(2048), 48000); mic.sendPcm(new Float32Array(2048), 48000);
  assert.equal(stopped, 0); assert.equal(sent, 0); assert.equal(errors.length, 0); assert.equal(notices.length, 1);
  mic.socket.bufferedAmount = 0; mic.sendPcm(new Float32Array(2048), 48000);
  assert.equal(sent, 1); assert.equal(stopped, 0); assert.equal(mic.backpressure, false);
});

test('PCM meter updates on animation frames in WebSocket mode and resets immediately on stop', async () => {
  const frames = new Map(), levels = []; let next = 0, uploads = 0;
  const local = vm.createContext({ Float32Array, requestAnimationFrame: callback => { frames.set(++next, callback); return next; }, cancelAnimationFrame: id => frames.delete(id) });
  vm.runInContext(await readFile(new URL('./microphone.js', import.meta.url), 'utf8'), local);
  const mic = new local.LiveAudio.Microphone({ onLevel: level => levels.push(level), onState() {} });
  mic.socket = { close() {} }; mic.sendPcm = () => uploads++;
  mic.captureFrame(new Float32Array(2048).fill(0.1), 48000);
  mic.captureFrame(new Float32Array(2048).fill(0.2), 48000);
  assert.equal(uploads, 2); assert.equal(levels.length, 0); assert.equal(frames.size, 1);
  const [id, callback] = frames.entries().next().value; frames.delete(id); callback();
  assert(Math.abs(levels[0] - 0.2) < 0.00001);
  mic.captureFrame(new Float32Array(2048).fill(0.1), 48000); mic.stop();
  assert.equal(frames.size, 0); assert.equal(levels.at(-1), 0);
});
