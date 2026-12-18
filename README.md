# pagevoice 🔊

Local AI text-to-speech for web pages. A lightweight **Brave/Chrome extension** that
turns long-form articles into spoken audio, powered entirely by your own GPU — no
cloud, no subscription, no data leaves your machine.

- ⚡ **Fast default mode** — Kokoro-82M, ~29× realtime, near-instant start
- 🎭 **Custom voices** three ways:
  - **Record** a sample straight from your mic
  - **Upload** a voice sample file
  - **Describe** a voice in plain English (Qwen3 VoiceDesign)
- ⏩ **Speed control** 0.5×–3.0×, pitch-preserved
- 🖱️ **Click any paragraph** to start reading from there
- ⌨️ Full keyboard control

## How it works

```
Brave extension (MV3)  ──HTTP──►  local FastAPI server  ──►  Kokoro-82M / Qwen3-TTS (GPU)
```

The extension is a thin client: it extracts the page's article paragraphs, highlights
them, and streams each paragraph to a local server that synthesizes speech with the
same engine stack as the author's audiobook tooling.

## Requirements

- **NVIDIA GPU** (developed on RTX 4070 Ti, 12 GB) — ~1 GB VRAM for Kokoro, ~9 GB peak
  for Qwen3-TTS. CPU fallback works for Kokoro but is slow.
- Python 3.11 (Kokoro's `spacy → blis → thinc` chain does not build on 3.14).
- A Brave/Chrome browser (Manifest V3).

## Install

### 1. The server

```bash
git clone https://github.com/Jpalmer95/pagevoice.git
cd pagevoice/server
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

> **Tip:** if you already have `kokoro` + `qwen-tts` installed in another venv
> (e.g. a Calibre audiobook setup), point `run.sh` at it with
> `PAGEVOICE_VENV=/path/to/venv` — no reinstall needed.

Then start it:

```bash
./run.sh            # serves on http://127.0.0.1:8765 (auto-falls back across 8765-8775 if busy)
```

First time you use a Qwen3 model it downloads weights (~1.2 GB for 0.6B, ~3.4 GB for
1.7B VoiceDesign) and caches them under `~/.cache/huggingface`.

### 2. The extension

1. Open `brave://extensions` (or `chrome://extensions`)
2. Enable **Developer mode**
3. Click **Load unpacked** and select the `extension/` folder
4. Pin the pagevoice icon to your toolbar

## Usage

1. Open any article (e.g. `https://www.meta.com/thefutureisforeveryone/`).
2. Click the pagevoice icon → **Enable reader on this page**.
3. A floating reader appears bottom-right. **Click any paragraph** to start reading
   from there.

| Action | Control |
|--------|---------|
| Play / pause / continue | `Space` or ▶ button |
| Pick paragraph anywhere on page | `P` or **🎯 Pick** button (works anytime, including SPAs; `Esc` cancels pick) |
| Toggle Continuous vs Single ¶ | `C` or **🔁 Continuous / 1¶ Single** pill |
| Read highlighted selection | `S` or **✂ Selection** pill |
| Paragraph navigator & Rescan | **📑** button or location scrubber (`¶ X / N`) |
| Send page & position to Phone Queue | **📱** button (resume on iPhone in Travellers Hub) |
| Next / previous paragraph | `]` / `[` |
| Speed up / down | `+` / `-` (or the slider) |
| Close reader | `Esc` |

### Custom voices

Open the 🎙️ panel in the reader:

- **Record** — click *Start recording*, speak a few sentences, then *Use this voice*.
  (Transcript optional — leave it blank for speaker-only cloning.)
- **Upload** — pick a WAV/MP3/etc. sample file.
- **Describe** — type a description like
  *"A warm British male narrator with a deep, soothing voice"* and click *Create voice*.

Custom voices persist under `~/.pagevoice/voices/` and appear in the voice dropdown
under **Custom voices**.

## Performance (RTX 4070 Ti)

| Engine | Model | Speed | VRAM | Notes |
|--------|-------|-------|------|-------|
| Kokoro | 82M | ~29× realtime | ~1 GB | Default fast mode |
| Qwen3 CustomVoice | 0.6B | ~1.8× realtime | ~4 GB | 9 preset speakers |
| Qwen3 Base (clone) | 0.6B | ~1.8× realtime | ~4 GB | voice cloning |
| Qwen3 VoiceDesign | 1.7B | ~1× realtime | ~8 GB | describe-a-voice |

Only one Qwen model stays resident at a time, so peak VRAM is ~9 GB.

## Project layout

```
pagevoice/
├── server/           # FastAPI TTS server
│   ├── app.py        #   endpoints (TTS, /extract, /library, /tracks, /unload)
│   ├── extractor.py  #   web URL + pasted-text paragraph extraction
│   ├── library.py    #   cross-device reading queue & position sync
│   ├── tracks.py     #   continuous gapless MP3 builder (iOS lock-screen/offline)
│   ├── manager.py    #   engine lifecycle (Kokoro + Qwen3)
│   ├── voices.py     #   custom-voice persistence
│   └── run.sh
└── extension/        # Brave/Chrome MV3 extension
    ├── manifest.json
    ├── background.js #   server proxy (local 8765-8775 + Tailscale HTTPS)
    ├── content.js    #   overlay reader, 🎯 Pick mode, Continuous/Single, navigator
    ├── overlay.css
    └── popup.*       #   enable/disable + server config
```

## License

MIT
