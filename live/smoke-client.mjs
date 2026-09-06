// Optional end-to-end check against your running LOCAL server with a PCM16 mono 16kHz WAV.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const base = 'http://127.0.0.1:8080';
if (!process.argv[2]) throw new Error('Usage: node live/smoke-client.mjs path/to/test.wav');
const wav = await readFile(process.argv[2]);
const controllers = [];
const post = (path, data, token) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data), signal: AbortSignal.timeout(120000) });
const room = await (await post('/api/rooms', {})).json();
assert.ok(room.token);
const path = `/api/rooms/${room.id}`;
async function receiver() {
  const controller = new AbortController(); controllers.push(controller);
  const response = await fetch(base + path + '/events', { signal: controller.signal });
  const reader = response.body.getReader(); let buffer = '';
  return async () => {
    while (true) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        if (frame.startsWith('data: ')) { const state = JSON.parse(frame.slice(6)); if (state.caption) return state.caption; }
      } else {
        const { value, done } = await reader.read(); if (done) throw new Error('Receiver disconnected');
        buffer += new TextDecoder().decode(value);
      }
    }
  };
}
const deadline = setTimeout(() => controllers.forEach(controller => controller.abort()), 120000);
try {
  await post(path, { action: 'live' }, room.token);
  const one = await receiver(), two = await receiver();
  const response = await fetch(base + path + '/audio', { method: 'POST', headers: { Authorization: `Bearer ${room.token}`, 'Content-Type': 'audio/wav' }, body: wav, signal: AbortSignal.timeout(120000) });
  const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result)); assert.ok(result.translated);
  assert.equal((await post(path, { action: 'caption', original: result.original, translated: result.translated }, room.token)).status, 200);
  for (const receive of [one, two]) assert.equal((await receive()).translated, result.translated);
  console.log(JSON.stringify({ ...result, receiversVerified: 2 }, null, 2));
} finally {
  await post(path, { action: 'ended' }, room.token);
  controllers.forEach(controller => controller.abort()); clearTimeout(deadline);
}
