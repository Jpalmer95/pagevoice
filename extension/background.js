// pagevoice background service worker.
// All server communication happens here (extension origin, no CORS/CSP issues).

const DEFAULT_SERVER = "http://127.0.0.1:8000";

async function getServer() {
  const { server } = await chrome.storage.local.get({ server: DEFAULT_SERVER });
  return server;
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
  const server = await getServer();
  const res = await fetch(`${server}/synthesize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice, prefetch }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`synthesize failed (${res.status}): ${detail}`);
  }
  return bufToDataUrl(await res.arrayBuffer(), "audio/wav");
}

async function getVoices() {
  const server = await getServer();
  const res = await fetch(`${server}/voices`);
  if (!res.ok) throw new Error(`voices failed (${res.status})`);
  return res.json();
}

async function health() {
  try {
    const server = await getServer();
    const res = await fetch(`${server}/health`, { signal: AbortSignal.timeout(2500) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function cloneVoice(name, audioBase64, refText) {
  const server = await getServer();
  const fd = new FormData();
  fd.append("name", name);
  fd.append("audio", new Blob([base64ToBytes(audioBase64)], { type: "audio/wav" }), `${name}.wav`);
  fd.append("ref_text", refText || "");
  const res = await fetch(`${server}/voices/clone`, { method: "POST", body: fd });
  if (!res.ok) throw new Error(`clone failed (${res.status})`);
  return res.json();
}

async function designVoice(name, instruct) {
  const server = await getServer();
  const res = await fetch(`${server}/voices/design`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, instruct }),
  });
  if (!res.ok) throw new Error(`design failed (${res.status})`);
  return res.json();
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "SYNTH":
          return { ok: true, dataUrl: await synth(msg.text, msg.voice, msg.prefetch) };
        case "VOICES":
          return { ok: true, voices: await getVoices() };
        case "HEALTH":
          return { ok: true, health: await health() };
        case "CLONE_VOICE":
          return { ok: true, result: await cloneVoice(msg.name, msg.audio, msg.refText) };
        case "DESIGN_VOICE":
          return { ok: true, result: await designVoice(msg.name, msg.instruct) };
        case "SET_SERVER":
          await chrome.storage.local.set({ server: msg.server });
          return { ok: true };
        default:
          return { ok: false, error: `unknown message type: ${msg.type}` };
      }
    } catch (e) {
      return { ok: false, error: e.message };
    }
  })().then(sendResponse);
  return true; // keep channel open for async response
});
