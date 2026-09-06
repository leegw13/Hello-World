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
        requested = os.environ.get('LIVE_DEVICE', 'auto')
        self.device = 'cuda' if requested != 'cpu' and torch.cuda.is_available() else 'cpu'
        torch.set_num_threads(4)
        emit({'event': 'status', 'state': 'loading', 'message': '음성 인식 모델을 불러오는 중입니다.'})
        self.whisper = WhisperModel(str(ROOT / 'models/whisper-small'), device=self.device,
                                    compute_type='float16' if self.device == 'cuda' else 'int8',
                                    cpu_threads=4, local_files_only=True)
        # Warm up GPU libraries before reporting ready.
        segments, _ = self.whisper.transcribe(np.zeros(16000, dtype=np.float32), language='ko', beam_size=1)
        list(segments)
    def audio(self, encoded, source='ko', target='id'):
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
        segments, _ = self.whisper.transcribe(samples, language=speech_code, task='transcribe', beam_size=1,
                                               vad_filter=True, vad_parameters={'min_silence_duration_ms': 300},
                                               condition_on_previous_text=False)
        text = ' '.join(segment.text.strip() for segment in segments if segment.no_speech_prob < 0.6).strip()
        if not text:
            return {'original': '', 'translated': '', 'silent': True}
        return {'original': text, 'sourceLang': source, 'targetLang': target}

def main():
    try:
        model = OfflineModels()
        emit({'event': 'status', 'state': 'ready', 'message': '로컬 음성 인식 준비 완료', 'device': model.device})
    except Exception as error:
        print(f'Model startup failed: {error}', file=sys.stderr)
        emit({'event': 'status', 'state': 'error', 'message': '모델을 불러오지 못했습니다. 설치와 서버 터미널을 확인하세요.'})
        return
    for line in sys.stdin:
        request = {}
        try:
            if len(line) > 800000:
                raise ValueError('음성 요청이 너무 큽니다.')
            request = json.loads(line)
            started = time.monotonic()
            source, target = request.get('sourceLang', 'ko'), request.get('targetLang', 'id')
            if request['type'] == 'audio':
                result = model.audio(request['audio'], source, target)
            else:
                raise ValueError('지원하지 않는 요청입니다.')
            emit({'id': request['id'], 'result': {**result, 'elapsedMs': round((time.monotonic() - started) * 1000)}})
        except Exception as error:
            print(f'Inference failed: {type(error).__name__}: {error}', file=sys.stderr)
            emit({'id': request.get('id'), 'error': str(error) if isinstance(error, ValueError) else '로컬 처리에 실패했습니다. 서버 터미널을 확인하세요.'})

if __name__ == '__main__':
    main()
