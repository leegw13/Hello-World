import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveServer } from './server.mjs';

test('directions propagate to inference and history preserves each caption language', async () => {
  const calls = [];
  const engine = { getStatus: () => ({ state: 'ready' }), run: async (type, data) => { calls.push({ type, ...data }); return { original: data.text || 'audio', translated: 'result' }; } };
  const { server } = createLiveServer({ engine });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data, token) => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  try {
    assert.equal((await post('/api/rooms', { sourceLang: 'ko', targetLang: 'ko' })).status, 400);
    const room = await (await post('/api/rooms', { sourceLang: 'id', targetLang: 'ko' })).json(); const path = `/api/rooms/${room.id}`;
    await post(path, { action: 'live' }, room.token);
    await post(path + '/translate', { text: 'Selamat pagi' }, room.token);
    assert.equal(calls[0].sourceLang, 'id'); assert.equal(calls[0].targetLang, 'ko');
    let state = await (await post(path, { action: 'caption', original: 'Selamat pagi', translated: '좋은 아침입니다' }, room.token)).json();
    const revision = state.revision;
    state = await (await post(path, { action: 'languages', sourceLang: 'ko', targetLang: 'en' }, room.token)).json();
    assert.equal(state.status, 'paused'); assert.equal(state.history[0].sourceLang, 'id'); assert.equal(state.history[0].targetLang, 'ko');
    assert.equal((await post(path + '/translate', { text: 'old', expectedRevision: revision }, room.token)).status, 409);
    assert.equal((await post(path, { action: 'caption', original: 'old', translated: 'old', expectedRevision: revision }, room.token)).status, 409);
    await post(path, { action: 'live' }, room.token);
    state = await (await post(path, { action: 'caption', original: '안녕하세요', translated: 'Hello' }, room.token)).json();
    assert.equal(state.history.length, 2); assert.equal(state.history[1].targetLang, 'en'); assert.equal(state.history[0].targetLang, 'ko');
    assert.equal((await (await fetch(base + path)).json()).history.length, 2);
    await post(path, { action: 'languages', sourceLang: 'ast', targetLang: 'ko' }, room.token);
    await post(path, { action: 'live' }, room.token);
    const wave = Buffer.alloc(44); wave.write('RIFF'); wave.write('WAVE', 8);
    assert.equal((await fetch(base + path + '/audio', { method: 'POST', headers: { Authorization: `Bearer ${room.token}` }, body: wave })).status, 400);
    assert.equal((await post(path + '/translate', { text: 'Bonos dies' }, room.token)).status, 200);
    assert.equal(calls.at(-1).sourceLang, 'ast');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('server retains 500 captions and reconnect receives the retained range', async () => {
  const { server } = createLiveServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`; const controller = new AbortController();
  const post = (path, data, token) => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  try {
    const room = await (await post('/api/rooms', {})).json(); const path = `/api/rooms/${room.id}`;
    await (await post(path, { action: 'live' }, room.token)).json();
    for (let i = 1; i <= 503; i++) await (await post(path, { action: 'caption', original: `원문 ${i}`, translated: `Text ${i}` }, room.token)).json();
    const state = await (await fetch(base + path)).json();
    assert.equal(state.history.length, 500); assert.equal(state.history[0].id, 4); assert.equal(state.history.at(-1).id, 503);
    const events = await fetch(base + path + '/events', { signal: controller.signal }); const reader = events.body.getReader();
    let buffer = ''; while (!buffer.includes('\n\n')) buffer += new TextDecoder().decode((await reader.read()).value);
    const restored = JSON.parse(buffer.split('\n\n')[0].slice(6));
    assert.equal(restored.history.length, 500); assert.equal(restored.historyStartId, 4);
  } finally { controller.abort(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('offline routes require host authority and invalidate results after pause', async () => {
  let release, started;
  const processing = new Promise(resolve => { started = resolve; });
  const engine = { getStatus: () => ({ state: 'ready', device: 'cpu' }), run: async (type, data) => {
    if (data.text === 'wait') { started(); return new Promise(resolve => { release = resolve; }); }
    return { original: type === 'audio' ? '음성 원문' : data.text, translated: 'Halo', provider: 'test-local' };
  } };
  const { server } = createLiveServer({ engine });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data, token) => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  try {
    const room = await (await post('/api/rooms', {})).json(); const path = `/api/rooms/${room.id}`;
    assert.equal((await fetch(base + '/api/offline')).status, 200);
    assert.equal((await post(path + '/translate', { text: '안녕하세요' }, 'wrong')).status, 403);
    assert.equal((await post(path + '/translate', { text: '가'.repeat(501) }, room.token)).status, 400);
    assert.equal((await post(path + '/translate', null, room.token)).status, 400);
    const result = await (await post(path + '/translate', { text: '안녕하세요' }, room.token)).json();
    assert.equal(result.translated, 'Halo');
    assert.equal((await (await fetch(base + path)).json()).caption, null, 'translation must not publish without host action');
    await post(path, { action: 'live' }, room.token);
    const wave = Buffer.alloc(44); wave.write('RIFF'); wave.write('WAVE', 8);
    const audio = await fetch(base + path + '/audio', { method: 'POST', headers: { Authorization: `Bearer ${room.token}` }, body: wave });
    assert.equal(audio.status, 200); assert.equal((await audio.json()).original, '음성 원문');
    const late = post(path + '/translate', { text: 'wait' }, room.token);
    await processing;
    await post(path, { action: 'paused' }, room.token);
    release({ original: 'wait', translated: 'old' }); assert.equal((await late).status, 409);
    const paused = await fetch(base + path + '/audio', { method: 'POST', headers: { Authorization: `Bearer ${room.token}` }, body: wave });
    assert.equal(paused.status, 409);
    for (const asset of ['microphone.js', 'offline-host.js', 'inference-queue.js', 'pcm-worklet.js']) assert.equal((await fetch(`${base}/live/${asset}`)).status, 200);
    for (const hidden of ['/models/m2m100/pytorch_model.bin', '/live/offline_worker.py', '/live/offline-engine.mjs']) assert.equal((await fetch(base + hidden)).status, 404);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('room lifecycle, authorization, two receivers, reconnect and QR', async () => {
  const { server } = createLiveServer({ publicUrl: 'http://192.168.1.2:8080' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const controllers = [];
  const request = (path, options) => fetch(base + path, options);
  const post = (path, data, token) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  async function receiver(path) {
    const controller = new AbortController(); controllers.push(controller);
    const response = await request(`${path}/events`, { signal: controller.signal });
    const reader = response.body.getReader(); let buffer = '';
    return async predicate => {
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          if (frame.startsWith('data: ')) { const state = JSON.parse(frame.slice(6)); if (predicate(state)) return state; }
        } else { const result = await reader.read(); if (result.done) throw new Error('stream ended'); buffer += new TextDecoder().decode(result.value); }
      }
    };
  }
  try {
    const created = await post('/api/rooms', {}); assert.equal(created.status, 201);
    const room = await created.json(); const path = `/api/rooms/${room.id}`;
    assert.equal(room.status, 'ready'); assert.equal(room.viewerUrl, `http://192.168.1.2:8080/live/?room=${room.id}`);
    assert.equal((await post(path, { action: 'live' }, 'wrong')).status, 403);
    assert.equal((await post(path, { action: 'caption', original: '', translated: 'test' }, room.token)).status, 409);
    const one = await receiver(path); const two = await receiver(path);
    await post(path, { action: 'live' }, room.token);
    const payload = { action: 'caption', original: '함께 읽어요', translated: 'Mari membaca bersama.' };
    assert.equal((await post(path, payload, room.token)).status, 200);
    for (const read of [one, two]) assert.equal((await read(s => s.caption?.translated === payload.translated)).caption.original, payload.original);
    const late = await receiver(path); assert.equal((await late(s => !!s.caption)).caption.translated, payload.translated);
    const qr = await request(`${path}/qr`); assert.equal(qr.status, 200); assert.match(await qr.text(), /<svg/);
    assert.equal((await post(path, { action: 'paused' }, room.token)).status, 200);
    assert.equal((await post(path, payload, room.token)).status, 409);
    assert.equal((await post(path, { action: 'live' }, room.token)).status, 200);
    assert.equal((await post(path, { ...payload, translated: ' ' }, room.token)).status, 400);
    assert.equal((await post(path, { action: 'ended' }, room.token)).status, 200);
    assert.equal((await one(s => s.status === 'ended')).status, 'ended');
    assert.equal((await post(path, { action: 'live' }, room.token)).status, 409);
    assert.equal((await request('/api/rooms/missing')).status, 404);
    assert.equal((await request('/live/server.mjs')).status, 404);
    assert.equal((await request('/live/index.html')).status, 200);
    assert.equal((await request('/data/indonesia.json')).status, 200);
    const forbidden = await request('/api/rooms', { method: 'POST', headers: { Origin: 'http://untrusted.example' }, body: '{}' }); assert.equal(forbidden.status, 403);
  } finally { for (const controller of controllers) controller.abort(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('host tracks participants and can delegate or revoke an admin role', async () => {
  const { server } = createLiveServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  const request = (path, options) => fetch(base + path, options);
  try {
    const room = await (await request('/api/rooms', { method: 'POST', body: '{}' })).json();
    const path = `/api/rooms/${room.id}`;
    const events = await request(`${path}/events?participant=listener-1`, { signal: controller.signal });
    assert.equal(events.status, 200);
    const reader = events.body.getReader(); let buffer = '', identity;
    while (!identity) {
      if (!buffer.includes('\n\n')) { buffer += new TextDecoder().decode((await reader.read()).value); continue; }
      const frame = buffer.slice(0, buffer.indexOf('\n\n')); buffer = buffer.slice(buffer.indexOf('\n\n') + 2);
      const state = frame.startsWith('data: ') && JSON.parse(frame.slice(6));
      if (state?.type === 'room:identity') identity = state.participant;
    }
    assert.equal(identity.id, 'listener-1');
    const headers = { Authorization: `Bearer ${room.token}`, 'Content-Type': 'application/json' };
    let response = await request(`${path}/participants`, { headers });
    assert.equal(response.status, 200);
    let data = await response.json();
    assert.deepEqual(data.participants.map(person => person.role).sort(), ['HOST', 'LISTENER']);
    response = await request(`${path}/participants/listener-1`, { method: 'POST', headers, body: JSON.stringify({ admin: true }) });
    data = await response.json();
    assert.equal(data.participants.find(person => person.id === 'listener-1').role, 'ADMIN');
    response = await request(`${path}/participants/listener-1`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Live-Participant-Id': identity.id, 'X-Live-Participant-Token': identity.accessToken }, body: JSON.stringify({ admin: false }) });
    data = await response.json();
    assert.equal(data.participants.find(person => person.id === 'listener-1').role, 'LISTENER');
    response = await request(`${path}/participants/listener-1`, { method: 'POST', headers, body: JSON.stringify({ admin: false }) });
    data = await response.json();
    assert.equal(data.participants.find(person => person.id === 'listener-1').role, 'LISTENER');
    assert.equal((await request(`${path}/participants`, { headers: { Authorization: 'Bearer wrong' } })).status, 403);
  } finally { controller.abort(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
