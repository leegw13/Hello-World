"""Benchmark a local WAV; prints durations without transcript or credentials."""
import base64
import json
import sys
from pathlib import Path
from offline_worker import OfflineModels, PROTOCOL

model = OfflineModels()
audio = base64.b64encode(Path(sys.argv[1]).read_bytes()).decode()
values = []
for index in range(3):
    result = model.audio(audio, 'ko', 'id')
    duration = result.get('whisperInferenceMs')
    values.append(duration)
    PROTOCOL.write(json.dumps({'run': index + 1, 'model': 'base', 'device': model.device,
                               'whisper_inference_ms': duration,
                               'target_met': duration is not None and duration < 250}) + '\n')
    PROTOCOL.flush()
