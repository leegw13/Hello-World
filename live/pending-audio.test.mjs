import test from 'node:test';
import assert from 'node:assert/strict';
import { PendingAudio } from './pending-audio.mjs';
import { AudioSession } from './audio-session.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
const chunk = (id, value, bytes = 32000) => ({ utteranceId: id, pcm: Buffer.alloc(bytes, value), silenceMs: 360 });

test('slow inference coalesces 40 followups into one bounded next request without concurrency', async () => {
  const calls = [], cancels = [], warnings = []; let running = 0, peak = 0;
  const queue = new PendingAudio({ run: data => new Promise(resolve => { running++; peak = Math.max(peak, running); calls.push({ data, resolve: () => { running--; resolve(); } }); }),
    cancel: data => cancels.push(data.utteranceId), warn: text => warnings.push(text) });
  queue.enqueue(chunk('active', 1));
  for (let i = 0; i < 40; i++) queue.enqueue(chunk(`pending-${i}`, i));
  assert.equal(calls.length, 1); assert.equal(queue.pending.ring.size, 512000);
  assert.equal(cancels.length, 39); assert(warnings.length > 0);
  calls[0].resolve(); await tick();
  assert.equal(calls.length, 2); assert.equal(peak, 1); assert.equal(queue.pending, null);
  assert.equal(calls[1].data.utteranceId, 'pending-0');
  assert.equal(calls[1].data.pcm.length, 512000); assert.equal(calls[1].data.pcm[0], 24);
  assert.equal(calls[1].data.pcm.at(-1), 39);
  calls[1].resolve(); await queue.idle(); assert.equal(queue.active, null);
});

test('pending audio preserves order without loss below capacity and is invalidated after pause', async () => {
  let valid = true; const calls = [], cancelled = [];
  const queue = new PendingAudio({ valid: () => valid, cancel: c => cancelled.push(c.utteranceId), run: data => new Promise(resolve => calls.push({ data, resolve })) });
  queue.enqueue(chunk('a', 1)); queue.enqueue(chunk('b', 2)); queue.enqueue(chunk('c', 3));
  calls[0].resolve(); await tick();
  assert.deepEqual(calls[1].data.pcm, Buffer.concat([chunk('b', 2).pcm, chunk('c', 3).pcm]));
  queue.enqueue(chunk('d', 4)); valid = false;
  calls[1].resolve(); await queue.idle();
  assert.equal(calls.length, 2); assert.deepEqual(cancelled, ['c', 'd']);
});

test('VAD waits through 300ms pause, ends at 360ms, and continuous speech is not cut at 2 seconds', () => {
  const finals = []; const audio = new AudioSession({ onOnset() {}, onPartial() {}, onFinal: c => finals.push(c) });
  const voice = Buffer.alloc(64000); for (let i = 0; i < voice.length; i += 2) voice.writeInt16LE(4000, i);
  audio.push(voice); assert.equal(finals.length, 0);
  audio.push(Buffer.alloc(9600)); assert.equal(finals.length, 0);
  audio.push(Buffer.alloc(1920)); assert.equal(finals.length, 1);
  audio.push(voice); audio.push(voice); assert.equal(finals.length, 2);
});

test('strict RMS guard discards a short noise burst before it reaches STT', () => {
  const finals = [], discarded = [];
  const audio = new AudioSession({ onOnset() {}, onPartial() {}, onFinal: value => finals.push(value), onDiscard: value => discarded.push(value) });
  const noise = Buffer.alloc(640); for (let i = 0; i < noise.length; i += 2) noise.writeInt16LE(1000, i);
  audio.push(noise); audio.push(Buffer.alloc(12000));
  assert.equal(finals.length, 0); assert.equal(discarded.length, 1); assert.equal(discarded[0].voiceFrames, 1);
});
