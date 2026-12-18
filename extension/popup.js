// pagevoice popup — activate/deactivate the reader on the current tab.

const DEFAULT_SERVER = "http://127.0.0.1:8765";

const $ = (id) => document.getElementById(id);

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function setStatus(text, kind) {
  const el = $("status");
  el.textContent = text;
  el.className = "status" + (kind ? " " + kind : "");
}

function formatEndpoint(serverUrl) {
  try {
    const u = new URL(serverUrl);
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
      return u.host;
    }
    return u.port ? `:${u.port}` : "";
  } catch {
    return "";
  }
}

async function checkHealth() {
  const res = await chrome.runtime.sendMessage({ type: "HEALTH" });
  if (res.ok && res.health) {
    const h = res.health;
    if (res.server) {
      $("server").value = res.server;
    }
    const suffix = res.server ? ` (${formatEndpoint(res.server)})` : "";
    setStatus(`Server online${suffix} — GPU: ${h.gpu || "cpu"}`, "ok");
    $("enable").disabled = false;
  } else {
    setStatus("Server offline. Run 'pagevoice start' or start PageVoice in Travellers Hub.", "err");
    $("enable").disabled = true;
  }
}

async function enable() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) return setStatus("No active tab.", "err");
  try {
    await chrome.scripting.insertCSS({
      target: { tabId: tab.id },
      files: ["overlay.css"],
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"],
    });
    await chrome.tabs.sendMessage(tab.id, { type: "ACTIVATE" });
  } catch (e) {
    setStatus("Error: " + e.message, "err");
    return;
  }
  window.close();
}

async function disable() {
  const tab = await getActiveTab();
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "DEACTIVATE" });
  } catch (_) {}
  window.close();
}

document.addEventListener("DOMContentLoaded", async () => {
  const { server } = await chrome.storage.local.get({ server: DEFAULT_SERVER });
  $("server").value = server;

  $("enable").onclick = enable;
  $("disable").onclick = disable;

  $("server").onchange = async (e) => {
    const next = e.target.value.trim() || DEFAULT_SERVER;
    const res = await chrome.runtime.sendMessage({ type: "SET_SERVER", server: next });
    if (res?.server) $("server").value = res.server;
    checkHealth();
  };

  // Reflect current tab state via explicit active response from content script
  const tab = await getActiveTab();
  try {
    const ping = await chrome.tabs.sendMessage(tab.id, { type: "PING" });
    if (ping?.active) {
      $("enable").hidden = true;
      $("disable").hidden = false;
    }
  } catch (_) {
    // content script not injected yet
  }

  checkHealth();
});
