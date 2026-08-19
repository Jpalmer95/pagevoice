// pagevoice popup — activate/deactivate the reader on the current tab.

const DEFAULT_SERVER = "http://127.0.0.1:8000";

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

async function checkHealth() {
  const res = await chrome.runtime.sendMessage({ type: "HEALTH" });
  if (res.ok && res.health) {
    const h = res.health;
    setStatus(`Server online — GPU: ${h.gpu || "cpu"}`, "ok");
    $("enable").disabled = false;
  } else {
    setStatus("Server offline. Start it with server/run.sh", "err");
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
    await chrome.runtime.sendMessage({ type: "SET_SERVER", server: e.target.value.trim() || DEFAULT_SERVER });
    checkHealth();
  };

  // reflect current tab state via content script presence
  const tab = await getActiveTab();
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "PING" });
    // no error means content script is present -> show disable
    $("enable").hidden = true;
    $("disable").hidden = false;
  } catch (_) {
    // content script not injected yet
  }

  checkHealth();
});
