# AGENTS.md — pagevoice 🔊

**Local AI text-to-speech for web pages.** A lightweight Brave/Chrome extension that turns
long-form articles into spoken audio, powered entirely by your own GPU — **no cloud, no
subscription, no data leaves the machine.**

## Commands
```bash
./run.sh        # server on http://127.0.0.1:8765 (auto-falls back across 8765-8775)
```
Two parts: the local **server** and the browser **extension**. Both must be running.

## Architecture decisions (recorded — don't relitigate)
- **Local server + thin extension**, *not* WebGPU. Qwen3-TTS voice cloning/design (1.7B) cannot
  run in-browser, and the author already had the full `kokoro` + `qwen-tts` stack installed for the
  Calibre audiobook project — so it was **reused** rather than re-solved.
- **Kokoro for the fast default, Qwen3-TTS for custom voices.** Kokoro-82M runs ~29× realtime;
  Qwen3-TTS covers presets, cloning, and voice design.
- **Speed via in-browser `playbackRate`** with `preservesPitch=true` — no server re-synthesis.
- **The server does all network I/O**, driven by the background service worker, to avoid CORS/CSP
  problems on real sites.
- **On-demand injection** via `activeTab` + `scripting` — the content script is not injected until
  the user enables the reader.
- **Paragraph extraction uses a DOM heuristic** (article/main → text-heaviest container) rather
  than Readability, so highlight targets are real page nodes. There is a retry loop for
  React/lazy-rendered pages.
- **"Describe a voice" → VoiceDesign → clone prompt.** VoiceDesign 1.7B makes a reference clip once;
  the lighter Base 0.6B clones it for all reading.
- **Voice cloning supports speaker-only mode** (`x_vector_only_mode=True`) — no transcript needed.

## Reviewed and rejected
`local_tts_reader` (42★) is a popup reader assuming an OpenAI-compatible endpoint — no cloning,
no voice design, no paragraph overlay. Built fresh, but reused the TTS engine stack.

## Performance
Tuned for the RTX 4070 Ti. **LRU audio cache + lookahead prefetch** — keep both; they are what
make playback feel immediate.

## Family
Reuses the same stack as `calibre-ai-tts` and `PDF-audiobook`.

## Cross-cutting context
`~/dev/knowledge` → `wiki/projects/repo-map.md`.
