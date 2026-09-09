"""CPU-only scheduler protocol tests; real GPU verification is cancellation-check.mjs."""
import json
import os
import queue
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from worker_scheduler import inference_child, supervise


def emit(event):
    print(json.dumps(event), flush=True)


class FakeModel:
    def audio(self, audio, source, target, context):
        self.on_inference()
        time.sleep(float(audio))
        return {'original': 'test', 'whisperInferenceMs': float(audio) * 1000}


class SchedulerTest(unittest.TestCase):
    def test_final_priority_and_stale_queued_partial_cancellation(self):
        process = subprocess.Popen([sys.executable, '-u', __file__, '--supervisor'],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, encoding='utf-8',
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        replies, seen = queue.Queue(), []
        def read():
            for line in process.stdout:
                replies.put(json.loads(line))
        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        def wait(predicate):
            deadline = time.perf_counter() + 15
            while time.perf_counter() < deadline:
                event = replies.get(timeout=15)
                seen.append(event)
                if predicate(event):
                    return event
            self.fail('Scheduler event timeout')
        def submit(request):
            process.stdin.write((request if isinstance(request, str) else json.dumps(request)) + '\n')
            process.stdin.flush()
        try:
            wait(lambda e: e.get('state') == 'ready')
            submit({'id': 1, 'type': 'audio', 'audio': '0.5'})
            wait(lambda e: e.get('event') == 'started' and e.get('id') == 1)
            submit({'id': 2, 'type': 'partial', 'audio': '0.01'})
            submit({'id': 3, 'type': 'partial', 'audio': '0.01'})
            submit({'id': 4, 'type': 'audio', 'audio': '0.01'})
            submit({'id': 5, 'type': 'partial', 'audio': '0.01'})
            submit('cancel:5')
            wait(lambda e: e.get('id') == 4 and 'result' in e)
            started = [e['id'] for e in seen if e.get('event') == 'started']
            self.assertEqual(started, [1, 4])
            cancelled = {e['id'] for e in seen if e.get('event') == 'cancelled'}
            self.assertTrue({2, 3, 5}.issubset(cancelled))
        finally:
            process.stdin.close()
            process.wait(timeout=15)
            reader.join(timeout=2)
            process.stdout.close()

    def test_natural_context(self):
        from offline_worker import natural_context
        self.assertEqual(natural_context([' 교회 ', '안녕\n하세요', '']), '교회, 안녕 하세요')
        self.assertIsNone(natural_context({'unsafe': 'representation'}))
        self.assertEqual(len(natural_context(['a' * 600])), 500)

    def test_whisper_thresholds_and_repetition_cleanup_before_dispatch(self):
        import base64
        import io
        import wave
        import numpy as np
        from types import SimpleNamespace
        from offline_worker import OfflineModels, deduplicate_text
        phrase = '너무 너무 안 될까?'
        self.assertEqual(deduplicate_text(' '.join([phrase] * 3)), phrase)
        self.assertEqual(deduplicate_text('너무 너무 좋아요.'), '너무 너무 좋아요.')
        options = {}
        segments = [SimpleNamespace(text='noise', no_speech_prob=0.9, compression_ratio=1),
                    SimpleNamespace(text='loop', no_speech_prob=0.1, compression_ratio=3),
                    SimpleNamespace(text=' '.join([phrase] * 3), no_speech_prob=0.1, compression_ratio=1.4)]
        def transcribe(samples, **kwargs):
            options.update(kwargs)
            return iter(segments), None
        model = OfflineModels.__new__(OfflineModels)
        model.np = np
        model.whisper = SimpleNamespace(transcribe=transcribe)
        data = io.BytesIO()
        with wave.open(data, 'wb') as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(16000)
            wav.writeframes(b'\x00\x00' * 3200)
        encoded = base64.b64encode(data.getvalue()).decode('ascii')
        result = model.audio(encoded)
        self.assertEqual(options['compression_ratio_threshold'], 2.4)
        self.assertEqual(options['no_speech_threshold'], 0.6)
        self.assertEqual(result['original'], phrase)
        segments.pop()
        self.assertTrue(model.audio(encoded)['silent'])


if __name__ == '__main__':
    if '--child' in sys.argv:
        inference_child(FakeModel, emit)
    elif '--supervisor' in sys.argv:
        executable = getattr(sys, '_base_executable', sys.executable)
        supervise(emit, child_command=[executable, '-u', str(Path(__file__).resolve()), '--child'])
    else:
        unittest.main()
