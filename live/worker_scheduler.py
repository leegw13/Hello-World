"""Responsive IPC supervisor. Only killable child processes own CUDA contexts."""
import subprocess
import os
from pathlib import Path
import queue
import threading
import time
import json
import sys
from collections import deque


def inference_child(model_factory, emit):
    """Dedicated inference executable with private stdin/stdout (no inherited IPC)."""
    emit({'event': 'booted', 'pid': os.getpid()})
    try:
        model = model_factory()
        emit({'event': 'ready'})
        for line in sys.stdin:
            request = json.loads(line)
            started = time.perf_counter()
            emit({'event': 'started', 'id': request['id']})
            model.on_inference = lambda: emit({'event': 'inference-started', 'id': request['id']})
            try:
                context = request.get('keywords') or request.get('context', [])
                result = model.audio(request['audio'], request.get('sourceLang', 'ko'),
                                     request.get('targetLang', 'id'), context)
                emit({'id': request['id'], 'result': {**result,
                    'elapsedMs': round((time.perf_counter() - started) * 1000, 1)}})
            except Exception as error:
                emit({'id': request['id'], 'error': str(error)})
    except Exception as error:
        emit({'event': 'failed', 'error': str(error)})


def supervise(emit, input_stream=None, child_command=None):
    """Final FIFO has priority; at most one latest partial is retained globally.

    Native CTranslate2 calls cannot cooperatively abort. Terminate and join the
    partial child before dispatching a final, preserving the warm final model.
    Partial warm-up only starts while there is no final work.
    """
    child_env = os.environ.copy()
    executable = sys.executable
    # Windows venv python.exe is a launcher. Own the real interpreter PID so
    # terminate()/wait() refer to the CUDA owner, not a wrapper process.
    if os.name == 'nt' and getattr(sys, '_base_executable', executable) != executable:
        child_env['__PYVENV_LAUNCHER__'] = executable
        executable = sys._base_executable
    child_command = child_command or [executable, '-u', str(Path(__file__).with_name('offline_worker.py')), '--inference-child']
    incoming = queue.Queue(maxsize=32)
    def read_input():
        for line in input_stream or sys.stdin:
            incoming.put(line)
        incoming.put(None)
    threading.Thread(target=read_input, daemon=True).start()
    workers = {}
    finals = deque()
    partial = None
    running = True

    def launch(kind):
        emit({'event': 'worker-loading', 'kind': kind})
        process = subprocess.Popen(child_command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=sys.stderr, text=True, encoding='utf-8', bufsize=1, env=child_env,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        replies = queue.Queue(maxsize=32)
        def read_replies():
            try:
                for line in process.stdout:
                    replies.put(json.loads(line))
            except Exception as error:
                replies.put({'event': 'failed', 'error': str(error)})
            finally:
                replies.put({'event': 'exited'})
        reader = threading.Thread(target=read_replies, daemon=True)
        reader.start()
        workers[kind] = {'process': process, 'replies': replies, 'reader': reader,
                         'ready': False, 'job': None, 'launchedAt': time.perf_counter(), 'pid': None}
        emit({'event': 'worker-spawned', 'kind': kind, 'pid': process.pid})

    def stop(kind, reason='cancelled'):
        worker = workers.pop(kind, None)
        if not worker:
            return
        started = time.perf_counter()
        process = worker['process']
        process.terminate()
        try:
            process.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)
        if process.poll() is None:
            raise RuntimeError('Cannot confirm inference process termination')
        process.stdin.close()
        worker['reader'].join(timeout=2)
        process.stdout.close()
        info = {'event': 'cancelled', 'id': worker['job']['id'] if worker['job'] else None,
                'reason': reason, 'pid': worker['pid'] or process.pid, 'processExited': True,
                'cancelReleaseMs': round((time.perf_counter() - started) * 1000, 1)}
        emit(info)

    def cancel_partial():
        nonlocal partial
        if partial:
            emit({'event': 'cancelled', 'id': partial['id'], 'queued': True})
            partial = None
        if 'partial' in workers and workers['partial']['job']:
            stop('partial', 'superseded')

    launch('final')
    try:
        while running:
            # Drain commands before results/dispatch so cancel wins the race.
            for _ in range(32):
                try:
                    line = incoming.get_nowait()
                except queue.Empty:
                    break
                if line is None:
                    running = False
                    break
                try:
                    if line.startswith('cancel:'):
                        request_id = int(line[7:].strip())
                        for job in list(finals):
                            if job['id'] == request_id:
                                finals.remove(job)
                                emit({'event': 'cancelled', 'id': request_id, 'queued': True})
                        if partial and partial['id'] == request_id:
                            emit({'event': 'cancelled', 'id': request_id, 'queued': True})
                            partial = None
                        for kind, worker in list(workers.items()):
                            if worker['job'] and worker['job']['id'] == request_id:
                                stop(kind)
                        continue
                    if len(line) > 800000:
                        raise ValueError('Audio request too large')
                    job = json.loads(line)
                    if job.get('type') not in ('audio', 'partial'):
                        raise ValueError('Unsupported request type')
                    job['_queuedAt'] = time.perf_counter()
                    cancel_partial()
                    if job['type'] == 'partial':
                        partial = job
                    elif len(finals) >= 16:
                        emit({'id': job['id'], 'error': 'Final queue full'})
                    else:
                        finals.append(job)
                        # Avoid partial warm-up competing with final CUDA work.
                        if 'partial' in workers and not workers['partial']['ready']:
                            stop('partial', 'final-priority')
                except Exception as error:
                    emit({'event': 'protocol-error', 'error': str(error)})
            if not running:
                break
            for kind, worker in list(workers.items()):
                replies = worker['replies']
                try:
                    if not worker['ready'] and time.perf_counter() - worker['launchedAt'] > 60:
                        raise RuntimeError('Inference child startup timed out')
                    while not replies.empty():
                        event = replies.get_nowait()
                        if event.get('event') == 'booted':
                            if event['pid'] != worker['process'].pid:
                                raise RuntimeError('Inference launcher does not own the CUDA process')
                            worker['pid'] = event['pid']
                            emit({**event, 'kind': kind})
                        elif event.get('event') == 'ready':
                            worker['ready'] = True
                            emit({'event': 'status' if kind == 'final' else 'partial-ready',
                                  'state': 'ready', 'message': 'Local speech ready', 'device': 'cuda',
                                  'pid': worker['pid'] or worker['process'].pid})
                        elif event.get('event') in ('started', 'inference-started'):
                            emit({**event, 'kind': kind, 'pid': worker['pid'] or worker['process'].pid})
                        elif event.get('event') == 'exited':
                            raise RuntimeError('Inference child exited')
                        elif event.get('event') == 'failed':
                            raise RuntimeError(event['error'])
                        else:
                            job = worker['job']
                            if job and event.get('id') == job['id']:
                                if 'result' in event:
                                    event['result']['whisperQueueWaitMs'] = job['_queueWaitMs']
                                emit(event)
                                worker['job'] = None
                except (EOFError, OSError, RuntimeError) as error:
                    if worker['job']:
                        emit({'id': worker['job']['id'], 'error': str(error) or 'Inference child exited'})
                    stop(kind, 'worker-failure')
                    if kind == 'final':
                        emit({'event': 'status', 'state': 'error', 'message': str(error)})
                        running = False
            if not running:
                break
            if 'final' not in workers:
                launch('final')
            final_worker = workers['final']
            if finals and final_worker['ready'] and not final_worker['job']:
                job = finals.popleft()
                job['_queueWaitMs'] = round((time.perf_counter() - job['_queuedAt']) * 1000, 1)
                final_worker['job'] = job
                final_worker['process'].stdin.write(json.dumps(job) + '\n')
                final_worker['process'].stdin.flush()
            if not finals and not final_worker['job'] and final_worker['ready']:
                if 'partial' not in workers:
                    launch('partial')
                worker = workers['partial']
                if partial and worker['ready'] and not worker['job']:
                    job, partial = partial, None
                    job['_queueWaitMs'] = round((time.perf_counter() - job['_queuedAt']) * 1000, 1)
                    worker['job'] = job
                    worker['process'].stdin.write(json.dumps(job) + '\n')
                    worker['process'].stdin.flush()
            time.sleep(0.005)
    finally:
        for kind in list(workers):
            stop(kind, 'shutdown')
