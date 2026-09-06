import test from 'node:test';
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
