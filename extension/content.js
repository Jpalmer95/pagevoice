// pagevoice content script — injected on demand, builds the reading overlay.
// Idempotent: safe to re-inject. Everything is driven by runtime messages
// from the popup (ACTIVATE / DEACTIVATE) and stays resident until deactivated.

(() => {
  if (window.__pagevoiceLoaded) return;
  window.__pagevoiceLoaded = true;

  const send = (msg) =>
    new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));

  // ---------- state ----------
  const audio = new Audio();
  audio.preservesPitch = true; // pitch-preserved time-stretch for speed control

  let paragraphs = []; // [{node, text}]
  let currentIndex = 0;
  let status = "idle"; // idle | playing | paused
  let speed = 1.0;
  let currentVoice = "kokoro/af_heart";
  let voices = null; // grouped voice list from server
  let overlay = null;
  let recording = null; // {stream, recorder, chunks}

  // ---- synthesis cache + prefetch ----
  // Cached audio is keyed by "voice|index" so switching voices (and back) reuses
  // what was already synthesized. LRU-evicted by total bytes to bound memory.
  const audioCache = new Map(); // "voice|index" -> ArrayBuffer
  const inFlight = new Map(); // "voice|index" -> Promise<ArrayBuffer> (dedupe)
  const CACHE_MAX_BYTES = 40 * 1024 * 1024; // 40 MB cap
  let cacheBytes = 0;
  let prefetchToken = 0; // bumped on jump/voice-change to cancel stale prefetch
  let currentObjectUrl = null;
  let dragState = null; // {x, y, left, top} while dragging the overlay header

  const DEFAULTS = { speed: 1.0, voice: "kokoro/af_heart" };

  // ---------- helpers ----------
  function bytesToBase64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function audioBufferToWav(buffer) {
    const numCh = Math.min(2, buffer.numberOfChannels);
    const sr = buffer.sampleRate;
    const len = buffer.length * numCh;
    const out = new DataView(new ArrayBuffer(44 + len * 2));
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) out.setUint8(off + i, s.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    out.setUint32(4, 36 + len * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    out.setUint32(16, 16, true);
    out.setUint16(20, 1, true); // PCM
    out.setUint16(22, numCh, true);
    out.setUint32(24, sr, true);
    out.setUint32(28, sr * numCh * 2, true);
    out.setUint16(32, numCh * 2, true);
    out.setUint16(34, 16, true);
    writeStr(36, "data");
    out.setUint32(40, len * 2, true);

    const channels = [];
    for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));
    let off = 44;
    for (let i = 0; i < buffer.length; i++) {
      for (let c = 0; c < numCh; c++) {
        let s = Math.max(-1, Math.min(1, channels[c][i]));
        out.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        off += 2;
      }
    }
    return out.buffer;
  }

  async function decodeAudio(arrayBuffer) {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    try {
      return await ctx.decodeAudioData(arrayBuffer);
    } finally {
      ctx.close();
    }
  }

  // ---------- article extraction ----------
  function mainContentRoot() {
    const selectors = [
      "article", "main", '[role="main"]',
      "#article", ".article", ".post-content", ".entry-content",
      ".article-body", ".story-body", '[data-testid="article"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.querySelectorAll("p").length >= 3) return el;
    }
    // fall back to the element with the most paragraph text
    let best = null;
    let bestScore = 0;
    for (const el of document.querySelectorAll("div, section")) {
      const ps = el.querySelectorAll("p");
      let score = 0;
      for (const p of ps) score += p.textContent.trim().length;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best || document.body;
  }

  function collectParagraphs(root) {
    const nodes = root.querySelectorAll("p, li, h1, h2, h3, blockquote");
    const out = [];
    for (const n of nodes) {
      // skip paragraphs with no meaningful text or that are mostly links/nav
      const t = n.textContent.trim();
      if (t.length < 30) continue;
      if (n.closest("nav, footer, header, aside")) continue;
      out.push({ node: n, text: t });
    }
    return out;
  }

  // Retry extraction so JS-rendered / lazy-loaded pages (React, Next, etc.)
  // have time to populate before we give up.
  async function extractWithRetry(maxTries = 8, delayMs = 500) {
    for (let i = 0; i < maxTries; i++) {
      const ps = collectParagraphs(mainContentRoot());
      if (ps.length >= 3) return ps;
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return collectParagraphs(mainContentRoot());
  }

  // ---------- playback ----------
  function highlight(index) {
    paragraphs.forEach((p, i) => {
      p.node.classList.toggle("pagevoice-active", i === index);
    });
    const node = paragraphs[index]?.node;
    if (node) node.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function clearHighlight() {
    paragraphs.forEach((p) => p.node.classList.remove("pagevoice-active"));
  }

  // ---- audio cache (LRU by total bytes) ----
  function cacheKey(voice, index) {
    return voice + "|" + index;
  }

  function cacheGet(key) {
    if (!audioCache.has(key)) return null;
    const buf = audioCache.get(key);
    audioCache.delete(key);
    audioCache.set(key, buf); // touch -> most-recently-used
    return buf;
  }

  function cachePut(key, buf) {
    audioCache.set(key, buf);
    cacheBytes += buf.byteLength;
    for (const [k, b] of audioCache) {
      if (cacheBytes <= CACHE_MAX_BYTES) break;
      audioCache.delete(k);
      cacheBytes -= b.byteLength;
    }
  }

  function base64ToArrayBuffer(dataUrl) {
    // The background returns a full data URL ("data:audio/wav;base64,XXXX");
    // atob needs only the base64 payload, so strip the prefix if present.
    const b64 = dataUrl.includes(",") ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  // ---- synthesis (deduped so prefetch + playback never double-synthesize) ----
  function synthBuffer(text, voice, prefetch = false) {
    return send({ type: "SYNTH", text, voice, prefetch }).then((res) => {
      if (!res.ok) throw new Error(res.error);
      return base64ToArrayBuffer(res.dataUrl);
    });
  }

  function synthCached(text, voice, key, prefetch = false) {
    if (inFlight.has(key)) return inFlight.get(key);
    const p = synthBuffer(text, voice, prefetch).then((buf) => {
      inFlight.delete(key);
      return buf;
    });
    inFlight.set(key, p);
    return p;
  }

  async function ensureCached(index) {
    const key = cacheKey(currentVoice, index);
    const hit = cacheGet(key);
    if (hit) return hit;
    const buf = await synthCached(paragraphs[index].text, currentVoice, key, false);
    cachePut(key, buf);
    return buf;
  }

  function voiceEngine(voiceId) {
    return voiceId.split("/")[0];
  }

  // Kokoro is ~instant so we can look further ahead cheaply; Qwen3/custom voices
  // are roughly realtime, so a shorter window keeps memory + server queue small.
  function prefetchDepth(voiceId) {
    return voiceEngine(voiceId) === "kokoro" ? 4 : 2;
  }

  // Fill the cache a few paragraphs ahead of the playhead. Fire-and-forget: runs
  // in the background while the current paragraph plays, so continuous reading
  // advances with no synthesis gap.
  async function prefetchAhead() {
    const token = ++prefetchToken;
    const depth = prefetchDepth(currentVoice);
    for (let i = currentIndex + 1; i <= currentIndex + depth && i < paragraphs.length; i++) {
      if (token !== prefetchToken) return; // superseded by a jump / voice change
      const key = cacheKey(currentVoice, i);
      if (audioCache.has(key)) continue;
      try {
        const buf = await synthCached(paragraphs[i].text, currentVoice, key, true);
        if (token !== prefetchToken) return;
        cachePut(key, buf);
      } catch (_) {
        return;
      }
    }
  }

  async function playBuffer(buf) {
    const blob = new Blob([buf], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = url;
    audio.src = url;
    audio.playbackRate = speed;
    await audio.play();
  }

  async function playParagraph(index) {
    if (index < 0 || index >= paragraphs.length) return;
    currentIndex = index;
    highlight(index);
    setStatus("Synthesizing…");
    try {
      const buf = await ensureCached(index);
      if (currentIndex !== index || status !== "playing") return; // superseded
      await playBuffer(buf);
      setStatus(`Reading ${index + 1}/${paragraphs.length}`);
      prefetchAhead(); // keep the window filled for seamless advance
    } catch (e) {
      setStatus("Error: " + e.message);
      status = "idle";
      updateControls();
    }
  }

  audio.addEventListener("ended", () => {
    if (status !== "playing") return;
    if (currentIndex + 1 >= paragraphs.length) {
      stopReading();
      return;
    }
    playParagraph(currentIndex + 1);
  });

  function startReading(fromIndex) {
    status = "playing";
    playParagraph(fromIndex);
    updateControls();
  }

  // Jump to a paragraph: cache hit plays instantly; otherwise synthesize it now
  // and deprioritize any in-flight prefetch so it isn't starved behind lookahead.
  function jumpTo(index) {
    status = "playing";
    prefetchToken++; // cancel stale prefetch
    audio.pause(); // stop current audio immediately
    playParagraph(index);
    updateControls();
  }

  function stopReading() {
    status = "idle";
    prefetchToken++;
    audio.pause();
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
    audio.removeAttribute("src");
    audio.load();
    clearHighlight();
    setStatus("Stopped.");
    updateControls();
  }

  function togglePlayPause() {
    if (status === "playing") {
      status = "paused";
      audio.pause();
      setStatus("Paused.");
    } else if (status === "paused") {
      status = "playing";
      audio.playbackRate = speed;
      audio.play().catch(() => {});
      setStatus(`Reading ${currentIndex + 1}/${paragraphs.length}`);
    } else {
      startReading(currentIndex);
    }
    updateControls();
  }

  function step(delta) {
    const wasPlaying = status === "playing" || status === "paused";
    const next = Math.max(0, Math.min(paragraphs.length - 1, currentIndex + delta));
    if (wasPlaying) {
      jumpTo(next);
    } else {
      currentIndex = next;
      highlight(next);
    }
    updateControls();
  }

  function setSpeed(s) {
    speed = s;
    audio.playbackRate = s;
    const label = overlay?.querySelector("#pv-speed-label");
    if (label) label.textContent = s.toFixed(1) + "×";
    chrome.storage.local.set({ speed: s });
  }

  // ---------- overlay UI ----------
  function setStatus(text) {
    const el = overlay?.querySelector("#pv-status");
    if (el) el.textContent = text;
  }

  function updateControls() {
    if (!overlay) return;
    const playBtn = overlay.querySelector("#pv-play");
    playBtn.textContent = status === "playing" ? "⏸" : "▶";
    playBtn.title = status === "playing" ? "Pause" : "Play";
  }

  async function refreshVoiceSelect() {
    const sel = overlay.querySelector("#pv-voice-select");
    if (!sel) return;
    try {
      voices = (await send({ type: "VOICES" })).voices;
    } catch (e) {
      setStatus("Cannot reach server. Is it running?");
      return;
    }
    sel.innerHTML = "";
    const addGroup = (label, list) => {
      if (!list.length) return;
      const g = document.createElement("optgroup");
      g.label = label;
      for (const v of list) {
        const o = document.createElement("option");
        o.value = v.id;
        o.textContent = v.label;
        g.appendChild(o);
      }
      sel.appendChild(g);
    };
    addGroup("Kokoro (fast)", voices.kokoro);
    addGroup("Qwen3 (quality)", voices.qwen3);
    addGroup("Custom voices", voices.custom);
    sel.value = currentVoice;
  }

  function buildOverlay() {
    overlay = document.createElement("div");
    overlay.id = "pagevoice-overlay";
    overlay.innerHTML = `
      <div class="pv-header">
        <span class="pv-title">🔊 pagevoice</span>
        <span class="pv-header-btns">
          <button id="pv-voice" title="Voice settings">🎙️</button>
          <button id="pv-close" title="Close (Esc)">✕</button>
        </span>
      </div>

      <div class="pv-controls">
        <button id="pv-prev" title="Previous paragraph ( [ )">⏮</button>
        <button id="pv-play" title="Play/Pause (Space)">▶</button>
        <button id="pv-stop" title="Stop">⏹</button>
        <button id="pv-next" title="Next paragraph ( ] )">⏭</button>
      </div>

      <div class="pv-speed">
        <span class="pv-speed-label">Speed</span>
        <input type="range" id="pv-speed" min="0.5" max="3" step="0.1" value="${speed}" />
        <span id="pv-speed-label">${speed.toFixed(1)}×</span>
      </div>

      <div class="pv-status" id="pv-status">Click a paragraph to start reading.</div>

      <div class="pv-voice-panel" id="pv-voice-panel" hidden>
        <label>Voice
          <select id="pv-voice-select"></select>
        </label>

        <div class="pv-add-voice">
          <div class="pv-add-title">Add a custom voice</div>
          <div class="pv-tabs">
            <button class="pv-tab active" data-tab="record">Record</button>
            <button class="pv-tab" data-tab="upload">Upload</button>
            <button class="pv-tab" data-tab="describe">Describe</button>
          </div>

          <div class="pv-tab-body" id="pv-tab-record">
            <input type="text" id="pv-cv-name" placeholder="Voice name" />
            <input type="text" id="pv-cv-text" placeholder="Transcript of what you'll say (optional)" />
            <button id="pv-record-btn" class="pv-primary">🎙 Start recording</button>
            <button id="pv-cv-submit" hidden class="pv-primary">Use this voice</button>
          </div>

          <div class="pv-tab-body" id="pv-tab-upload" hidden>
            <input type="text" id="pv-ul-name" placeholder="Voice name" />
            <input type="text" id="pv-ul-text" placeholder="Transcript (optional)" />
            <input type="file" id="pv-ul-file" accept="audio/*" />
            <button id="pv-ul-submit" class="pv-primary">Upload &amp; create voice</button>
          </div>

          <div class="pv-tab-body" id="pv-tab-describe" hidden>
            <input type="text" id="pv-ds-name" placeholder="Voice name" />
            <textarea id="pv-ds-instruct" rows="3" placeholder="Describe the voice: e.g. 'A warm British male narrator with a deep, soothing voice'"></textarea>
            <button id="pv-ds-submit" class="pv-primary">Create voice</button>
          </div>
        </div>
      </div>
    `;
    document.documentElement.appendChild(overlay);
    wireOverlay();
    makeDraggable();
  }

  function wireOverlay() {
    overlay.querySelector("#pv-play").onclick = togglePlayPause;
    overlay.querySelector("#pv-stop").onclick = stopReading;
    overlay.querySelector("#pv-prev").onclick = () => step(-1);
    overlay.querySelector("#pv-next").onclick = () => step(1);
    overlay.querySelector("#pv-speed").oninput = (e) => setSpeed(parseFloat(e.target.value));
    overlay.querySelector("#pv-close").onclick = deactivate;

    overlay.querySelector("#pv-voice").onclick = () => {
      const panel = overlay.querySelector("#pv-voice-panel");
      panel.hidden = !panel.hidden;
      if (!panel.hidden) refreshVoiceSelect();
    };

    overlay.querySelector("#pv-voice-select").onchange = (e) => {
      currentVoice = e.target.value;
      chrome.storage.local.set({ voice: currentVoice });
      // Re-read the current paragraph in the new voice so the change is heard
      // immediately (the cache is keyed by voice, so old-voice audio is kept
      // and reused if the user switches back).
      if (status === "playing" || status === "paused") {
        jumpTo(currentIndex);
      }
    };

    // tabs
    overlay.querySelectorAll(".pv-tab").forEach((tab) => {
      tab.onclick = () => {
        overlay.querySelectorAll(".pv-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        overlay.querySelectorAll(".pv-tab-body").forEach((b) => (b.hidden = true));
        overlay.querySelector(`#pv-tab-${tab.dataset.tab}`).hidden = false;
      };
    });

    // record
    overlay.querySelector("#pv-record-btn").onclick = toggleRecording;

    // clone submit (after recording stops)
    overlay.querySelector("#pv-cv-submit").onclick = async () => {
      const name = overlay.querySelector("#pv-cv-name").value.trim();
      const text = overlay.querySelector("#pv-cv-text").value.trim();
      if (!name) return alert("Please enter a voice name.");
      await submitClone(name, text, recording.wav);
      recording = null;
    };

    // upload — explicit submit (button), not auto-submit on file select
    overlay.querySelector("#pv-ul-submit").onclick = async () => {
      const name = overlay.querySelector("#pv-ul-name").value.trim();
      const text = overlay.querySelector("#pv-ul-text").value.trim();
      const file = overlay.querySelector("#pv-ul-file").files[0];
      if (!name) return alert("Please enter a voice name.");
      if (!file) return alert("Please choose an audio file first.");
      setStatus("Processing audio…");
      const buf = await decodeAudio(await file.arrayBuffer());
      await submitClone(name, text, audioBufferToWav(buf));
    };

    // describe
    overlay.querySelector("#pv-ds-submit").onclick = async () => {
      const name = overlay.querySelector("#pv-ds-name").value.trim();
      const instruct = overlay.querySelector("#pv-ds-instruct").value.trim();
      if (!name || !instruct) return alert("Please enter a name and a voice description.");
      setStatus("Designing voice (first use downloads the model)…");
      const res = await send({ type: "DESIGN_VOICE", name, instruct });
      if (!res.ok) return setStatus("Error: " + res.error);
      currentVoice = "custom/" + res.result.name;
      chrome.storage.local.set({ voice: currentVoice });
      setStatus(`Voice "${res.result.name}" created.`);
      await refreshVoiceSelect();
    };
  }

  function makeDraggable() {
    const header = overlay.querySelector(".pv-header");
    header.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return; // allow buttons to still be clicked
      const rect = overlay.getBoundingClientRect();
      // switch from bottom/right anchoring to explicit left/top so it can move
      overlay.style.left = rect.left + "px";
      overlay.style.top = rect.top + "px";
      overlay.style.right = "auto";
      overlay.style.bottom = "auto";
      dragState = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top };
      header.style.cursor = "grabbing";
      e.preventDefault();
    });
  }

  async function submitClone(name, text, wavBuffer) {
    setStatus("Cloning voice (first use downloads the model)…");
    const res = await send({
      type: "CLONE_VOICE",
      name,
      audio: bytesToBase64(new Uint8Array(wavBuffer)),
      refText: text,
    });
    if (!res.ok) return setStatus("Error: " + res.error);
    currentVoice = "custom/" + res.result.name;
    chrome.storage.local.set({ voice: currentVoice });
    setStatus(`Voice "${res.result.name}" created.`);
    await refreshVoiceSelect();
  }

  async function toggleRecording() {
    if (recording) {
      // stop
      recording.recorder.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = (e) => chunks.push(e.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        const buf = await decodeAudio(await blob.arrayBuffer());
        recording = { ...recording, wav: audioBufferToWav(buf) };
        overlay.querySelector("#pv-record-btn").textContent = "🎙 Re-record";
        overlay.querySelector("#pv-cv-submit").hidden = false;
        setStatus("Recording captured. Click 'Use this voice'.");
      };
      recording = { stream, recorder, chunks, wav: null };
      recorder.start();
      overlay.querySelector("#pv-record-btn").textContent = "⏹ Stop recording";
      setStatus("Recording… speak now.");
    } catch (e) {
      setStatus("Mic error: " + e.message);
    }
  }

  // paragraph click-to-read
  function attachParagraphListeners() {
    paragraphs.forEach((p, i) => {
      p.node.classList.add("pagevoice-par");
      p.node.onclick = () => jumpTo(i);
    });
  }

  function detachParagraphListeners() {
    paragraphs.forEach((p) => {
      p.node.classList.remove("pagevoice-par", "pagevoice-active");
      p.node.onclick = null;
    });
  }

  // ---------- keyboard ----------
  function onKeydown(e) {
    const t = e.target;
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    if (e.key === "Escape") {
      deactivate();
      return;
    }
    if (typing) return;
    if (e.key === " ") {
      e.preventDefault();
      togglePlayPause();
    } else if (e.key === "[") {
      step(-1);
    } else if (e.key === "]") {
      step(1);
    } else if (e.key === "=" || e.key === "+") {
      setSpeed(Math.min(3, +(speed + 0.25).toFixed(2)));
    } else if (e.key === "-") {
      setSpeed(Math.max(0.5, +(speed - 0.25).toFixed(2)));
    }
  }

  // ---------- lifecycle ----------
  async function activate() {
    const stored = await chrome.storage.local.get(DEFAULTS);
    speed = stored.speed || 1.0;
    currentVoice = stored.voice || "kokoro/af_heart";

    if (!overlay) buildOverlay();

    paragraphs = await extractWithRetry();
    if (!paragraphs.length) {
      setStatus("No readable text found on this page.");
      return;
    }
    currentIndex = 0;
    attachParagraphListeners();
    setSpeed(speed);
    setStatus(`Found ${paragraphs.length} paragraphs. Click one to start.`);
    await refreshVoiceSelect();
  }

  function deactivate() {
    status = "idle";
    prefetchToken++;
    audio.pause();
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
    audio.removeAttribute("src");
    audioCache.clear();
    cacheBytes = 0;
    inFlight.clear();
    if (recording) {
      try {
        recording.recorder.stop();
      } catch (_) {}
    }
    recording = null;
    detachParagraphListeners();
    clearHighlight();
    if (overlay) overlay.remove();
    overlay = null;
    document.removeEventListener("keydown", onKeydown);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "ACTIVATE") {
      activate().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === "DEACTIVATE") {
      deactivate();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragState || !overlay) return;
    const left = Math.max(0, Math.min(dragState.left + e.clientX - dragState.x, window.innerWidth - 60));
    const top = Math.max(0, Math.min(dragState.top + e.clientY - dragState.y, window.innerHeight - 60));
    overlay.style.left = left + "px";
    overlay.style.top = top + "px";
  });
  window.addEventListener("mouseup", () => {
    if (!dragState) return;
    dragState = null;
    if (overlay) overlay.querySelector(".pv-header").style.cursor = "grab";
  });

  document.addEventListener("keydown", onKeydown);
})();
