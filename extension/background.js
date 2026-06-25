// ─── Minimal background: receives console messages from content script ───
// MCP Server connects to Chrome via CDP (port 9222), no WebSocket needed
// This extension just injects content.js to capture console errors on the page

const consoleCache = {};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "get_status") {
    sendResponse({ connected: true });
    return true;
  }

  const tabId = sender.tab?.id;
  if (!tabId) return;

  if (msg.type === "console_log") {
    if (!consoleCache[tabId]) consoleCache[tabId] = [];
    consoleCache[tabId].push({
      level: msg.level,
      text: msg.text,
      timestamp: msg.timestamp,
      stack: msg.stack,
    });
    if (consoleCache[tabId].length > 200) {
      consoleCache[tabId] = consoleCache[tabId].slice(-200);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  delete consoleCache[tabId];
});
