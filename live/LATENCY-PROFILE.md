# Low-latency translation profile

- Live Gemini requests use temperature 0.3 and a 200-token output cap; token chunks are forwarded as `caption:stream` immediately.
- This machine's key returned HTTP 404 for 2.5 Flash. Its ignored `.env` therefore uses `gemini-3.1-flash-lite`. No Pro model is selected. Configure `GEMINI_FALLBACK_MODELS` explicitly if required.
- Three fixed Korean-text requests on 2026-09-07 measured TTFT 1603 / 812 / 635 ms (mean 1016.7 ms). The <500 ms target was not met. These are API measurements, not end-to-end microphone latency.
- SSE is parsed incrementally, including split UTF-8/CRLF boundaries and final frames without a blank terminator. Text is forwarded before stream completion. Thought parts are excluded. Truncated output is rejected instead of published as a complete translation.
- Node SSE disables TCP delay and advertises no proxy buffering. Proxies and networks outside this process may still buffer traffic.
- Speech profile: local `models/whisper-base`, CUDA FP16, greedy decoding. CUDA is required; there is no silent CPU fallback. The previous small model files are retained.
- RTX 3070 Ti Laptop GPU test with the existing 4.925-second WAV: 295.5 / 156.1 / 147.1 ms (mean 199.6 ms). The first speech pass missed 250 ms; subsequent passes met it. This excludes queue, transport and live segmentation time.
- A smaller speech model may reduce recognition accuracy, particularly names and lecture vocabulary. Compare recognition quality alongside timing.
- The 100-token limit is appropriate for short live chunks; long manually entered translations may exceed it and must be split.

## Reproduce speech timing

Run `.venv-live/Scripts/python.exe live/download_models.py` once, then
`.venv-live/Scripts/python.exe live/speech-latency.py recordings/offline-test.wav`.
The benchmark loads one GPU model and measures three passes, including lazy segment iteration. It does not record or send audio to an external service.
