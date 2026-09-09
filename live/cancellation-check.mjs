// Retired diagnostic: production now uses Groq, not GPU IPC. Never send its fixture to the cloud.
throw new Error('Retired GPU diagnostic. Run node --test live/cloud.test.mjs for cloud cancellation tests.');
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { startOfflineEngine } from './offline-engine.mjs';

const events = [], waiters = new Set();
const engine = startOfflineEngine({ onEvent(event) {
  if (event.event && !event.id) console.log('WORKER', JSON.stringify(event));
  const entry = { ...event, observedAt: performance.now() }; events.push(entry);
  for (const waiter of [...waiters]) if (waiter.predicate(entry)) { waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(entry); }
} });
function waitFor(predicate, after = 0) {
  const found = events.find(e => e.observedAt >= after && predicate(e));
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const waiter = { predicate: e => e.observedAt >= after && predicate(e), resolve,
      timer: setTimeout(() => { waiters.delete(waiter); reject(new Error('Timed out waiting for worker event')); }, 90000) };
    waiters.add(waiter);
  });
}
try {
  await waitFor(e => e.event === 'status' && e.state === 'ready');
  await waitFor(e => e.event === 'partial-ready');
  const original = await readFile(new URL('../recordings/offline-test.wav', import.meta.url));
  // Build a valid 15-second utterance from the existing fixture, regardless of RIFF metadata layout.
  let offset = 12, pcm;
  while (offset + 8 <= original.length) {
    const length = original.readUInt32LE(offset + 4);
    if (original.toString('ascii', offset, offset + 4) === 'data') { pcm = original.subarray(offset + 8, offset + 8 + length); break; }
    offset += 8 + length + (length % 2);
  }
  assert(pcm?.length);
  const wave = Buffer.alloc(44 + 480000);
  wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(16000, 24); wave.writeUInt32LE(32000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(480000, 40);
  for (let i = 44; i < wave.length; i += pcm.length) pcm.copy(wave, i, 0, Math.min(pcm.length, wave.length - i));
  const data = { audio: wave.toString('base64'), sourceLang: 'ko', targetLang: 'id', keywords: ['안녕하세요', '감사합니다'] };
  const baseline = await engine.run('partial', data);
  console.log('BASELINE', JSON.stringify({ whisperInferenceMs: baseline.whisperInferenceMs, original: baseline.original }));
  const report = [];
  for (const mode of ['final', 'partial', 'abort']) {
    await waitFor(e => e.event === 'partial-ready');
    const since = performance.now(), controller = new AbortController();
    const pending = engine.run('partial', { ...data, signal: controller.signal }).then(result => ({ result }), error => ({ error: error.name }));
    const started = await waitFor(e => e.event === 'inference-started' && e.kind === 'partial', since);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert(!events.some(e => e.id === started.id && e.result), 'Partial completed before cancellation; cannot verify active preemption');
    const requestedAt = performance.now();
    let replacement;
    if (mode === 'abort') controller.abort();
    else replacement = engine.run(mode === 'final' ? 'audio' : 'partial', { ...data, audio: original.toString('base64') });
    const cancelled = await waitFor(e => e.event === 'cancelled' && e.id === started.id, requestedAt);
    assert.equal(cancelled.processExited, true); assert.equal(cancelled.pid, started.pid);
    assert.throws(() => process.kill(started.pid, 0), { code: 'ESRCH' }, 'Cancelled CUDA PID must no longer exist');
    assert.equal((await pending).error, 'AbortError');
    const result = replacement ? await replacement : null;
    report.push({ mode, partialPid: started.pid, processExited: cancelled.processExited,
      supervisorTerminateJoinMs: cancelled.cancelReleaseMs,
      ipcCancelToConfirmedExitMs: Math.round(cancelled.observedAt - requestedAt),
      replacementWhisperMs: result?.whisperInferenceMs, replacementQueueWaitMs: result?.whisperQueueWaitMs });
    console.log('CANCELLATION', JSON.stringify(report.at(-1)));
  }
  console.log('REPORT', JSON.stringify({ baselineWhisperMs: baseline.whisperInferenceMs, samples: report }));
} finally {
  for (const waiter of waiters) clearTimeout(waiter.timer);
  engine.close();
}
