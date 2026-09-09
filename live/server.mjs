import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createTranslationEngine } from './translation-engine.mjs';
import { loadEnvFile } from 'node:process';
import { AudioSession } from './audio-session.mjs';
import { PendingAudio } from './pending-audio.mjs';
import { receiveFrames, sendJson as wsSend, writeFrame } from './websocket.mjs';
import { LANGUAGES, validPair, speechSupported, HISTORY_LIMIT } from './languages.mjs';

export function createLiveServer({ port = 8080, publicUrl, engine } = {}) {
  const rooms = new Map();
  const addresses = Object.values(networkInterfaces()).flat().filter(a => a.family === 'IPv4' && !a.internal).map(a => `http://${a.address}:${port}`);
  const base = publicUrl || addresses[0] || `http://localhost:${port}`;
  const snapshot = (r, withHistory = true) => ({ id: r.id, status: r.status, caption: r.caption, viewers: r.clients.size, sourceLang: r.sourceLang, targetLang: r.targetLang, revision: r.revision, historyStartId: r.history[0]?.id || 0, ...(withHistory ? { history: r.history } : {}) });
  const send = (client, data) => {
    if (client.destroyed || client.writableEnded) return;
    if (client.writableLength > 4 * 1024 * 1024) { client.destroy(); return; }
    client.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const broadcast = r => { for (const client of r.clients) send(client, snapshot(r, false)); };
  const wav = pcm => { const output = Buffer.alloc(44 + pcm.length); output.write('RIFF'); output.writeUInt32LE(36 + pcm.length, 4); output.write('WAVE', 8); output.write('fmt ', 12); output.writeUInt32LE(16, 16); output.writeUInt16LE(1, 20); output.writeUInt16LE(1, 22); output.writeUInt32LE(16000, 24); output.writeUInt32LE(32000, 28); output.writeUInt16LE(2, 32); output.writeUInt16LE(16, 34); output.write('data', 36); output.writeUInt32LE(pcm.length, 40); pcm.copy(output, 44); return output; };
  const sockets = new Set();
  let shuttingDown = false;
  const telemetryFor = (result, started, vad = 0) => ({
    serverProcessingMs: Math.round(performance.now() - started), vadWaitMs: Math.max(0, Math.min(16000, Number(vad) || 0)),
    whisperQueueWaitMs: result.whisperQueueWaitMs ?? 0,
    whisperInferenceMs: result.whisperInferenceMs ?? result.speechMs ?? 0,
    fastTranslationMs: result.fastTranslationMs ?? 0,
    geminiTtftMs: result.geminiTtftMs ?? 0, geminiTotalMs: result.geminiTotalMs ?? 0,
  });
  const streamEvent = (room, scope, type, fields = {}) => {
    if (room.revision !== scope.revision) return;
    for (const client of room.clients) send(client, { ...scope, type, ...fields });
  };
  const participantsSnapshot = room => [...room.participants.values()].map(({ id, name, role, connections }) => ({ id, name, role, connections }));
  const broadcastParticipants = room => { for (const client of room.clients) send(client, { type: 'room:participants_updated', participants: participantsSnapshot(room) }); };
  const isRoomAdmin = (room, req) => {
    if (req.headers.authorization === `Bearer ${room.token}`) return true;
    const participant = room.participants.get(req.headers['x-live-participant-id']);
    return participant?.role === 'ADMIN' && participant.accessToken === req.headers['x-live-participant-token'];
  };
  const acceptTranscript = (room, original) => {
    const normalized = String(original || '').replace(/[.…\s]+/g, '').toLocaleLowerCase('ko');
    if (!normalized) return false;
    const now = Date.now(), previous = room.lastTranscript;
    room.lastTranscript = { normalized, at: now };
    // Repeated short pause-fillers are a common cloud-STT hallucination. A single spoken
    // phrase remains valid; only an immediate duplicate is discarded.
    return !(previous && previous.normalized === normalized && now - previous.at < 8000 &&
      (normalized.length <= 20 || /^(감사합니다|다운|앱은)/u.test(normalized)));
  };
  const processLiveChunk = async (session, chunk, isFinal) => {
    const { room } = session;
    if (shuttingDown || !room || room.status !== 'live' || room.revision !== session.revision) return;
    const scope = { utteranceId: chunk.utteranceId, roomId: room.id, revision: session.revision,
      sourceLang: session.sourceLang, targetLang: session.targetLang };
    session.partialController?.abort();
    const controller = new AbortController();
    room.pending.add(controller);
    if (!isFinal) session.partialController = controller;
    const started = performance.now();
    try {
      const result = await engine.run(isFinal ? 'audio' : 'partial', {
        audio: wav(chunk.pcm), ...scope, isFinal, compiledContext: session.compiledContext, signal: controller.signal,
        apiKey: session.apiKey, groqApiKey: session.groqApiKey, topic: session.context.topic, keywords: session.context.keywords,
        context: room.history.filter(c => c.sourceLang === scope.sourceLang && c.targetLang === scope.targetLang).slice(-2).map(c => c.original),
        vadWaitMs: chunk.silenceMs, speechVoiceMs: Number(chunk.voiceFrames || 0) * 20,
        acceptRecognition: original => isFinal ? acceptTranscript(room, original) : true,
        onRecognized: original => { if (!controller.signal.aborted) streamEvent(room, scope, 'caption:draft', { original }); },
        onDraft: draft => { if (!controller.signal.aborted) streamEvent(room, scope, 'caption:draft', { original: draft.original, translated: draft.translated, provider: draft.provider }); },
        onToken: (token, metrics = {}) => { if (!controller.signal.aborted) streamEvent(room, scope, 'caption:stream', { token, ...metrics }); },
      });
      if (controller.signal.aborted || room.revision !== scope.revision) return;
      if (result.silent) { if (isFinal) streamEvent(room, scope, 'caption:cancel'); return; }
      if (!isFinal) streamEvent(room, scope, 'caption:draft', { original: result.original });
      else {
        const telemetry = telemetryFor(result, started, chunk.silenceMs);
        console.log('[LATENCY]', JSON.stringify({ transport: 'ws', utteranceId: scope.utteranceId, ...telemetry }));
        streamEvent(room, scope, 'caption:patch', { original: result.original, translated: result.translated, fallback: result.fallback, status: 'final', telemetry });
        wsSend(session.socket, { type: 'result', result: { ...result, ...scope, telemetry } });
      }
    } catch (error) {
      if (isFinal || error.name !== 'AbortError') streamEvent(room, scope, 'caption:cancel');
      if (!controller.signal.aborted && error.name !== 'AbortError') {
        const soft = [429, 503].includes(error.status) || error.name === 'TimeoutError' || /queue|시간 초과|연결 실패|처리.*지연|요청이 밀리고/i.test(error.message);
        wsSend(session.socket, { type: soft ? 'warning' : 'error', error: error.message, ...scope });
      }
    } finally {
      room.pending.delete(controller);
      if (session.partialController === controller) session.partialController = null;
    }
  };
  const server = http.createServer(async (req, res) => {
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/live') { res.writeHead(302, { Location: `/live/${url.search}` }); return res.end(); }
      if (req.method === 'GET' && url.pathname === '/api/config') return json(200, { base, addresses, languages: LANGUAGES, historyLimit: HISTORY_LIMIT });
      if (req.method === 'GET' && url.pathname === '/api/time') return json(200, { serverNow: Date.now() });
      if (req.method === 'GET' && url.pathname === '/api/offline') return json(200, engine?.getStatus() || { state: 'error', message: '오프라인 엔진이 실행되지 않았습니다.' });
      const participantPath = url.pathname.match(/^\/api\/rooms\/([a-f0-9]+)\/participants(?:\/([a-zA-Z0-9-]{1,80}))?$/);
      if (req.method === 'GET' && participantPath) {
        const room = rooms.get(participantPath[1]);
        if (!room) return json(404, { error: '방을 찾을 수 없습니다.' });
        if (!isRoomAdmin(room, req)) return json(403, { error: '관리자 권한이 없습니다.' });
        return json(200, { participants: participantsSnapshot(room) });
      }
      if (req.method === 'POST') {
        // Browser writes must originate from this server; no cross-origin room control.
        if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) return json(403, { error: '허용되지 않은 요청입니다.' });
        const match = url.pathname.match(/^\/api\/rooms\/([a-f0-9]+)(\/audio|\/partial|\/translate|\/context-compile|\/participants(?:\/[a-zA-Z0-9-]{1,80})?)?$/);
        const room = match && rooms.get(match[1]);
        const participantAction = Boolean(match?.[2]?.startsWith('/participants/'));
        if (url.pathname !== '/api/rooms') {
          if (!room) return json(404, { error: '방을 찾을 수 없습니다.' });
          if (participantAction ? !isRoomAdmin(room, req) : req.headers.authorization !== `Bearer ${room.token}`) return json(403, { error: participantAction ? '관리자 권한이 없습니다.' : '진행자 권한이 없습니다.' });
          if (room.status === 'ended') return json(409, { error: '이미 종료한 방입니다. 새 방을 만드세요.' });
        }
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > (match?.[2] === '/audio' || match?.[2] === '/partial' ? 512044 : 16384)) return json(413, { error: '입력이 너무 깁니다.' }); chunks.push(chunk); }
        const body = Buffer.concat(chunks);
        if (match?.[2] === '/audio' || match?.[2] === '/partial') {
          if (room.status !== 'live') return json(409, { error: '송출을 시작한 뒤 마이크를 켜세요.' });
          if (body.length < 44 || body.toString('ascii', 0, 4) !== 'RIFF' || body.toString('ascii', 8, 12) !== 'WAVE') return json(400, { error: 'WAV 음성 형식이 필요합니다.' });
        }
        let data;
        try { data = match?.[2] === '/audio' || match?.[2] === '/partial' ? {} : JSON.parse(body.toString('utf8') || '{}'); } catch { return json(400, { error: '잘못된 요청입니다.' }); }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return json(400, { error: '잘못된 요청입니다.' });
        if (match?.[2]?.startsWith('/participants/')) {
          const participantId = match[2].slice('/participants/'.length), participant = room.participants.get(participantId);
          if (!participant || participant.role === 'HOST' || typeof data.admin !== 'boolean') return json(400, { error: '참여자 또는 권한 값을 확인하세요.' });
          participant.role = data.admin ? 'ADMIN' : 'LISTENER'; broadcastParticipants(room);
          return json(200, { participants: participantsSnapshot(room) });
        }
        const expectedRevision = req.headers['x-live-revision'] ?? data.expectedRevision;
        if (room && expectedRevision !== undefined && Number(expectedRevision) !== room.revision) return json(409, { error: '방향 또는 송출 상태가 바뀌었습니다. 현재 설정으로 다시 시도하세요.' });
        if (match?.[2] === '/context-compile') {
          if (room.status === 'live' || room.compiling) return json(409, { error: '송출을 일시정지한 뒤 문맥을 저장하세요.' });
          if (typeof data.input !== 'string' || data.input.length > 4000) return json(400, { error: '문맥은 4,000자 이내로 입력하세요.' });
          if (!data.input.trim()) {
            room.compiledContext = { sttKeywords: '', nmtGlossary: {}, domainSystemInstruction: '' }; room.contextInput = '';
            return json(200, { compiled: true, empty: true });
          }
          if (!engine?.compileContext) return json(503, { error: '문맥 컴파일 제공자가 없습니다.' });
          if (room.contextInput === data.input && room.compiledContext) return json(200, { compiled: true });
          const controller = new AbortController(), revision = room.revision;
          room.compiling = true; room.pending.add(controller);
          const disconnected = () => { if (!res.writableEnded) controller.abort(); };
          res.on('close', disconnected);
          try {
            const asset = await engine.compileContext({ input: data.input, sourceLang: room.sourceLang,
              targetLang: room.targetLang, apiKey: req.headers['x-gemini-api-key'], signal: controller.signal });
            if (controller.signal.aborted || revision !== room.revision) return json(409, { error: '방 설정이 변경되어 문맥 저장을 취소했습니다.' });
            room.compiledContext = asset; room.contextInput = data.input;
            return json(200, { compiled: true });
          } catch (error) { return json(controller.signal.aborted ? 409 : 503, { error: error.message }); }
          finally { room.compiling = false; room.pending.delete(controller); res.off('close', disconnected); }
        }
        if (match?.[2]) {
          if (room.compiling) return json(409, { error: '문맥 저장 완료 후 번역하세요.' });
          if (!engine || engine.getStatus().state !== 'ready') return json(503, { error: '번역 제공자가 준비되지 않았습니다. 엔진 상태를 확인하세요.' });
          if (match[2] === '/translate' && (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 500)) return json(400, { error: '번역할 원문을 1~500자로 입력하세요.' });
          if ((match[2] === '/audio' || match[2] === '/partial') && !speechSupported(room.sourceLang)) return json(400, { error: '이 시작 언어는 텍스트 입력으로 번역할 수 있습니다. 마이크 입력은 지원하지 않습니다.' });
          const revision = room.revision;
          const requestedId = req.headers['x-utterance-id'];
          if (requestedId && !/^[a-zA-Z0-9-]{1,80}$/.test(requestedId)) return json(400, { error: 'Invalid utterance ID' });
          const utteranceId = requestedId || randomBytes(16).toString('hex');
          if (room.completedUtterances.has(utteranceId)) return json(409, { error: 'Utterance already completed' });
          const priorJob = room.httpJobs.get(utteranceId);
          if (priorJob?.final) return json(409, { error: 'Final utterance already processing' });
          priorJob?.controller.abort();
          const scope = { utteranceId, roomId: room.id, revision, sourceLang: room.sourceLang, targetLang: room.targetLang };
          const started = performance.now();
          streamEvent(room, scope, 'caption:draft', { original: data.text || '' });
          const controller = new AbortController(); room.pending.add(controller);
          const job = { controller, final: match[2] !== '/partial' };
          room.httpJobs.set(utteranceId, job);
          const disconnected = () => { if (!res.writableEnded) controller.abort(); };
          res.on('close', disconnected);
          try {
            const direction = { sourceLang: room.sourceLang, targetLang: room.targetLang };
            const clientContext = (() => { try { const encoded = req.headers['x-live-context'] || ''; return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) || {}; } catch { return {}; } })();
            const audioRequest = match[2] === '/audio' || match[2] === '/partial';
            const result = await engine.run(match[2] === '/partial' ? 'partial' : match[2] === '/audio' ? 'audio' : 'translate', { ...(audioRequest ? { audio: body } : { text: data.text }), ...direction, isFinal: match[2] !== '/partial', compiledContext: room.compiledContext, signal: controller.signal, utteranceId, vadWaitMs: req.headers['x-vad-wait-ms'], apiKey: req.headers['x-gemini-api-key'], groqApiKey: req.headers['x-groq-api-key'], topic: clientContext.topic, keywords: Array.isArray(clientContext.keywords) ? clientContext.keywords : [], context: room.history.filter(c => c.sourceLang === room.sourceLang && c.targetLang === room.targetLang).slice(-2).map(c => c.original), acceptRecognition: original => match[2] === '/partial' ? true : acceptTranscript(room, original), onRecognized: original => { if (!controller.signal.aborted) streamEvent(room, scope, 'caption:draft', { original }); }, onDraft: draft => { if (!controller.signal.aborted) streamEvent(room, scope, 'caption:draft', { original: draft.original, translated: draft.translated, provider: draft.provider }); }, onToken: (token, metrics = {}) => { if (!controller.signal.aborted) streamEvent(room, scope, 'caption:stream', { token, ...metrics }); } });
            if (controller.signal.aborted || room.revision !== revision || room.status === 'ended') return json(409, { error: '송출 상태가 바뀌어 이전 처리 결과를 취소했습니다.' });
            if (result.silent) { if (match[2] !== '/partial') streamEvent(room, scope, 'caption:cancel'); return json(200, { ...result, ...scope }); }
            if (match[2] === '/partial') {
              streamEvent(room, scope, 'caption:draft', { original: result.original });
              return json(200, { ...result, ...scope, isFinal: false });
            }
            const telemetry = telemetryFor(result, started, result.vadWaitMs);
            console.log('[LATENCY]', JSON.stringify({ transport: 'http', utteranceId, ...telemetry }));
            streamEvent(room, scope, 'caption:patch', { original: result.original, translated: result.translated, fallback: result.fallback, status: 'final', telemetry });
            return json(200, { ...result, ...scope, telemetry, isFinal: true });
          } catch (error) { if (match[2] !== '/partial') streamEvent(room, scope, 'caption:cancel'); return json(controller.signal.aborted ? 409 : 503, { error: error.message }); }
          finally {
            room.pending.delete(controller); res.off('close', disconnected);
            if (room.httpJobs.get(utteranceId) === job) room.httpJobs.delete(utteranceId);
            if (job.final) { room.completedUtterances.add(utteranceId); if (room.completedUtterances.size > 500) room.completedUtterances.delete(room.completedUtterances.values().next().value); }
          }
        }
        if (url.pathname === '/api/rooms') {
          const sourceLang = data.sourceLang ?? 'ko', targetLang = data.targetLang ?? 'id';
          if (!validPair(sourceLang, targetLang)) return json(400, { error: '지원하는 서로 다른 시작·도착 언어를 선택하세요.' });
          if (rooms.size >= 100) return json(429, { error: '방이 너무 많습니다. 서버를 재시작하세요.' });
          const id = randomBytes(6).toString('hex');
          const token = randomBytes(24).toString('hex');
          const room = { id, token, status: 'ready', caption: null, clients: new Set(), participants: new Map([['host', { id: 'host', name: '진행자', role: 'HOST', connections: 1 }]]), revision: 0, sourceLang, targetLang, history: [], sequence: 0, pending: new Set(), httpJobs: new Map(), completedUtterances: new Set(), lastTranscript: null };
          rooms.set(id, room);
          return json(201, { ...snapshot(room), token, viewerUrl: `${base}/live/?room=${id}` });
        }
        if (data.action === 'caption') {
          if (room.status !== 'live') return json(409, { error: '송출을 시작한 뒤 전송하세요.' });
          if (typeof data.translated !== 'string' || (!data.translated.trim() && !(data.fallback === 'stt' && typeof data.original === 'string' && data.original.trim())) || data.translated.length > 2000 || typeof data.original !== 'string' || data.original.length > 2000) return json(400, { error: '번역문을 입력하세요. 각 문장은 2,000자까지 가능합니다.' });
          if (data.utteranceId && !/^[a-zA-Z0-9-]{1,80}$/.test(data.utteranceId)) return json(400, { error: 'Invalid utterance ID' });
          if (data.utteranceId && room.history.some(c => c.utteranceId === data.utteranceId)) return json(200, snapshot(room));
          room.caption = { utteranceId: data.utteranceId || randomBytes(16).toString('hex'), id: ++room.sequence, fallback: data.fallback === 'stt' ? 'stt' : undefined, original: data.original.trim(), translated: data.translated.trim(), time: Date.now(), sourceLang: room.sourceLang, targetLang: room.targetLang };
          room.history.push(room.caption);
          streamEvent(room, { utteranceId: room.caption.utteranceId, roomId: room.id, revision: room.revision }, 'caption:final', { caption: room.caption });
          if (room.history.length > HISTORY_LIMIT) room.history.shift();
        } else if (data.action === 'languages') {
          if (!validPair(data.sourceLang, data.targetLang)) return json(400, { error: '지원하는 서로 다른 시작·도착 언어를 선택하세요.' });
          for (const controller of room.pending) controller.abort();
          room.sourceLang = data.sourceLang; room.targetLang = data.targetLang; room.revision++;
          room.compiledContext = null; room.contextInput = null;
          if (room.status === 'live') room.status = 'paused';
        } else if (['live', 'paused', 'ended'].includes(data.action)) { if (data.action === 'live' && room.compiling) return json(409, { error: '문맥 저장 완료 후 송출하세요.' }); for (const controller of room.pending) controller.abort(); room.status = data.action; room.revision++; }
        else return json(400, { error: '지원하지 않는 동작입니다.' });
        broadcast(room);
        return json(200, snapshot(room));
      }
      const match = url.pathname.match(/^\/api\/rooms\/([a-f0-9]+)(\/events|\/qr)?$/);
      if (req.method === 'GET' && match) {
        const room = rooms.get(match[1]);
        if (!room) return json(404, { error: '방이 없거나 서버가 재시작되었습니다.' });
        if (match[2] === '/qr') {
          const svg = await QRCode.toString(`${base}/live/?room=${room.id}`, { type: 'svg', margin: 4 });
          res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); return res.end(svg);
        }
        if (match[2] === '/events') {
          const participantId = url.searchParams.get('participant') || randomBytes(8).toString('hex');
          if (!/^[a-zA-Z0-9-]{1,80}$/.test(participantId)) return json(400, { error: '잘못된 참여자 ID입니다.' });
          req.socket.setNoDelay(true);
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
          res.flushHeaders();
          const participant = room.participants.get(participantId) || { id: participantId, name: `청취자 ${participantId.slice(-4)}`, role: 'LISTENER', connections: 0, accessToken: randomBytes(24).toString('hex') };
          participant.connections++; room.participants.set(participantId, participant);
          room.clients.add(res); send(res, snapshot(room)); send(res, { type: 'room:identity', participant: { id: participant.id, role: participant.role, accessToken: participant.accessToken } }); broadcast(room); broadcastParticipants(room);
          const timer = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n'); }, 15000);
          req.on('close', () => { clearInterval(timer); room.clients.delete(res); const current = room.participants.get(participantId); if (current && --current.connections <= 0) room.participants.delete(participantId); broadcast(room); broadcastParticipants(room); });
          return;
        }
        return json(200, snapshot(room));
      }
      const files = { '/': '../index.html', '/index.html': '../index.html', '/css/style.css': '../css/style.css', '/live': 'index.html', '/live/': 'index.html', '/live/index.html': 'index.html', '/live/live.js': 'live.js', '/live/live.css': 'live.css', '/live/microphone.js': 'microphone.js', '/live/pcm-worklet.js': 'pcm-worklet.js' };
      files['/live/offline-host.js'] = 'offline-host.js'; files['/live/inference-queue.js'] = 'inference-queue.js';
      files['/live/offline.css'] = 'offline.css';
      files['/live/captions.js'] = 'captions.js'; files['/live/captions.css'] = 'captions.css';
      const staticPath = /^\/(?:css|js|data|icons|indonesia|vietnam)\/[a-zA-Z0-9_./-]+\.(?:css|js|json|png|html)$/.test(url.pathname) && !url.pathname.includes('..') ? `..${url.pathname}` : null;
      const extraPath = ['/app.html', '/manifest.webmanifest', '/sw.js'].includes(url.pathname) ? `..${url.pathname}` : null;
      if (req.method !== 'GET' || !(files[url.pathname] || staticPath || extraPath)) return json(404, { error: '페이지를 찾을 수 없습니다.' });
      const path = files[url.pathname] || staticPath || extraPath;
      const content = await readFile(new URL(path, import.meta.url));
      res.writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : path.endsWith('.png') ? 'image/png' : /\.(json|webmanifest)$/.test(path) ? 'application/json' : 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(content);
    } catch (error) { if (!res.headersSent) json(500, { error: '서버 오류가 발생했습니다.' }); else res.end(); }
  });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://localhost').pathname !== '/live-audio' ||
        (req.headers.origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(req.headers.origin)) ||
        req.headers['sec-websocket-version'] !== '13') return socket.destroy();
    const key = req.headers['sec-websocket-key'];
    if (!key || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return socket.destroy();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
    socket.setNoDelay(true); sockets.add(socket);
    const session = { socket, room: null, partialController: null, apiKey: '', context: {}, stopping: false };
    const pendingAudio = new PendingAudio({
      run: chunk => processLiveChunk(session, chunk, true),
      valid: () => !shuttingDown && session.room?.status === 'live' && session.room.revision === session.revision,
      cancel: chunk => streamEvent(session.room, { utteranceId: chunk.utteranceId, roomId: session.room.id, revision: session.revision }, 'caption:cancel'),
      warn: error => wsSend(socket, { type: 'warning', error }),
    });
    const audio = new AudioSession({
      onOnset: chunk => streamEvent(session.room, { utteranceId: chunk.utteranceId, roomId: session.room.id,
        revision: session.revision, sourceLang: session.room.sourceLang, targetLang: session.room.targetLang }, 'caption:draft', { original: '' }),
      onPartial: () => {}, // Cloud mode spends requests only on coalesced final audio.
      onFinal: chunk => pendingAudio.enqueue(chunk),
      onDiscard: chunk => streamEvent(session.room, { utteranceId: chunk.utteranceId, roomId: session.room.id, revision: session.revision,
        sourceLang: session.room.sourceLang, targetLang: session.room.targetLang }, 'caption:cancel'),
    });
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return socket.destroy();
      alive = false; writeFrame(socket, 9);
    }, 15000);
    const authTimer = setTimeout(() => { if (!session.room) socket.destroy(); }, 5000);
    const flush = async () => {
      if (session.stopping) return;
      session.stopping = true;
      audio.flush();
      session.partialController?.abort();
      await pendingAudio.idle();
      wsSend(socket, { type: 'flushed' });
    };
    receiveFrames(socket, (opcode, payload) => {
      if (opcode === 9) { writeFrame(socket, 10, payload); return; }
      if (opcode === 10) { alive = true; return; }
      if (opcode === 8) { void flush(); writeFrame(socket, 8, payload); socket.end(); return; }
      if (opcode === 1) {
        try {
          const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
          if (!session.room) {
            const room = rooms.get(message.roomId);
            if (message.type !== 'start' || !room || message.token !== room.token || room.status !== 'live' ||
                message.revision !== room.revision || message.sampleRate !== 16000 || !speechSupported(room.sourceLang)) return socket.end();
            if ((message.sourceLang !== undefined && message.sourceLang !== room.sourceLang) ||
                (message.targetLang !== undefined && message.targetLang !== room.targetLang)) return socket.end();
            Object.assign(session, { room, revision: room.revision, sourceLang: room.sourceLang, targetLang: room.targetLang, apiKey: message.apiKey, groqApiKey: typeof message.groqApiKey === 'string' ? message.groqApiKey.slice(0, 513) : '', compiledContext: room.compiledContext,
              context: { topic: String(message.context?.topic || '').slice(0, 200),
                keywords: Array.isArray(message.context?.keywords) ? message.context.keywords.slice(0, 15) : [] } });
            clearTimeout(authTimer); wsSend(socket, { type: 'ready' });
          } else if (message.type === 'flush') void flush();
          else if (message.type === 'ping') wsSend(socket, { type: 'pong', clientAt: message.clientAt });
        } catch { socket.destroy(); }
        return;
      }
      if (!session.room || session.stopping || session.room.revision !== session.revision || session.room.status !== 'live') {
        audio.discard(); pendingAudio.discard(); return;
      }
      if (payload.length < 10 || payload.length % 2) return socket.destroy();
      // First 8 bytes are a client-monotonic echo tag, never subtracted from server time.
      audio.push(payload.subarray(8));
    }, head);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { clearInterval(heartbeat); clearTimeout(authTimer); sockets.delete(socket); void flush(); });
  });
  server.on('close', () => { shuttingDown = true; for (const socket of sockets) socket.destroy(); for (const room of rooms.values()) { for (const controller of room.pending) controller.abort(); for (const client of room.clients) client.end(); } });
  return { server, base, addresses };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8080);
  try { loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const engine = createTranslationEngine();
  const { server, base, addresses } = createLiveServer({ port, publicUrl: process.env.LIVE_PUBLIC_URL, engine });
  server.on('close', () => engine.close());
  const shutdown = () => { engine.close(); server.closeAllConnections(); server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  server.on('error', error => { console.error(error.message); engine.close(); process.exitCode = 1; });
  server.listen(port, '0.0.0.0', () => console.log(`HelloWorld Live: http://localhost:${port}/live/\n휴대폰 접속: ${base}/live/\n사용 가능한 주소: ${addresses.join(', ')}\n같은 Wi-Fi에서 연결하세요. 종료: Ctrl+C`));
}
