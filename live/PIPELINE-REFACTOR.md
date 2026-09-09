# Live pipeline refactor — 2026-09-08

## Follow-up: readable pacing and audio meter — 2026-09-09

- Whisper explicitly receives `compression_ratio_threshold=2.4` and `no_speech_threshold=0.6`. Returned segments over the compression limit or at/over the no-speech limit are excluded. A bounded phrase regex collapses three or more consecutive copies of a 1–12-word phrase before STT text leaves Python, preserving normal two-word emphasis.
- Gemini input/output uses equivalent deduplication. If a loop becomes apparent across SSE packets, `caption:stream` carries `replaceText` to correct that utterance's accumulated translation. This supersedes the earlier reject-only repetition behavior; language leakage and incomplete streams still fail closed. Raw streamed output remains capped at 8,000 characters, cleaned output at 2,000.
- The display tracks each utterance independently inside a shared card. Onsets within 1,500ms of the active card's completion merge, even when their STT text arrives later. In-flight same-direction speech also stays together. New same-direction cards are separated by at least 3,000ms; language/revision boundaries remain separate. Cancel removes only its utterance, patch updates only its contribution, and explicit history commits preserve the merged row. Stored history remains individual utterances, not concatenated records.
- Auto-scroll coalesces updates into one animation loop and limits movement to 48px per frame. Manual upward scrolling/touch/keyboard reading pauses following; reduced-motion preference bypasses animation.
- The direction switch is a horizontal `⇄` in a horizontal, responsive grid. Actual styles live in `live.css`, not a new `style.css`.
- AudioWorklet PCM is measured on both WebSocket and fallback paths. RMS updates are coalesced through `requestAnimationFrame` into the existing meter callback; stopping cancels any pending paint and resets the meter to zero. No extra microphone permission or duplicate audio stream is used.
- Cache/assets version: 24. Verification: 41 Node tests and 3 Python tests pass, including delayed STT merging, burst pacing, contribution-scoped cancellation, scroll limits and PCM meter updates. The real CUDA WAV smoke test also completed all three runs (377.4 / 168.3 / 157.1ms). These are fixture tests, not a real-browser/microphone smoothness or hallucination-free accuracy guarantee.

## Follow-up: cancellation, language targeting and settings

- Empty onset/whitespace events no longer create tiles. Cancel/aborted events remove transient tiles immediately; bounded per-list cancellation tombstones prevent late draft/token/patch resurrection. Committed history is preserved.
- Gemini system instructions explicitly name the target code and English language name, prohibit source-language output, and prohibit repetitive continuations. Non-Korean targets reject Hangul before forwarding an offending token. Four consecutive repetitions of a 1–6-word phrase reject the stream; the server cancels the provisional tile rather than committing a fabricated cleaned sentence. This is not a universal language detector for languages sharing a script.
- WebSocket setup validates any supplied language codes against the room and freezes both codes into the session. Whisper result metadata cannot override the requested provider direction.
- Topic/reference inputs and preset buttons are removed. One collapsible settings panel contains the API key and optional keywords. The direction card now shares the full surrounding card width. Asset/cache version is 23.
- Follow-up verification: 37 Node tests passed, including cancellation DOM-tree regression tests and mocked Gemini target/repetition checks. Live Gemini responses and real-browser layout measurements were not performed for this follow-up.

## Implemented

- `audio-session.mjs`: fixed 80,000-byte (2.5s at 16kHz PCM16) pre-roll ring. Only its latest 250ms is prepended to an utterance; pre-roll is excluded from the 2s speech-window limit. 20ms VAD frames, RMS 0.008, 180ms silence, first partial at 800ms and subsequent partials after another 700ms. IDs are allocated at voice onset, and immutable audio/ID snapshots leave the VAD session.
- `websocket.mjs`: 64KiB payload cap checked before allocation, bounded incomplete-frame storage, masked frames with 126/127 lengths, server ping/browser pong every 15s, origin/auth/revision checks. Fragmented messages are explicitly rejected (1002), not silently misparsed. Oversize frames close with 1009. Browser upload congestion above 64KiB stops capture with an explicit error. Server output and SSE queues also have caps.
- Microphone stop requests an AudioWorklet tail flush, sends `{type:"flush"}` after the final PCM packet, waits for final results followed by `{type:"flushed"}`, then closes. Socket loss flushes audio already received by the server; bytes that never reached it cannot be recovered. An unexpected disconnect cannot perform the host's later caption-commit POST.
- `worker_scheduler.py`: responsive Python supervisor with a bounded input queue, final FIFO (ahead of all partial work), and one latest queued partial. GPU inference runs in separate, persistent final and partial subprocesses with private pipes. A final or newer partial drops queued partials and terminates an active partial. `cancel:<id>` cancels either queued or active work. Termination is confirmed with `wait()` before dispatch. On Windows, the supervisor bypasses the venv launcher so its process handle actually owns CUDA.
- `offline-engine.mjs`: AbortSignal -> IPC cancel, explicit speech type preserved, cancellation events exposed for diagnostics, IPC allowlist excludes Gemini keys/callbacks. The final model stays warm when a partial is killed. Python/native calls are not falsely treated as cooperatively cancellable.
- `captions.js` / `live.js`: `caption:draft`, `caption:stream`, `caption:patch`, `caption:final` all carry `utteranceId`, room and revision scope. Tokens accumulate in the target tile before completion. Patch replaces source and target in one JS task. Late tokens/drafts cannot overwrite a patched/committed row. Missing draft rows can be created by a patch; history snapshots preserve other active rows; final commits promote the same row without duplication. Up to 32 transient rows are retained.
- HTTP clients associate partial/final requests using `X-Utterance-Id`. A final-only request gets an ID before inference. Concurrent same-ID partials supersede one another; final processing rejects later same-ID requests. Completed-ID tombstones are bounded to 500. `/partial` still never calls Gemini.
- Whisper prompts use comma-separated clean keywords (or previous sentences), not a Python list representation. Gemini retains its existing model configuration and streaming API, with bounded string-only context and stream buffering.
- Live asset/cache version: 22. No changes to GitHub Pages' static deployment architecture; `live/` still requires its existing local Node/Python backend.

