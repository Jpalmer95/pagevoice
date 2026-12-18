// pagevoice background service worker.
// All server communication happens here (extension origin, no CORS/CSP issues).
// Supports dedicated local port 8765 (auto-discovery 8765-8775) as well as
// remote Tailscale HTTPS servers (e.g. https://your-host.tailnet.ts.net:8765
// or https://your-host.tailnet.ts.net/api/pagevoice).

const DEFAULT_PORT = 8765;
const PROBE_PORTS = [8765, 8766, 8767, 8768, 8769, 8770, 8771, 8772, 8773, 8774, 8775];
const DEFAULT_SERVER = `http://127.0.0.1:${DEFAULT_PORT}`;

function normalizeServer(url) {
  const clean = (url || "").trim().replace(/\/+$/, "");
  return clean || DEFAULT_SERVER;
}

function isLocalServerUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost";
  } catch {
    return true;
  }
}

async function getServer() {
  const { server } = await chrome.storage.local.get({ server: DEFAULT_SERVER });
  return normalizeServer(server);
}

function isPageVoiceHealth(data) {
  if (!data || typeof data !== "object") return false;
  // Direct PageVoice /health response
  if (
    data.status === "ok" &&
    (data.service === "pagevoice" ||
      ("kokoro_loaded" in data && "qwen_loaded" in data))
  ) {
    return true;
  }
  // Travellers Hub proxy /api/pagevoice/health wrapper
  if (data.online && data.health && isPageVoiceHealth(data.health)) {
    return true;
  }
  return false;
}

function unwrapHealth(data) {
  if (data && data.online && data.health) return data.health;
  return data;
}

async function probeHealth(baseUrl, timeoutMs = 1500) {
  try {
    const clean = normalizeServer(baseUrl);
    const res = await fetch(`${clean}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return isPageVoiceHealth(data) ? { server: clean, health: unwrapHealth(data) } : null;
  } catch {
    return null;
  }
}

async function discoverServer() {
  const stored = await getServer();
  const current = await probeHealth(stored, isLocalServerUrl(stored) ? 1200 : 2500);
  if (current) return current;

  // Don't clobber an explicit remote Tailscale server URL with localhost probes
  if (!isLocalServerUrl(stored)) {
    return null;
  }

  const candidates = PROBE_PORTS.map((p) => `http://127.0.0.1:${p}`).filter(
    (u) => u !== stored
  );
  const results = await Promise.all(candidates.map((u) => probeHealth(u, 900)));
  const found = results.find(Boolean) || null;
  if (found && found.server !== stored) {
    await chrome.storage.local.set({ server: found.server });
  }
  return found;
}

async function withServerRetry(requestFn) {
  const server = await getServer();
  try {
    return await requestFn(server);
  } catch (err) {
    const isNetworkOrWrongApp =
      err instanceof TypeError || /\(404\)/.test(err?.message || "");
    if (!isNetworkOrWrongApp || !isLocalServerUrl(server)) throw err;

    const found = await discoverServer();
    if (found && found.server !== server) {
      return await requestFn(found.server);
    }
    throw err;
  }
}

function bufToDataUrl(buf, mime) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(bin)}`;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function synth(text, voice, prefetch = false) {
  return withServerRetry(async (server) => {
    const res = await fetch(`${server}/synthesize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice, prefetch }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`synthesize failed (${res.status}): ${detail}`);
    }
    const mime = res.headers.get("content-type") || "audio/wav";
    return bufToDataUrl(await res.arrayBuffer(), mime);
  });
}

async function getVoices() {
  return withServerRetry(async (server) => {
    const res = await fetch(`${server}/voices`);
    if (!res.ok) throw new Error(`voices failed (${res.status})`);
    return res.json();
  });
}

async function health() {
  return discoverServer();
}

async function cloneVoice(name, audioBase64, refText) {
  return withServerRetry(async (server) => {
    const fd = new FormData();
    fd.append("name", name);
    fd.append(
      "audio",
      new Blob([base64ToBytes(audioBase64)], { type: "audio/wav" }),
      `${name}.wav`
    );
    fd.append("ref_text", refText || "");
    const res = await fetch(`${server}/voices/clone`, { method: "POST", body: fd });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`clone failed (${res.status}): ${detail}`);
    }
    return res.json();
  });
}

async function designVoice(name, instruct) {
  return withServerRetry(async (server) => {
    const res = await fetch(`${server}/voices/design`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, instruct }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`design failed (${res.status}): ${detail}`);
    }
    return res.json();
  });
}

async function deleteVoice(name) {
  return withServerRetry(async (server) => {
    const res = await fetch(`${server}/voices/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`delete failed (${res.status}): ${detail}`);
    }
    return res.json();
  });
}

async function saveLibraryItem(payload) {
  return withServerRetry(async (server) => {
    const res = await fetch(`${server}/library`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`save failed (${res.status}): ${detail}`);
    }
    return res.json();
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "SYNTH":
          return { ok: true, dataUrl: await synth(msg.text, msg.voice, msg.prefetch) };
        case "VOICES":
          return { ok: true, voices: await getVoices() };
        case "HEALTH": {
          const found = await health();
          return {
            ok: true,
            health: found ? found.health : null,
            server: found ? found.server : await getServer(),
          };
        }
        case "CLONE_VOICE":
          return { ok: true, result: await cloneVoice(msg.name, msg.audio, msg.refText) };
        case "DESIGN_VOICE":
          return { ok: true, result: await designVoice(msg.name, msg.instruct) };
        case "DELETE_VOICE":
          return { ok: true, result: await deleteVoice(msg.name) };
        case "SAVE_LIBRARY":
          return { ok: true, result: await saveLibraryItem(msg.payload) };
        case "SET_SERVER": {
          const clean = normalizeServer(msg.server);
          await chrome.storage.local.set({ server: clean });
          return { ok: true, server: clean };
        }
        default:
          return { ok: false, error: `unknown message type: ${msg.type}` };
      }
    } catch (e) {
      return { ok: false, error: e.message };
    }
  })().then(sendResponse);
  return true; // keep channel open for async response
});
