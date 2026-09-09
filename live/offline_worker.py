"""Local-only JSON-lines inference worker; no HTTP listener or remote fallback."""
import os
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'
os.environ['USE_TF'] = '0'
import sys
import base64
import io
import json
import time
import wave
import re
from pathlib import Path

PROTOCOL = sys.stdout
sys.stdout = sys.stderr
ROOT = Path(__file__).resolve().parents[1]
LANGUAGES = {row['code']: row for row in json.loads((ROOT / 'live/languages.json').read_text(encoding='utf-8'))}

def validate_direction(source, target):
    if source == target or source not in LANGUAGES or target not in LANGUAGES:
        raise ValueError('지원하는 서로 다른 시작·도착 언어를 선택하세요.')

def emit(data):
    PROTOCOL.write(json.dumps(data, ensure_ascii=True) + '\n')
    PROTOCOL.flush()

class OfflineModels:
    def __init__(self):
        import torch
        import numpy as np
        # CTranslate2 4.4 uses CUDA12 / cuDNN8, bundled with torch 2.1 CUDA12.1.
        self.dll_directory = None
        if os.name == 'nt':
            lib = Path(torch.__file__).parent / 'lib'
            self.dll_directory = os.add_dll_directory(str(lib))
            os.environ['PATH'] = str(lib) + os.pathsep + os.environ['PATH']
        from faster_whisper import WhisperModel
        self.torch = torch
        self.np = np
        if not torch.cuda.is_available():
            raise RuntimeError('CUDA GPU is required for the low-latency speech profile.')
        self.device = 'cuda'
        torch.set_num_threads(4)
        self.whisper = WhisperModel(str(ROOT / 'models/whisper-base'), device=self.device,
                                    compute_type='float16',
                                    cpu_threads=4, local_files_only=True)
        # Warm up GPU libraries before reporting ready.
        segments, _ = self.whisper.transcribe(np.zeros(16000, dtype=np.float32), language='ko', beam_size=1)
        list(segments)
    def audio(self, encoded, source='ko', target='id', context=''):
        validate_direction(source, target)
        speech_code = LANGUAGES[source]['speechCode']
        if not speech_code:
            raise ValueError('이 시작 언어는 마이크 입력을 지원하지 않습니다. 텍스트로 입력하세요.')
        raw = base64.b64decode(encoded, validate=True)
        with wave.open(io.BytesIO(raw), 'rb') as wav:
            if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 16000):
                raise ValueError('16kHz 모노 PCM WAV 형식이 필요합니다.')
            if wav.getnframes() > 16000 * 16:
                raise ValueError('음성은 16초 이하로 보내세요.')
            samples = self.np.frombuffer(wav.readframes(wav.getnframes()), dtype='<i2').astype(self.np.float32) / 32768
        if len(samples) < 1600:
            return {'original': '', 'translated': '', 'silent': True}
        inference_started = time.perf_counter()
        if hasattr(self, 'on_inference'):
            self.on_inference()
        segments, _ = self.whisper.transcribe(samples, language=speech_code, task='transcribe', beam_size=1, best_of=1, temperature=0,
                                               compression_ratio_threshold=2.4, no_speech_threshold=0.6,
                                               vad_filter=True, vad_parameters={'min_silence_duration_ms': 180},
                                               condition_on_previous_text=False, initial_prompt=natural_context(context))
        text = deduplicate_text(' '.join(segment.text.strip() for segment in segments
                                        if segment.no_speech_prob < 0.6 and segment.compression_ratio <= 2.4))
        whisper_inference_ms = round((time.perf_counter() - inference_started) * 1000, 1)
        if not text:
            return {'original': '', 'translated': '', 'silent': True}
        return {'original': text, 'sourceLang': source, 'targetLang': target, 'whisperInferenceMs': whisper_inference_ms}

def deduplicate_text(text):
    # Keep natural two-word emphasis; collapse 3+ consecutive copies of a phrase.
    pattern = re.compile(r'(?<!\S)(\S+(?:\s+\S+){0,11}?)(?:\s+\1){2,}(?=\s|$)', re.IGNORECASE)
    for _ in range(3):
        cleaned = pattern.sub(r'\1', text)
        if cleaned == text:
            break
        text = cleaned
    return text.strip()


def natural_context(context):
    if isinstance(context, (list, tuple)):
        context = ', '.join(str(item).strip() for item in context if isinstance(item, str) and item.strip())
    elif not isinstance(context, str):
        context = ''
    return ' '.join(context.split())[:500] or None


if __name__ == '__main__':
    from worker_scheduler import supervise, inference_child
    if '--inference-child' in sys.argv:
        inference_child(OfflineModels, emit)
    else:
        supervise(emit)
