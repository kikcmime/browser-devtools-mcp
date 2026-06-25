// ─── Capture console errors & network meta (no response bodies) ───
(function () {
  // ─── Console errors ───
  window.__kinsightErrors = window.__kinsightErrors || [];

  const originalConsole = {
    error: console.error,
    warn: console.warn,
  };

  function captureError(level, args) {
    const text = args
      .map((a) => {
        try { return typeof a === "object" ? JSON.stringify(a) : String(a); }
        catch { return String(a); }
      })
      .join(" ");

    let stack = null;
    try { throw new Error(); } catch (e) {
      stack = e.stack?.split("\n").slice(2, 7).map(s => s.trim()).join(" | ");
    }

    window.__kinsightErrors.push({ level, text, stack, timestamp: Date.now() });
    if (window.__kinsightErrors.length > 200) {
      window.__kinsightErrors = window.__kinsightErrors.slice(-200);
    }

    try {
      chrome.runtime.sendMessage({ type: "console_log", level, text, stack, timestamp: Date.now() });
    } catch {}
  }

  console.error = function (...args) { captureError("error", args); originalConsole.error.apply(console, args); };
  console.warn = function (...args) { captureError("warning", args); originalConsole.warn.apply(console, args); };

  window.addEventListener("error", (event) => {
    window.__kinsightErrors.push({
      level: "error",
      text: `${event.message} at ${event.filename}:${event.lineno}`,
      stack: event.error?.stack?.split("\n").slice(0, 5).map(s => s.trim()).join(" | "),
      timestamp: Date.now(),
    });
    try {
      chrome.runtime.sendMessage({
        type: "console_log", level: "error",
        text: `${event.message} at ${event.filename}:${event.lineno}`,
        timestamp: Date.now(),
      });
    } catch {}
  });

  window.addEventListener("unhandledrejection", (event) => {
    window.__kinsightErrors.push({
      level: "error",
      text: `Unhandled rejection: ${event.reason}`,
      timestamp: Date.now(),
    });
    try {
      chrome.runtime.sendMessage({
        type: "console_log", level: "error",
        text: `Unhandled rejection: ${event.reason}`,
        timestamp: Date.now(),
      });
    } catch {}
  });

  // ─── Network meta only (no response bodies) ───
  window.__kinsightNetwork = window.__kinsightNetwork || [];

  // Intercept fetch - only record meta + request body
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
    const method = args[1]?.method || "GET";
    const reqBody = args[1]?.body;
    let reqBodyStr = null;
    try { reqBodyStr = reqBody ? (typeof reqBody === "string" ? reqBody : JSON.stringify(reqBody)) : null; } catch {}

    const response = await origFetch.apply(this, args);

    try {
      window.__kinsightNetwork.push({
        url, method,
        reqBody: reqBodyStr,
        status: response.status,
        type: "fetch",
        timestamp: Date.now(),
      });
      if (window.__kinsightNetwork.length > 500) {
        window.__kinsightNetwork = window.__kinsightNetwork.slice(-500);
      }
    } catch {}

    return response;
  };

  // Intercept XHR - only record meta + request body
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__kinsightMethod = method;
    this.__kinsightUrl = url;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    this.__kinsightReqBody = null;
    try { this.__kinsightReqBody = body ? (typeof body === "string" ? body : JSON.stringify(body)) : null; } catch {}

    this.addEventListener("load", function () {
      try {
        window.__kinsightNetwork.push({
          url: this.__kinsightUrl,
          method: this.__kinsightMethod,
          reqBody: this.__kinsightReqBody,
          status: this.status,
          type: "xhr",
          timestamp: Date.now(),
        });
        if (window.__kinsightNetwork.length > 500) {
          window.__kinsightNetwork = window.__kinsightNetwork.slice(-500);
        }
      } catch {}
    });
    return origSend.apply(this, arguments);
  };
})();