## Event contract

All stream events have `{type, utteranceId, roomId, revision, sourceLang, targetLang}` where the language fields are relevant.

| Event | Data / meaning |
| --- | --- |
| `caption:draft` | `original`; emitted immediately at onset (empty), then as recognition improves |
| `caption:stream` | `token`; incremental translation delta, not the entire accumulated string |
| `caption:patch` | `original`, `translated`, `telemetry`; authoritative complete inference result |
| `caption:final` | `caption`; explicit host commit, added to retained history |
| `caption:cancel` | discard provisional translation, never commit an incomplete Gemini response |

Auto-send/manual review remains a separate commit step. A preview/patch is not a durable history entry. Reconnecting viewers restore committed history; mid-stream text is not replayed via SSE event IDs.

## Telemetry

HTTP and WebSocket use the same fields:

- `serverProcessingMs`: Node `performance.now()` delta around inference/translation, including IPC and cancellation delays. Excludes audio capture, upload and viewer download.
- `vadWaitMs`: audio sample-duration silence (not a host/server wall-clock subtraction).
- `whisperQueueWaitMs`: Python `perf_counter()` delta from supervisor admission to dispatch. **Does not include Node-to-supervisor transport or cancellation processed before admission.**
- `whisperInferenceMs`: Python `perf_counter()` around Whisper/VAD recognition.
- `geminiTtftMs`, `geminiTotalMs`: Node-local `performance.now()` deltas.

Wall-clock time is only retained for caption timestamps and the legacy `/api/time` endpoint, not latency arithmetic. The viewer labels server processing honestly instead of displaying clock-skew-derived E2E/network numbers. Application ping/pong can measure browser-local RTT; it is not a one-way upload estimate.

## Verification

Commands:

```powershell
node --test live/*.test.mjs
.venv-live/Scripts/python.exe live/scheduler_test.py
.venv-live/Scripts/python.exe -m py_compile live/offline_worker.py live/worker_scheduler.py
node live/cancellation-check.mjs
```

Automated checks: 33 Node tests and 2 CPU-only Python tests passed. Tests cover ring bounds, onset IDs, out-of-order finals, scoped HTTP/WS events, progressive DOM text, atomic patching, history promotion, frame caps/lengths, worklet tail flush, microphone stop ordering, backpressure, final priority and stale queued partial drops. DOM tests use a minimal tree implementation; this is not a real-browser microphone run.

Real CUDA run: RTX 3070 Ti Laptop GPU, local faster-whisper base/FP16, existing WAV fixture repeated into a 15s WAV. Uncancelled partial baseline: **404.1ms**. Cancellation was requested 50ms after the inference-start event, while no result had completed. Production IPC and real model processes were used; each cancelled CUDA-owning PID was independently confirmed absent with an OS process-existence check.

| Trigger | Supervisor terminate/join | Request to confirmed exit | Replacement Whisper | Replacement Python queue |
| --- | ---: | ---: | ---: | ---: |
| Final arrives | 84.5ms | 88ms | 326.8ms | 0.3ms |
| Newer partial arrives | 91.1ms | 94ms | 305.6ms | 7390ms |
| Explicit AbortSignal | 88.4ms | 90ms | — | — |

These are **one sample per scenario**, not a p95/SLA. They verify process-level preemption and disappearance of the process owning the CUDA context, not instantaneous GPU kernel interruption or driver-level profiling. Zero-millisecond GPU release is not promised.

## Remaining tradeoffs

- Killing a native Whisper call destroys its partial process/model. In this run the replacement partial required **7.39s** to prepare; final inference remained warm. Partial warm-up is interrupted when final work arrives, so sustained speech can temporarily suppress partial previews. This implementation eliminates final blocking behind a partial, **not every source of latency**. A warm spare pool or an inference backend with genuine cooperative cancellation would need separate memory/performance evaluation.
- Two CUDA model contexts increase VRAM usage versus the old single worker. No CPU fallback was introduced.
- Gemini/API/model latency was not rebenchmarked and a real browser/microphone/LAN E2E run was not performed in this refactor. The existing Gemini streaming tests passed; no external translation requests were required for the GPU test.
- Abrupt socket loss cannot guarantee delivery of final results back to that host. Graceful stop waits up to 180s for accepted final work and reports a timeout if acknowledgement is missing.
