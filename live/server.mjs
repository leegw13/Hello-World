import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createTranslationEngine } from './translation-engine.mjs';
import { loadEnvFile } from 'node:process';
import { LANGUAGES, validPair, speechSupported, HISTORY_LIMIT } from './languages.mjs';

export function createLiveServer({ port = 8080, publicUrl, engine } = {}) {
  const rooms = new Map();
  const addresses = Object.values(networkInterfaces()).flat().filter(a => a.family === 'IPv4' && !a.internal).map(a => `http://${a.address}:${port}`);
  const base = publicUrl || addresses[0] || `http://localhost:${port}`;
  const snapshot = (r, withHistory = true) => ({ id: r.id, status: r.status, caption: r.caption, viewers: r.clients.size, sourceLang: r.sourceLang, targetLang: r.targetLang, revision: r.revision, historyStartId: r.history[0]?.id || 0, ...(withHistory ? { history: r.history } : {}) });
  const send = (client, data) => { if (!client.destroyed && !client.writableEnded) client.write(`data: ${JSON.stringify(data)}\n\n`); };
  const broadcast = r => { for (const client of r.clients) send(client, snapshot(r, false)); };
  const server = http.createServer(async (req, res) => {
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/live') { res.writeHead(302, { Location: `/live/${url.search}` }); return res.end(); }
      if (req.method === 'GET' && url.pathname === '/api/config') return json(200, { base, addresses, languages: LANGUAGES, historyLimit: HISTORY_LIMIT });
      if (req.method === 'GET' && url.pathname === '/api/offline') return json(200, engine?.getStatus() || { state: 'error', message: '오프라인 엔진이 실행되지 않았습니다.' });
      if (req.method === 'POST') {
        // Browser writes must originate from this server; no cross-origin room control.
        if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) return json(403, { error: '허용되지 않은 요청입니다.' });
        const match = url.pathname.match(/^\/api\/rooms\/([a-f0-9]+)(\/audio|\/translate)?$/);
        const room = match && rooms.get(match[1]);
        if (url.pathname !== '/api/rooms') {
          if (!room) return json(404, { error: '방을 찾을 수 없습니다.' });
          if (req.headers.authorization !== `Bearer ${room.token}`) return json(403, { error: '진행자 권한이 없습니다.' });
          if (room.status === 'ended') return json(409, { error: '이미 종료한 방입니다. 새 방을 만드세요.' });
        }
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > (match?.[2] === '/audio' ? 512044 : 16384)) return json(413, { error: '입력이 너무 깁니다.' }); chunks.push(chunk); }
        const body = Buffer.concat(chunks);
        if (match?.[2] === '/audio') {
          if (room.status !== 'live') return json(409, { error: '송출을 시작한 뒤 마이크를 켜세요.' });
          if (body.length < 44 || body.toString('ascii', 0, 4) !== 'RIFF' || body.toString('ascii', 8, 12) !== 'WAVE') return json(400, { error: 'WAV 음성 형식이 필요합니다.' });
        }
        let data;
        try { data = match?.[2] === '/audio' ? {} : JSON.parse(body.toString('utf8') || '{}'); } catch { return json(400, { error: '잘못된 요청입니다.' }); }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return json(400, { error: '잘못된 요청입니다.' });
        const expectedRevision = req.headers['x-live-revision'] ?? data.expectedRevision;
        if (room && expectedRevision !== undefined && Number(expectedRevision) !== room.revision) return json(409, { error: '방향 또는 송출 상태가 바뀌었습니다. 현재 설정으로 다시 시도하세요.' });
        if (match?.[2]) {
          if (!engine || engine.getStatus().state !== 'ready') return json(503, { error: '번역 제공자가 준비되지 않았습니다. 엔진 상태를 확인하세요.' });
          if (match[2] === '/translate' && (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 500)) return json(400, { error: '번역할 원문을 1~500자로 입력하세요.' });
          if (match[2] === '/audio' && !speechSupported(room.sourceLang)) return json(400, { error: '이 시작 언어는 텍스트 입력으로 번역할 수 있습니다. 마이크 입력은 지원하지 않습니다.' });
          const revision = room.revision;
          const controller = new AbortController(); room.pending.add(controller);
          try {
            const direction = { sourceLang: room.sourceLang, targetLang: room.targetLang };
            const result = await engine.run(match[2] === '/audio' ? 'audio' : 'translate', { ...(match[2] === '/audio' ? { audio: body.toString('base64') } : { text: data.text }), ...direction, signal: controller.signal, context: room.history.filter(c => c.sourceLang === room.sourceLang && c.targetLang === room.targetLang).slice(-5).map(c => c.original) });
            if (room.revision !== revision || room.status === 'ended') return json(409, { error: '송출 상태가 바뀌어 이전 처리 결과를 취소했습니다.' });
            return json(200, { ...result, ...direction, revision });
          } catch (error) { return json(503, { error: error.message }); }
          finally { room.pending.delete(controller); }
        }
        if (url.pathname === '/api/rooms') {
          const sourceLang = data.sourceLang ?? 'ko', targetLang = data.targetLang ?? 'id';
          if (!validPair(sourceLang, targetLang)) return json(400, { error: '지원하는 서로 다른 시작·도착 언어를 선택하세요.' });
          if (rooms.size >= 100) return json(429, { error: '방이 너무 많습니다. 서버를 재시작하세요.' });
          const id = randomBytes(6).toString('hex');
          const token = randomBytes(24).toString('hex');
          const room = { id, token, status: 'ready', caption: null, clients: new Set(), revision: 0, sourceLang, targetLang, history: [], sequence: 0, pending: new Set() };
          rooms.set(id, room);
          return json(201, { ...snapshot(room), token, viewerUrl: `${base}/live/?room=${id}` });
        }
        if (data.action === 'caption') {
          if (room.status !== 'live') return json(409, { error: '송출을 시작한 뒤 전송하세요.' });
          if (typeof data.translated !== 'string' || !data.translated.trim() || data.translated.length > 2000 || typeof data.original !== 'string' || data.original.length > 2000) return json(400, { error: '번역문을 입력하세요. 각 문장은 2,000자까지 가능합니다.' });
          room.caption = { id: ++room.sequence, original: data.original.trim(), translated: data.translated.trim(), time: Date.now(), sourceLang: room.sourceLang, targetLang: room.targetLang };
          room.history.push(room.caption);
          if (room.history.length > HISTORY_LIMIT) room.history.shift();
        } else if (data.action === 'languages') {
          if (!validPair(data.sourceLang, data.targetLang)) return json(400, { error: '지원하는 서로 다른 시작·도착 언어를 선택하세요.' });
          for (const controller of room.pending) controller.abort();
          room.sourceLang = data.sourceLang; room.targetLang = data.targetLang; room.revision++;
          if (room.status === 'live') room.status = 'paused';
        } else if (['live', 'paused', 'ended'].includes(data.action)) { for (const controller of room.pending) controller.abort(); room.status = data.action; room.revision++; }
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
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          room.clients.add(res); send(res, snapshot(room)); broadcast(room);
          const timer = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n'); }, 15000);
          req.on('close', () => { clearInterval(timer); room.clients.delete(res); broadcast(room); });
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
  server.on('close', () => { for (const room of rooms.values()) for (const client of room.clients) client.end(); });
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
