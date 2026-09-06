import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

export function startOfflineEngine() {
  let status = { state: 'loading', message: '오프라인 엔진을 시작합니다.' };
  let nextId = 0;
  const pending = new Map();
  const python = process.env.LIVE_PYTHON || fileURLToPath(new URL(process.platform === 'win32' ? '../.venv-live/Scripts/python.exe' : '../.venv-live/bin/python', import.meta.url));
  if (!existsSync(python)) return {
    getStatus: () => ({ state: 'error', message: 'Python 환경이 없습니다. README의 오프라인 설치 절차를 실행하세요.' }),
    run: async () => { throw new Error('오프라인 엔진이 준비되지 않았습니다.'); }, close() {},
  };
  if (!['../models/whisper-small/model.bin'].every(path => existsSync(fileURLToPath(new URL(path, import.meta.url))))) return {
    getStatus: () => ({ state: 'error', message: '모델 다운로드가 필요합니다. download_models.py 완료 후 서버를 다시 시작하세요.' }),
    run: async () => { throw new Error('로컬 모델이 없습니다.'); }, close() {},
  };
  const child = spawn(python, ['-u', fileURLToPath(new URL('./offline_worker.py', import.meta.url))], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
  });
  const fail = message => {
    status = { state: 'error', message };
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(message)); }
    pending.clear();
  };
  createInterface({ input: child.stdout }).on('line', line => {
    let data;
    try { data = JSON.parse(line); } catch { return; }
    if (data.event === 'status') { status = data; console.log(`[Offline] ${data.message}${data.device ? ` (${data.device})` : ''}`); return; }
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id); clearTimeout(request.timer);
    if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
  });
  child.on('error', () => fail('Python 엔진을 실행하지 못했습니다. 설치 경로를 확인하세요.'));
  child.stdin.on('error', () => fail('오프라인 엔진 연결이 끊겼습니다. 서버를 재시작하세요.'));
  child.on('exit', () => fail(status.state === 'error' ? status.message : '오프라인 엔진이 종료되었습니다. 서버를 재시작하세요.'));
  return {
    getStatus: () => ({ ...status, pending: pending.size }),
    run(type, data) {
      if (status.state !== 'ready') return Promise.reject(new Error(status.message));
      if (pending.size >= 4) return Promise.reject(new Error('음성 처리가 밀리고 있습니다. 잠시 멈춘 뒤 다시 시도하세요.'));
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { fail('로컬 처리 시간이 초과되었습니다. 서버를 재시작하세요.'); child.kill(); }, 180000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ id, type, ...data }) + '\n');
      });
    },
    close() { fail('서버가 종료되었습니다.'); child.kill(); },
  };
}
