// pagevoice content script — injected on demand, builds the reading overlay.
// Idempotent: safe to re-inject. Driven by runtime messages (PING / ACTIVATE / DEACTIVATE).
// Features:
//   - Pick-from-page mode (🎯 Pick / hotkey P) anytime — even while playing or after SPA navigation
//   - Continuous reading vs Single-paragraph mode toggle (🔁 Continuous / 1¶ Single / hotkey C)
//   - Auto-scroll Follow toggle (⇅ Follow)
//   - Clickable paragraph scrubber + Paragraph Navigator drawer (📑) + Rescan page (↻)
//   - Read Highlighted Selection (✂ / hotkey S)
//   - Per-URL reading position resume
//   - Send to Phone / Travellers Hub Reading Queue (📱)

(() => {
  if (window.__pagevoiceLoaded) return;
  window.__pagevoiceLoaded = true;

  const send = (msg) =>
    new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));

  // ---------- state ----------
  const audio = new Audio();
  audio.preservesPitch = true;

  let paragraphs = []; // [{node, text, clickHandler}]
  let currentIndex = 0;
  let status = "idle"; // idle | playing | paused
  let readingSelection = false;
  let speed = 1.0;
  let currentVoice = "kokoro/af_heart";
  let continuousMode = true;
  let followScroll = true;
  let pickMode = false;
  let pickHoverNode = null;
  let pickTip = null;
  let voices = null;
  let overlay = null;
  let recording = null;
  let keydownAttached = false;

  // ---- synthesis cache + prefetch ----
  const audioCache = new Map(); // "voice|index" -> ArrayBuffer
  const inFlight = new Map();   // "voice|index" -> Promise<ArrayBuffer>
  const CACHE_MAX_BYTES = 40 * 1024 * 1024;
  let cacheBytes = 0;
  let prefetchToken = 0;
  let currentObjectUrl = null;
  let dragState = null;

  const DEFAULTS = {
    speed: 1.0,
    voice: "kokoro/af_heart",
    continuousMode: true,
    followScroll: true,
    pvPositions: {},
  };

  const INTERACTIVE_SELECTOR =
    'a, button, input, select, textarea, label, summary, [role="button"], [role="link"], [contenteditable="true"]';
  const READABLE_SELECTOR =
    "p, li, h1, h2, h3, h4, blockquote, dd, dt, pre, td, th, figcaption";

  // ---------- helpers ----------
  function pageUrlKey() {
    return `${location.origin}${location.pathname}`;
  }

  async function savePagePosition(index) {
    try {
      const { pvPositions = {} } = await chrome.storage.local.get({ pvPositions: {} });
      pvPositions[pageUrlKey()] = { index, ts: Date.now() };
      const keys = Object.keys(pvPositions);
      if (keys.length > 60) {
        keys
          .sort((a, b) => (pvPositions[a].ts || 0) - (pvPositions[b].ts || 0))
          .slice(0, keys.length - 60)
          .forEach((k) => delete pvPositions[k]);
      }
      await chrome.storage.local.set({ pvPositions });
    } catch (_) {}
  }

  async function loadPagePosition() {
    try {
      const { pvPositions = {} } = await chrome.storage.local.get({ pvPositions: {} });
      return pvPositions[pageUrlKey()]?.index ?? 0;
    } catch (_) {
      return 0;
    }
  }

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
    out.setUint16(20, 1, true);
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

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest("#pagevoice-overlay, #pagevoice-pick-tip")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function cleanText(node) {
    return (node?.innerText || node?.textContent || "").replace(/\s+/g, " ").trim();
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
      if (el && isVisible(el) && el.querySelectorAll("p, li, h1, h2, h3").length >= 3) {
        return el;
      }
    }
    let best = null;
    let bestScore = 0;
    for (const el of document.querySelectorAll("div, section")) {
      if (el.closest("#pagevoice-overlay")) continue;
      const ps = el.querySelectorAll("p");
      let score = 0;
      for (const p of ps) score += (p.textContent || "").trim().length;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best || document.body;
  }

  function collectParagraphs(root, { includeHeadings = true, minLen = 24, mustInclude = null } = {}) {
    const sel = includeHeadings
      ? "p, li, h1, h2, h3, h4, blockquote, dd"
      : "p, li, blockquote";
    const nodes = Array.from(root.querySelectorAll(sel));
    const out = [];
    const seen = new Set();

    for (const n of nodes) {
      if (n.closest("#pagevoice-overlay, #pagevoice-pick-tip")) continue;
      if (n.closest("nav, footer, aside") && n !== mustInclude) continue;
      // Avoid double-capturing a parent <li> that contains inner <p> blocks
      if (n.tagName === "LI" && n.querySelector("p, blockquote")) continue;
      if (!isVisible(n) && n !== mustInclude) continue;

      const t = cleanText(n);
      const isHeading = /^H[1-4]$/.test(n.tagName);
      const threshold = n === mustInclude ? 2 : isHeading ? 10 : minLen;
      if (t.length < threshold) continue;
      if (seen.has(n)) continue;
      seen.add(n);
      out.push({ node: n, text: t, clickHandler: null });
    }

    if (mustInclude && !seen.has(mustInclude)) {
      const t = cleanText(mustInclude);
      if (t.length >= 2) {
        // Insert in DOM document order so Continuous reading flows naturally downward
        const entry = { node: mustInclude, text: t, clickHandler: null };
        let inserted = false;
        for (let i = 0; i < out.length; i++) {
          const rel = mustInclude.compareDocumentPosition(out[i].node);
          if (rel & Node.DOCUMENT_POSITION_FOLLOWING) {
            out.splice(i, 0, entry);
            inserted = true;
            break;
          }
        }
        if (!inserted) out.push(entry);
      }
    }
    return out;
  }

  async function extractWithRetry(maxTries = 6, delayMs = 450) {
    for (let i = 0; i < maxTries; i++) {
      const ps = collectParagraphs(mainContentRoot());
      if (ps.length >= 3) return ps;
      await new Promise((r) => setTimeout(r, delayMs));
    }
    const fallback = collectParagraphs(mainContentRoot());
    if (fallback.length) return fallback;
    return collectParagraphs(document.body, { minLen: 16 });
  }

  function resetCache() {
    audioCache.clear();
    cacheBytes = 0;
    inFlight.clear();
    prefetchToken++;
  }

  function refreshParagraphsFromDom({ root = null, mustInclude = null, preserveIndex = false } = {}) {
    const prevNode = preserveIndex ? paragraphs[currentIndex]?.node : null;
    detachParagraphListeners();
    clearHighlight();
    resetCache();

    const targetRoot = root || mainContentRoot();
    let next = collectParagraphs(targetRoot, { mustInclude });
    if (!next.length) {
      next = collectParagraphs(document.body, { minLen: 16, mustInclude });
    }
    paragraphs = next;
    attachParagraphListeners();

    if (mustInclude) {
      const idx = paragraphs.findIndex((p) => p.node === mustInclude);
      currentIndex = idx >= 0 ? idx : 0;
    } else if (prevNode) {
      const idx = paragraphs.findIndex((p) => p.node === prevNode);
      currentIndex = idx >= 0 ? idx : Math.min(currentIndex, Math.max(0, paragraphs.length - 1));
    } else {
      currentIndex = Math.min(currentIndex, Math.max(0, paragraphs.length - 1));
    }
    updateLocationUI();
    renderNavigator();
  }

  // ---------- playback ----------
  function highlight(index, { scroll = followScroll } = {}) {
    paragraphs.forEach((p, i) => {
      p.node.classList.toggle("pagevoice-active", i === index);
    });
    const node = paragraphs[index]?.node;
    if (scroll && node && node.isConnected) {
      node.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    updateLocationUI();
    renderNavigatorActive();
  }

  function clearHighlight() {
    paragraphs.forEach((p) => p.node?.classList?.remove("pagevoice-active"));
  }

  // ---- audio cache (LRU by total bytes) ----
  function cacheKey(voice, index) {
    return voice + "|" + index;
  }

  function cacheGet(key) {
    if (!audioCache.has(key)) return null;
    const buf = audioCache.get(key);
    audioCache.delete(key);
    audioCache.set(key, buf);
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
    const b64 = dataUrl.includes(",") ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function synthBuffer(text, voice, prefetch = false) {
    return send({ type: "SYNTH", text, voice, prefetch }).then((res) => {
      if (!res?.ok) throw new Error(res?.error || "Server unreachable");
      return base64ToArrayBuffer(res.dataUrl);
    });
  }

  function synthCached(text, voice, key, prefetch = false) {
    if (inFlight.has(key)) return inFlight.get(key);
    const p = synthBuffer(text, voice, prefetch).then(
      (buf) => {
        inFlight.delete(key);
        return buf;
      },
      (err) => {
        inFlight.delete(key);
        throw err;
      }
    );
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

  function prefetchDepth(voiceId) {
    return voiceEngine(voiceId) === "kokoro" ? 4 : 2;
  }

  async function prefetchAhead() {
    if (!continuousMode) return;
    const token = ++prefetchToken;
    const depth = prefetchDepth(currentVoice);
    for (let i = currentIndex + 1; i <= currentIndex + depth && i < paragraphs.length; i++) {
      if (token !== prefetchToken) return;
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
    if (!paragraphs.length) {
      refreshParagraphsFromDom();
    }
    if (index < 0 || index >= paragraphs.length) return;
    // Handle SPA navigation where old nodes became detached
    if (!paragraphs[index]?.node?.isConnected) {
      refreshParagraphsFromDom();
      index = Math.min(index, Math.max(0, paragraphs.length - 1));
      if (!paragraphs.length) return;
    }

    readingSelection = false;
    currentIndex = index;
    savePagePosition(index);
    highlight(index);
    setStatus(`Synthesizing ¶ ${index + 1}/${paragraphs.length}…`);

    try {
      const buf = await ensureCached(index);
      if (currentIndex !== index || status !== "playing" || readingSelection) return;
      await playBuffer(buf);
      const modeTag = continuousMode ? "Continuous" : "Single ¶";
      setStatus(`Reading ¶ ${index + 1}/${paragraphs.length} · ${modeTag}`);
      prefetchAhead();
    } catch (e) {
      setStatus("Error: " + e.message);
      status = "idle";
      updateControls();
    }
  }

  async function readSelection() {
    const selText = (window.getSelection()?.toString() || "").replace(/\s+/g, " ").trim();
    if (!selText) {
      setStatus("Highlight text on the page first, then click Selection (or press S).");
      return;
    }
    exitPickMode();
    status = "playing";
    readingSelection = true;
    prefetchToken++;
    audio.pause();
    updateControls();
    setStatus(`Synthesizing selection (${selText.length} chars)…`);
    try {
      const buf = await synthBuffer(selText, currentVoice, false);
      if (status !== "playing" || !readingSelection) return;
      await playBuffer(buf);
      setStatus(`Reading selection (${selText.length} chars)…`);
    } catch (e) {
      readingSelection = false;
      status = "idle";
      setStatus("Error: " + e.message);
      updateControls();
    }
  }

  audio.addEventListener("ended", () => {
    if (status !== "playing") return;
    if (readingSelection) {
      readingSelection = false;
      status = "idle";
      updateControls();
      setStatus(
        paragraphs.length
          ? `Finished selection. Press ▶ to continue ¶ ${currentIndex + 1}/${paragraphs.length}.`
          : "Finished selection."
      );
      return;
    }
    if (!continuousMode) {
      status = "idle";
      updateControls();
      setStatus(
        `Finished ¶ ${currentIndex + 1}/${paragraphs.length} (Single mode). Tap ⏭ or toggle Continuous.`
      );
      return;
    }
    if (currentIndex + 1 >= paragraphs.length) {
      stopReading(true);
      setStatus(`Finished page (${paragraphs.length}/${paragraphs.length}).`);
      return;
    }
    playParagraph(currentIndex + 1);
  });

  function startReading(fromIndex) {
    exitPickMode();
    status = "playing";
    playParagraph(fromIndex);
    updateControls();
  }

  function jumpTo(index) {
    exitPickMode();
    status = "playing";
    readingSelection = false;
    prefetchToken++;
    audio.pause();
    playParagraph(index);
    updateControls();
  }

  function stopReading(keepHighlight = false) {
    status = "idle";
    readingSelection = false;
    prefetchToken++;
    audio.pause();
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
    audio.removeAttribute("src");
    audio.load();
    if (!keepHighlight) clearHighlight();
    setStatus(
      paragraphs.length
        ? `Stopped at ¶ ${currentIndex + 1}/${paragraphs.length}. Click ▶ to resume or 🎯 Pick.`
        : "Stopped."
    );
    updateControls();
  }

  function togglePlayPause() {
    if (status === "playing") {
      status = "paused";
      audio.pause();
      setStatus(
        readingSelection
          ? "Paused selection."
          : `Paused at ¶ ${currentIndex + 1}/${paragraphs.length}.`
      );
    } else if (status === "paused") {
      status = "playing";
      audio.playbackRate = speed;
      audio.play().catch(() => {});
      setStatus(
        readingSelection
          ? "Reading selection…"
          : `Reading ¶ ${currentIndex + 1}/${paragraphs.length} · ${continuousMode ? "Continuous" : "Single ¶"}`
      );
    } else {
      startReading(currentIndex);
    }
    updateControls();
  }

  function step(delta) {
    if (!paragraphs.length) return;
    const wasActive = status === "playing" || status === "paused";
    const next = Math.max(0, Math.min(paragraphs.length - 1, currentIndex + delta));
    if (wasActive) {
      jumpTo(next);
    } else {
      currentIndex = next;
      savePagePosition(next);
      highlight(next, { scroll: true });
      setStatus(`Selected ¶ ${next + 1}/${paragraphs.length}. Press ▶ to read.`);
    }
    updateControls();
  }

  function setSpeed(s) {
    speed = s;
    audio.playbackRate = s;
    const label = overlay?.querySelector("#pv-speed-label");
    if (label) label.textContent = s.toFixed(1) + "×";
    const slider = overlay?.querySelector("#pv-speed");
    if (slider) slider.value = String(s);
    chrome.storage.local.set({ speed: s });
  }

  function toggleContinuousMode() {
    continuousMode = !continuousMode;
    chrome.storage.local.set({ continuousMode });
    updateModePills();
    if (status === "playing" && !readingSelection) {
      setStatus(
        `Reading ¶ ${currentIndex + 1}/${paragraphs.length} · ${continuousMode ? "Continuous" : "Single ¶"}`
      );
      if (continuousMode) prefetchAhead();
    } else {
      setStatus(
        continuousMode
          ? "Continuous mode ON — will keep reading paragraph by paragraph."
          : "Single-paragraph mode — will stop after each paragraph."
      );
    }
  }

  function toggleFollowScroll() {
    followScroll = !followScroll;
    chrome.storage.local.set({ followScroll });
    updateModePills();
    setStatus(
      followScroll
        ? "Auto-scroll follow ON."
        : "Auto-scroll follow OFF — browse the page freely while listening."
    );
  }

  // ---------- interactive Pick-from-Page mode ----------
  function findPickTarget(el) {
    if (!el || el === document.body || el === document.documentElement) return null;
    if (el.closest("#pagevoice-overlay, #pagevoice-pick-tip")) return null;

    // 1. Check if inside an already-extracted paragraph
    for (let i = 0; i < paragraphs.length; i++) {
      if (paragraphs[i].node.isConnected && (paragraphs[i].node === el || paragraphs[i].node.contains(el))) {
        return { node: paragraphs[i].node, index: i, text: paragraphs[i].text };
      }
    }

    // 2. Otherwise walk up to the closest readable text block on the page
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.matches && cur.matches(READABLE_SELECTOR)) {
        const t = cleanText(cur);
        if (t.length >= 6 && t.length <= 4000) {
          return { node: cur, index: -1, text: t };
        }
      }
      cur = cur.parentElement;
    }

    // 3. Fallback: leaf-ish container (e.g., card text div in a React/Next SPA)
    cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const t = cleanText(cur);
      if (t.length >= 10 && t.length <= 1600) {
        return { node: cur, index: -1, text: t };
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function clearPickHover() {
    if (pickHoverNode) {
      pickHoverNode.classList.remove("pagevoice-pick-hover");
      pickHoverNode = null;
    }
    if (pickTip) pickTip.hidden = true;
  }

  function onPickMouseMove(e) {
    if (!pickMode) return;
    if (overlay && overlay.contains(e.target)) {
      clearPickHover();
      return;
    }
    const found = findPickTarget(e.target);
    if (!found) {
      clearPickHover();
      return;
    }
    if (pickHoverNode !== found.node) {
      if (pickHoverNode) pickHoverNode.classList.remove("pagevoice-pick-hover");
      pickHoverNode = found.node;
      pickHoverNode.classList.add("pagevoice-pick-hover");
    }
    if (pickTip) {
      const prefix = found.index >= 0 ? `¶ ${found.index + 1}/${paragraphs.length}` : "Read from here";
      const snippet = found.text.slice(0, 44) + (found.text.length > 44 ? "…" : "");
      pickTip.textContent = `${prefix} · ${snippet}`;
      pickTip.hidden = false;
      const x = Math.min(e.clientX + 14, window.innerWidth - 295);
      const y = Math.max(8, e.clientY - 34);
      pickTip.style.left = x + "px";
      pickTip.style.top = y + "px";
    }
  }

  function onPickClick(e) {
    if (!pickMode) return;
    if (overlay && overlay.contains(e.target)) return; // allow clicking overlay buttons to cancel/etc.
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const found = findPickTarget(e.target);
    if (!found) {
      setStatus("No readable text there — try clicking a paragraph or heading.");
      return;
    }
    if (found.index >= 0) {
      jumpTo(found.index);
      return;
    }

    // Re-anchor extraction cleanly so the clicked element + its section's blocks become readable
    const sectionRoot =
      found.node.closest("article, main, [role='main'], section, dialog, [role='dialog']") ||
      document.body;
    refreshParagraphsFromDom({ root: sectionRoot, mustInclude: found.node });
    const targetIdx = paragraphs.findIndex((p) => p.node === found.node);
    jumpTo(targetIdx >= 0 ? targetIdx : 0);
  }

  function enterPickMode() {
    if (pickMode) return;
    // If DOM changed (SPA route change), refresh detached nodes first
    if (!paragraphs.length || paragraphs.some((p) => !p.node?.isConnected)) {
      refreshParagraphsFromDom({ preserveIndex: true });
    }
    pickMode = true;
    document.documentElement.classList.add("pagevoice-picking");
    if (!pickTip) {
      pickTip = document.createElement("div");
      pickTip.id = "pagevoice-pick-tip";
      pickTip.hidden = true;
      document.documentElement.appendChild(pickTip);
    }
    document.addEventListener("mousemove", onPickMouseMove, true);
    document.addEventListener("click", onPickClick, true);
    updateModePills();
    setStatus("Pick mode: click any text on page to read from there (Esc cancels)", true);
  }

  function exitPickMode() {
    if (!pickMode) return;
    pickMode = false;
    document.documentElement.classList.remove("pagevoice-picking");
    document.removeEventListener("mousemove", onPickMouseMove, true);
    document.removeEventListener("click", onPickClick, true);
    clearPickHover();
    updateModePills();
    if (status === "idle") {
      setStatus(
        paragraphs.length
          ? `Ready at ¶ ${currentIndex + 1}/${paragraphs.length}. Click ▶ or 🎯 Pick.`
          : "Ready."
      );
    } else if (status === "playing" && !readingSelection) {
      setStatus(
        `Reading ¶ ${currentIndex + 1}/${paragraphs.length} · ${continuousMode ? "Continuous" : "Single ¶"}`
      );
    }
  }

  function togglePickMode() {
    if (pickMode) exitPickMode();
    else enterPickMode();
  }

  // ---------- send to phone / Travellers Hub Reading Queue ----------
  async function sendToPhoneQueue() {
    if (!paragraphs.length) {
      refreshParagraphsFromDom();
    }
    if (!paragraphs.length) {
      setStatus("Nothing to save on this page.");
      return;
    }
    setStatus("Saving page & position to Phone Queue…");
    const res = await send({
      type: "SAVE_LIBRARY",
      payload: {
        title: document.title || location.hostname,
        url: location.href,
        paragraphs: paragraphs.map((p) => p.text),
        current_index: currentIndex,
        voice: currentVoice,
        speed,
        source: "extension",
      },
    });
    if (!res?.ok) {
      setStatus("Queue save failed: " + (res?.error || "server unreachable"));
      return;
    }
    setStatus(
      `Saved to Phone Queue (¶ ${currentIndex + 1}/${paragraphs.length})! Open Travellers Hub → PageVoice.`
    );
  }

  // ---------- overlay UI ----------
  function setStatus(text, isPickHint = false) {
    const el = overlay?.querySelector("#pv-status");
    if (!el) return;
    el.textContent = text;
    el.title = text;
    el.classList.toggle("pick-hint", isPickHint);
  }

  function updateControls() {
    if (!overlay) return;
    const playBtn = overlay.querySelector("#pv-play");
    if (playBtn) {
      playBtn.textContent = status === "playing" ? "⏸" : "▶";
      playBtn.title = status === "playing" ? "Pause (Space)" : "Play / Continue (Space)";
    }
  }

  function updateModePills() {
    if (!overlay) return;
    const pickHeaderBtn = overlay.querySelector("#pv-pick-head");
    const pickPill = overlay.querySelector("#pv-pick-pill");
    if (pickHeaderBtn) pickHeaderBtn.classList.toggle("active", pickMode);
    if (pickPill) {
      pickPill.classList.toggle("picking", pickMode);
      pickPill.textContent = pickMode ? "🎯 Picking…" : "🎯 Pick";
    }

    const contPill = overlay.querySelector("#pv-cont-pill");
    if (contPill) {
      contPill.classList.toggle("active", continuousMode);
      contPill.textContent = continuousMode ? "🔁 Continuous" : "1¶ Single";
      contPill.title = continuousMode
        ? "Continuous ON: auto-advances through paragraphs (hotkey C)"
        : "Single ¶ mode: stops after current paragraph (hotkey C)";
    }

    const followPill = overlay.querySelector("#pv-follow-pill");
    if (followPill) {
      followPill.classList.toggle("active", followScroll);
      followPill.textContent = followScroll ? "⇅ Follow" : "⇅ Free scroll";
    }
  }

  function updateLocationUI() {
    if (!overlay) return;
    const scrubber = overlay.querySelector("#pv-scrub");
    const badge = overlay.querySelector("#pv-loc-badge");
    const countLabel = overlay.querySelector("#pv-nav-count");
    const total = paragraphs.length;
    if (scrubber) {
      scrubber.max = String(Math.max(0, total - 1));
      scrubber.value = String(Math.min(currentIndex, Math.max(0, total - 1)));
      scrubber.disabled = total <= 1;
    }
    if (badge) {
      badge.textContent = total ? `¶ ${currentIndex + 1} / ${total}` : "¶ 0 / 0";
    }
    if (countLabel) {
      countLabel.textContent = `Paragraphs (${total})`;
    }
  }

  function renderNavigator() {
    const list = overlay?.querySelector("#pv-nav-list");
    if (!list) return;
    list.innerHTML = "";
    paragraphs.forEach((p, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pv-nav-item" + (i === currentIndex ? " active" : "");
      btn.dataset.idx = String(i);
      const num = document.createElement("span");
      num.className = "pv-nav-num";
      num.textContent = String(i + 1);
      const txt = document.createElement("span");
      txt.className = "pv-nav-text";
      txt.textContent = p.text.slice(0, 96);
      btn.appendChild(num);
      btn.appendChild(txt);
      btn.onclick = () => jumpTo(i);
      list.appendChild(btn);
    });
  }

  function renderNavigatorActive() {
    const list = overlay?.querySelector("#pv-nav-list");
    if (!list) return;
    let activeRow = null;
    list.querySelectorAll(".pv-nav-item").forEach((el) => {
      const isAct = Number(el.dataset.idx) === currentIndex;
      el.classList.toggle("active", isAct);
      if (isAct) activeRow = el;
    });
    const navPanel = overlay?.querySelector("#pv-nav-panel");
    if (activeRow && navPanel && !navPanel.hidden) {
      activeRow.scrollIntoView({ block: "nearest" });
    }
  }

  function updateDeleteVoiceBtn() {
    const btn = overlay?.querySelector("#pv-voice-delete");
    if (!btn) return;
    btn.hidden = !currentVoice.startsWith("custom/");
  }

  async function refreshVoiceSelect() {
    const sel = overlay?.querySelector("#pv-voice-select");
    if (!sel) return;
    try {
      const res = await send({ type: "VOICES" });
      if (!res?.ok) throw new Error(res?.error || "unreachable");
      voices = res.voices;
    } catch (e) {
      setStatus("Cannot reach server. Is it running?");
      return;
    }
    sel.innerHTML = "";
    const addGroup = (label, list) => {
      if (!list || !list.length) return;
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
    addGroup("Custom voices", voices.custom);
    addGroup("Kokoro (fast)", voices.kokoro);
    addGroup("Qwen3 (quality)", voices.qwen3);
    sel.value = currentVoice;
    if (sel.value !== currentVoice && sel.options.length) {
      currentVoice = sel.options[0].value;
      sel.value = currentVoice;
    }
    updateDeleteVoiceBtn();
  }

  function buildOverlay() {
    overlay = document.createElement("div");
    overlay.id = "pagevoice-overlay";
    overlay.innerHTML = `
      <div class="pv-header">
        <span class="pv-title">🔊 pagevoice</span>
        <span class="pv-header-btns">
          <button id="pv-pick-head" title="Pick paragraph on page (P)">🎯</button>
          <button id="pv-nav-toggle" title="Jump to paragraph list">📑</button>
          <button id="pv-queue-btn" title="Send page & position to iPhone / Travellers Hub Queue">📱</button>
          <button id="pv-voice" title="Voice settings & cloning">🎙️</button>
          <button id="pv-close" title="Close (Esc)">✕</button>
        </span>
      </div>

      <div class="pv-controls">
        <button id="pv-prev" title="Previous paragraph ( [ )">⏮</button>
        <button id="pv-play" title="Play / Pause (Space)">▶</button>
        <button id="pv-stop" title="Stop">⏹</button>
        <button id="pv-next" title="Next paragraph ( ] )">⏭</button>
      </div>

      <div class="pv-mode-bar">
        <button id="pv-pick-pill" class="pv-pill" title="Click any text on the page to start reading from there (P)">🎯 Pick</button>
        <button id="pv-cont-pill" class="pv-pill active" title="Toggle continuous auto-advance vs single paragraph (C)">🔁 Continuous</button>
        <button id="pv-follow-pill" class="pv-pill active" title="Auto-scroll page to follow active paragraph">⇅ Follow</button>
        <button id="pv-sel-pill" class="pv-pill" title="Read currently highlighted text on page (S)">✂ Selection</button>
      </div>

      <div class="pv-row">
        <button id="pv-loc-badge" class="pv-loc-btn" title="Click to scroll to active paragraph">¶ 0 / 0</button>
        <input type="range" id="pv-scrub" min="0" max="0" step="1" value="0" title="Jump to paragraph" />
      </div>

      <div class="pv-row">
        <span>Speed</span>
        <input type="range" id="pv-speed" min="0.5" max="3" step="0.1" value="${speed}" />
        <span id="pv-speed-label">${speed.toFixed(1)}×</span>
      </div>

      <div class="pv-status" id="pv-status">Click a paragraph or tap 🎯 Pick to start.</div>

      <div class="pv-nav-panel" id="pv-nav-panel" hidden>
        <div class="pv-nav-head">
          <span id="pv-nav-count">Paragraphs (0)</span>
          <span class="pv-nav-actions">
            <button id="pv-nav-top" class="pv-mini-btn" title="Jump to first paragraph">↥ Top</button>
            <button id="pv-nav-rescan" class="pv-mini-btn" title="Re-scan page text (useful after SPA navigation)">↻ Rescan</button>
          </span>
        </div>
        <div class="pv-nav-list" id="pv-nav-list"></div>
      </div>

      <div class="pv-voice-panel" id="pv-voice-panel" hidden>
        <label>Voice
          <div class="pv-voice-row">
            <select id="pv-voice-select"></select>
            <button id="pv-voice-delete" class="pv-mini-btn danger" title="Delete selected custom voice" hidden>🗑</button>
          </div>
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
    updateModePills();
    updateLocationUI();
  }

  function wireOverlay() {
    overlay.querySelector("#pv-play").onclick = togglePlayPause;
    overlay.querySelector("#pv-stop").onclick = () => stopReading(false);
    overlay.querySelector("#pv-prev").onclick = () => step(-1);
    overlay.querySelector("#pv-next").onclick = () => step(1);
    overlay.querySelector("#pv-speed").oninput = (e) => setSpeed(parseFloat(e.target.value));
    overlay.querySelector("#pv-close").onclick = deactivate;

    overlay.querySelector("#pv-pick-head").onclick = togglePickMode;
    overlay.querySelector("#pv-pick-pill").onclick = togglePickMode;
    overlay.querySelector("#pv-cont-pill").onclick = toggleContinuousMode;
    overlay.querySelector("#pv-follow-pill").onclick = toggleFollowScroll;
    overlay.querySelector("#pv-sel-pill").onclick = readSelection;
    overlay.querySelector("#pv-queue-btn").onclick = sendToPhoneQueue;

    overlay.querySelector("#pv-loc-badge").onclick = () => {
      const node = paragraphs[currentIndex]?.node;
      if (node && node.isConnected) {
        highlight(currentIndex, { scroll: true });
      } else {
        const navPanel = overlay.querySelector("#pv-nav-panel");
        navPanel.hidden = !navPanel.hidden;
      }
    };

    const scrub = overlay.querySelector("#pv-scrub");
    scrub.oninput = (e) => {
      const idx = parseInt(e.target.value, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= paragraphs.length) return;
      currentIndex = idx;
      highlight(idx, { scroll: true });
      setStatus(`¶ ${idx + 1}/${paragraphs.length}: ${paragraphs[idx].text.slice(0, 48)}…`);
    };
    scrub.onchange = (e) => {
      const idx = parseInt(e.target.value, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= paragraphs.length) return;
      if (status === "playing" || status === "paused") {
        jumpTo(idx);
      } else {
        savePagePosition(idx);
      }
    };

    overlay.querySelector("#pv-nav-toggle").onclick = () => {
      const panel = overlay.querySelector("#pv-nav-panel");
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        if (!paragraphs.length || paragraphs.some((p) => !p.node?.isConnected)) {
          refreshParagraphsFromDom({ preserveIndex: true });
        } else {
          renderNavigator();
          renderNavigatorActive();
        }
      }
    };

    overlay.querySelector("#pv-nav-top").onclick = () => {
      if (!paragraphs.length) return;
      jumpTo(0);
    };

    overlay.querySelector("#pv-nav-rescan").onclick = () => {
      refreshParagraphsFromDom({ preserveIndex: true });
      setStatus(`Rescanned page: found ${paragraphs.length} paragraphs.`);
    };

    overlay.querySelector("#pv-voice").onclick = () => {
      const panel = overlay.querySelector("#pv-voice-panel");
      panel.hidden = !panel.hidden;
      if (!panel.hidden) refreshVoiceSelect();
    };

    overlay.querySelector("#pv-voice-select").onchange = (e) => {
      currentVoice = e.target.value;
      chrome.storage.local.set({ voice: currentVoice });
      updateDeleteVoiceBtn();
      if (status === "playing" || status === "paused") {
        jumpTo(currentIndex);
      }
    };

    overlay.querySelector("#pv-voice-delete").onclick = async () => {
      if (!currentVoice.startsWith("custom/")) return;
      const name = currentVoice.slice("custom/".length);
      if (!confirm(`Delete custom voice "${name}"?`)) return;
      const res = await send({ type: "DELETE_VOICE", name });
      if (!res?.ok) return setStatus("Delete failed: " + (res?.error || "error"));
      currentVoice = "kokoro/af_heart";
      chrome.storage.local.set({ voice: currentVoice });
      setStatus(`Deleted custom voice "${name}".`);
      await refreshVoiceSelect();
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
      if (!recording || !recording.wav) {
        setStatus("No recording ready yet — record a sample first.");
        overlay.querySelector("#pv-cv-submit").hidden = true;
        return;
      }
      const btn = overlay.querySelector("#pv-cv-submit");
      const wav = recording.wav;
      btn.disabled = true;
      try {
        const ok = await submitClone(name, text, wav);
        if (ok && overlay) {
          recording = null;
          btn.hidden = true;
          overlay.querySelector("#pv-record-btn").textContent = "🎙 Start recording";
        }
      } catch (e) {
        setStatus("Clone error: " + (e?.message || e));
      } finally {
        btn.disabled = false;
      }
    };

    // upload — explicit submit
    overlay.querySelector("#pv-ul-submit").onclick = async () => {
      const name = overlay.querySelector("#pv-ul-name").value.trim();
      const text = overlay.querySelector("#pv-ul-text").value.trim();
      const file = overlay.querySelector("#pv-ul-file").files[0];
      if (!name) return alert("Please enter a voice name.");
      if (!file) return alert("Please choose an audio file first.");
      const btn = overlay.querySelector("#pv-ul-submit");
      btn.disabled = true;
      try {
        setStatus("Processing audio…");
        const buf = await decodeAudio(await file.arrayBuffer());
        await submitClone(name, text, audioBufferToWav(buf));
      } catch (e) {
        setStatus("Audio upload error: " + (e?.message || e));
      } finally {
        btn.disabled = false;
      }
    };

    // describe
    overlay.querySelector("#pv-ds-submit").onclick = async () => {
      const name = overlay.querySelector("#pv-ds-name").value.trim();
      const instruct = overlay.querySelector("#pv-ds-instruct").value.trim();
      if (!name || !instruct) return alert("Please enter a name and a voice description.");
      const btn = overlay.querySelector("#pv-ds-submit");
      btn.disabled = true;
      try {
        setStatus("Designing voice (first use downloads the model)…");
        const res = await send({ type: "DESIGN_VOICE", name, instruct });
        if (!res?.ok) return setStatus("Error: " + (res?.error || "failed"));
        currentVoice = "custom/" + res.result.name;
        chrome.storage.local.set({ voice: currentVoice });
        setStatus(`Voice "${res.result.name}" created.`);
        await refreshVoiceSelect();
      } catch (e) {
        setStatus("Design error: " + (e?.message || e));
      } finally {
        btn.disabled = false;
      }
    };
  }

  function makeDraggable() {
    const header = overlay.querySelector(".pv-header");
    header.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return;
      const rect = overlay.getBoundingClientRect();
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
    if (!wavBuffer) {
      setStatus("No audio sample available to clone.");
      return false;
    }
    setStatus("Cloning voice (first use downloads the model)…");
    const res = await send({
      type: "CLONE_VOICE",
      name,
      audio: bytesToBase64(new Uint8Array(wavBuffer)),
      refText: text,
    });
    if (!res?.ok) {
      setStatus("Error: " + (res?.error || "failed"));
      return false;
    }
    currentVoice = "custom/" + res.result.name;
    chrome.storage.local.set({ voice: currentVoice });
    setStatus(`Voice "${res.result.name}" created.`);
    await refreshVoiceSelect();
    return true;
  }

  async function toggleRecording() {
    if (recording && recording.recorder && recording.recorder.state === "recording") {
      recording.recorder.stop();
      return;
    }
    if (recording) {
      try {
        recording.stream?.getTracks().forEach((t) => t.stop());
      } catch (_) {}
      recording = null;
    }
    if (overlay) {
      overlay.querySelector("#pv-cv-submit").hidden = true;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (!overlay || !recording || recording.recorder !== recorder) return;
        try {
          if (!chunks.length) {
            recording = null;
            overlay.querySelector("#pv-record-btn").textContent = "🎙 Start recording";
            setStatus("Recording was empty — try speaking a bit longer.");
            return;
          }
          const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
          const buf = await decodeAudio(await blob.arrayBuffer());
          if (!overlay || !recording || recording.recorder !== recorder) return;
          recording = { ...recording, wav: audioBufferToWav(buf) };
          overlay.querySelector("#pv-record-btn").textContent = "🎙 Re-record";
          overlay.querySelector("#pv-cv-submit").hidden = false;
          setStatus("Recording captured. Click 'Use this voice'.");
        } catch (e) {
          if (!overlay) return;
          recording = null;
          overlay.querySelector("#pv-record-btn").textContent = "🎙 Start recording";
          overlay.querySelector("#pv-cv-submit").hidden = true;
          setStatus("Could not decode recording: " + (e?.message || e));
        }
      };
      recording = { stream, recorder, chunks, wav: null };
      recorder.start();
      if (overlay) {
        overlay.querySelector("#pv-record-btn").textContent = "⏹ Stop recording";
      }
      setStatus("Recording… speak now.");
    } catch (e) {
      recording = null;
      setStatus("Mic error: " + (e?.message || e));
    }
  }

  // Non-destructive paragraph click-to-read (respects links, buttons, and text drag selection)
  function attachParagraphListeners() {
    paragraphs.forEach((p, i) => {
      p.node.classList.add("pagevoice-par");
      p.clickHandler = (e) => {
        if (pickMode) return; // capture-phase picker handles it
        if (e.target && e.target.closest(INTERACTIVE_SELECTOR)) return;
        const sel = window.getSelection()?.toString().trim();
        if (sel && sel.length > 0) return;
        jumpTo(i);
      };
      p.node.addEventListener("click", p.clickHandler);
    });
  }

  function detachParagraphListeners() {
    paragraphs.forEach((p) => {
      p.node?.classList?.remove("pagevoice-par", "pagevoice-active");
      if (p.clickHandler) {
        p.node?.removeEventListener("click", p.clickHandler);
        p.clickHandler = null;
      }
    });
  }

  // ---------- keyboard ----------
  function onKeydown(e) {
    if (!overlay) return;
    const t = e.target;
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    if (e.key === "Escape") {
      if (pickMode) {
        exitPickMode();
      } else {
        deactivate();
      }
      return;
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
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
    } else if (e.key === "p" || e.key === "P") {
      togglePickMode();
    } else if (e.key === "c" || e.key === "C") {
      toggleContinuousMode();
    } else if (e.key === "s" || e.key === "S") {
      readSelection();
    }
  }

  // ---------- lifecycle ----------
  async function activate() {
    const stored = await chrome.storage.local.get(DEFAULTS);
    speed = stored.speed || 1.0;
    currentVoice = stored.voice || "kokoro/af_heart";
    continuousMode = stored.continuousMode !== false;
    followScroll = stored.followScroll !== false;

    if (!overlay) buildOverlay();
    if (!keydownAttached) {
      document.addEventListener("keydown", onKeydown);
      keydownAttached = true;
    }

    detachParagraphListeners();
    clearHighlight();
    paragraphs = await extractWithRetry();
    if (!paragraphs.length) {
      updateLocationUI();
      setStatus("No auto paragraphs found — tap 🎯 Pick or highlight text + ✂ Selection.");
      await refreshVoiceSelect();
      return;
    }

    const savedPos = await loadPagePosition();
    currentIndex = savedPos > 0 && savedPos < paragraphs.length ? savedPos : 0;
    attachParagraphListeners();
    setSpeed(speed);
    updateModePills();
    updateLocationUI();
    renderNavigator();
    if (currentIndex > 0) {
      highlight(currentIndex, { scroll: false });
      setStatus(
        `Found ${paragraphs.length} paragraphs · Resume ¶ ${currentIndex + 1} (▶) or 🎯 Pick any.`
      );
    } else {
      setStatus(`Found ${paragraphs.length} paragraphs. Click any or tap 🎯 Pick.`);
    }
    await refreshVoiceSelect();
  }

  function deactivate() {
    exitPickMode();
    if (pickTip) {
      pickTip.remove();
      pickTip = null;
    }
    status = "idle";
    readingSelection = false;
    prefetchToken++;
    audio.pause();
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
    audio.removeAttribute("src");
    resetCache();
    const activeRecording = recording;
    recording = null;
    if (activeRecording) {
      try {
        if (activeRecording.recorder?.state === "recording") {
          activeRecording.recorder.stop();
        }
      } catch (_) {}
      try {
        activeRecording.stream?.getTracks().forEach((t) => t.stop());
      } catch (_) {}
    }
    detachParagraphListeners();
    clearHighlight();
    if (overlay) overlay.remove();
    overlay = null;
    if (keydownAttached) {
      document.removeEventListener("keydown", onKeydown);
      keydownAttached = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "PING") {
      sendResponse({ ok: true, active: Boolean(overlay) });
      return false;
    }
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
})();
