"""Local speech-only smoke test; network connections are blocked."""
import socket
import json
import base64
import sys
from pathlib import Path
attempts = []
def blocked(*args, **kwargs):
    attempts.append(True)
    raise RuntimeError('Network forbidden')
socket.socket.connect = blocked
socket.create_connection = blocked
from offline_worker import OfflineModels, PROTOCOL
model = OfflineModels()
report = {'device': model.device, 'translationModelLoaded': hasattr(model, 'translator')}
if len(sys.argv) > 1:
    report['speech'] = model.audio(base64.b64encode(Path(sys.argv[1]).read_bytes()).decode(), 'ko', 'id')
    assert report['speech']['original']
assert not report['translationModelLoaded']
# Shared PyTorch may inspect globally installed libraries; no translation weights are loaded.
report['sharedTransformersDetected'] = 'transformers' in sys.modules
assert not attempts
report['networkAttempts'] = len(attempts)
PROTOCOL.write(json.dumps(report, ensure_ascii=True) + '\n')
