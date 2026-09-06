"""One-time online preparation. Runtime uses local paths only."""
import json
from pathlib import Path
from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parents[1]
MODELS = ROOT / 'models'
SOURCES = {
    'whisper-small': ('Systran/faster-whisper-small', ['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.*']),
}

if __name__ == '__main__':
    for name, (repo, patterns) in SOURCES.items():
        print(f'Downloading {repo} to models/{name}', flush=True)
        snapshot_download(repo, local_dir=MODELS / name, allow_patterns=patterns, max_workers=2)
    (MODELS / 'sources.json').write_text(json.dumps({k: v[0] for k, v in SOURCES.items()}, indent=2), encoding='utf-8')
    print('Models ready. Start: node live/server.mjs', flush=True)
