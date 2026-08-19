# MASTER_PLAN — pagevoice

Local AI text-to-speech reader for web pages (Brave/Chrome extension + local GPU server).

## Goal

Read long-form web content aloud with a fast default voice, plus custom voices via
voice cloning (record/upload) or voice design (natural-language description). Must be
enable/disable-able on any page, start anywhere per-paragraph, and support 0.5–3× speed.

## Recorded decisions

- [x] **Architecture: local server + thin extension** (not WebGPU). Qwen3-TTS voice
      cloning/design (1.7B) cannot run in-browser, and the author already had the full
      `kokoro` + `qwen-tts` stack installed for the Calibre audiobook project. Reused it.
- [x] **Kokoro for fast default, Qwen3-TTS for custom voices.** Kokoro-82M is ~29×
      realtime; Qwen3-TTS covers presets, cloning, and voice design.
- [x] **Speed via in-browser `playbackRate` (pitch-preserved).** No server re-synthesis;
      `preservesPitch=true` gives clean 0.5–3× time-stretch.
- [x] **Server does all network I/O** (background service worker) to avoid CORS/CSP
      issues on https pages like meta.com.
- [x] **"Describe a voice" → VoiceDesign → clone prompt.** Qwen's recommended flow:
      VoiceDesign 1.7B makes a reference clip once, then the lighter Base 0.6B clones it
      for all reading (fast + consistent).
- [x] **Voice cloning supports speaker-only mode** (`x_vector_only_mode=True`), so a
      user can upload/record a sample without typing a transcript.
- [x] **On-demand injection** via `activeTab` + `scripting` — the content script is not
      injected until the user enables the reader (only when needed).
- [x] **Paragraph extraction uses a DOM heuristic** (article/main → text-heaviest
      container) rather than Readability, so highlight targets are real page nodes. Retry
      loop handles React/lazy-rendered pages.
- [ ] **Reviewed existing open source:** `local_tts_reader` (42★) is a popup reader
      assuming an OpenAI-compatible endpoint — no cloning, no voice design, no paragraph
      overlay. Not a fit; built fresh but reused the author's TTS engine stack.
- [x] **LRU audio cache + lookahead prefetch.** Synthesized audio is cached (keyed by
      `voice|paragraph-index`, 40 MB byte cap, LRU eviction) so re-clicking a paragraph
      replays instantly and continuous reading advances with no gap. Prefetch depth is
      adaptive: 4 ahead for Kokoro (fast), 2 ahead for Qwen3/custom (realtime-ish).
- [x] **Jump-priority on the server.** The synthesis lock is a priority queue: an
      interactive click (`prefetch:false`) jumps ahead of queued lookahead requests
      (`prefetch:true`), so a user's jump isn't starved behind prefetch. Verified:
      interactive request completed before both queued prefetches in a concurrent test.
- [x] **Speed change does not invalidate the cache** — speed is applied at playback via
      `playbackRate` (pitch-preserved), never baked into the audio.

## Current status

- [x] Server: Kokoro synthesis (0.08 s/sentence), Qwen3 presets, clone, design — all tested.
- [x] Extension: overlay reader, paragraph click-to-start, speed, voice picker,
      record/upload/describe flows, keyboard shortcuts.
- [x] Syntax + manifest validated (`node --check`, JSON parse).
- [ ] End-to-end in-browser test on `https://www.meta.com/thefutureisforeveryone/`
      (requires the author's Brave + local GPU; blocked headlessly by bot-protection).

## Roadmap / future ideas

- [ ] **Streaming synthesis** (Qwen3 `non_streaming_mode=false` + SSE/WebSocket) — the
      remaining latency lever: lowers first-word latency on slow voices (a clone ~1–2×
      realtime currently takes seconds before audio starts). Cache/prefetch already hide
      the gap *between* paragraphs; streaming would hide the *first* paragraph's gap too.
- [ ] Sentence-level highlighting within the active paragraph.
- [ ] Word/character timestamps for karaoke-style sync (Kokoro yields per-chunk timing).
- [ ] Multi-language auto-detection (Kokoro + Qwen3 both multilingual).
- [ ] Packaged release (`.crx` / Chrome Web Store / Brave Web Store).
- [ ] Readability.js integration as an optional fallback extractor.
- [ ] Skip links/captions/boilerplate refinement on messy pages.

## Commands

```bash
# server
cd server && ./run.sh                       # http://127.0.0.1:8000

# extension (dev)
brave://extensions  →  Load unpacked  →  extension/
```
