#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import http from "http";
import WebSocket from "ws";
import fs from "fs";
import path from "path";
import os from "os";

const server = new McpServer({
  name: "browser-devtools",
  version: "0.9.0",
});

const CDP_PORT = parseInt(process.env.CDP_PORT || "9222");

// ─── CDP helpers ───
async function cdpGet(path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:${CDP_PORT}${path}`, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try { resolve(JSON.parse(data)); } catch { reject(new Error(data)); }
      });
    }).on("error", reject);
  });
}

type CdpConnection = {
  ws: WebSocket;
  nextId: number;
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
  events: ((method: string, params: any) => void)[];
};

const connections = new Map<string, CdpConnection>();

async function cdpConnect(wsUrl: string): Promise<CdpConnection> {
  if (connections.has(wsUrl)) return connections.get(wsUrl)!;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const conn: CdpConnection = { ws, nextId: 1, pending: new Map(), events: [] };

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && conn.pending.has(msg.id)) {
        const { resolve, reject, timer } = conn.pending.get(msg.id)!;
        clearTimeout(timer);
        conn.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
      if (msg.method) {
        for (const handler of conn.events) {
          try { handler(msg.method, msg.params); } catch {}
        }
      }
    });

    ws.on("error", (err) => { reject(err); });
    ws.on("close", () => {
      connections.delete(wsUrl);
      monitoredTabs.delete(wsUrl);
      requestStore.delete(wsUrl);
      consoleBuffers.delete(wsUrl);
    });

    ws.on("open", () => {
      connections.set(wsUrl, conn);
      resolve(conn);
    });

    setTimeout(() => reject(new Error("CDP connect timeout")), 5000);
  });
}

async function cdpSend(wsUrl: string, method: string, params: any = {}): Promise<any> {
  const conn = await cdpConnect(wsUrl);
  return new Promise((resolve, reject) => {
    const id = conn.nextId++;
    const timer = setTimeout(() => {
      conn.pending.delete(id);
      reject(new Error("CDP timeout"));
    }, 8000);
    conn.pending.set(id, { resolve, reject, timer });
    conn.ws.send(JSON.stringify({ id, method, params }));
  });
}

function cdpOnEvent(wsUrl: string, handler: (method: string, params: any) => void): void {
  const conn = connections.get(wsUrl);
  if (conn) conn.events.push(handler);
}

function removeCdpEventHandler(wsUrl: string, handler: (method: string, params: any) => void): void {
  const conn = connections.get(wsUrl);
  if (conn) {
    const idx = conn.events.indexOf(handler);
    if (idx > -1) conn.events.splice(idx, 1);
  }
}

// ─── Temp files for large responses ───
const TMP_DIR = path.join(os.tmpdir(), "kinsight-devtools");
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

// ─── Injected script (document_start) — console capture + SSE/fetch interception ───
const INJECT_SCRIPT = `(function(){
  if(window.__kinsight_installed__)return;
  window.__kinsight_installed__=true;
  window.__kinsight_logs__=[];
  window.__kinsight_responses__={};
  window.__kinsight_sse_data__={};

  // ── Console capture ──
  var orig={};
  ['log','warn','error','info','debug'].forEach(function(level){
    orig[level]=console[level];
    console[level]=function(){
      var args=[].slice.call(arguments);
      orig[level].apply(console,args);
      try{
        var mappedLevel=level==='warn'?'warning':level;
        window.__kinsight_logs__.push({
          level:mappedLevel,
          text:args.map(function(a){
            if(a===null)return'null';
            if(a===undefined)return'undefined';
            if(typeof a==='object')try{return JSON.stringify(a);}catch(e){return String(a);}
            return String(a);
          }).join(' '),
          timestamp:Date.now()
        });
        if(window.__kinsight_logs__.length>500)window.__kinsight_logs__=window.__kinsight_logs__.slice(-500);
      }catch(e){}
    };
  });
  window.addEventListener('error',function(e){
    window.__kinsight_logs__.push({level:'error',text:e.message+' at '+e.filename+':'+e.lineno,timestamp:Date.now()});
  });
  window.addEventListener('unhandledrejection',function(e){
    window.__kinsight_logs__.push({level:'error',text:'Unhandled Promise: '+(e.reason&&e.reason.stack||String(e.reason)),timestamp:Date.now()});
  });

  // ── Fetch interception (all requests, captures request + response) ──
  var origFetch=window.fetch;
  window.fetch=function(){
    var args=[].slice.call(arguments);
    var reqUrl=(typeof args[0]==='string'?args[0]:args[0]&&args[0].url)||'';
    var opts=args[1]||{};
    if(args[0]&&typeof args[0]==='object'){opts=Object.assign({},args[0],opts);}
    var reqMethod=opts.method||'GET';
    var reqHeaders={};
    if(opts.headers){
      if(opts.headers instanceof Headers){opts.headers.forEach(function(v,k){reqHeaders[k]=v;});}
      else if(typeof opts.headers==='object'){for(var h in opts.headers)reqHeaders[h]=String(opts.headers[h]);}
    }
    var reqBody=null;
    if(opts.body){try{reqBody=typeof opts.body==='string'?opts.body:JSON.stringify(opts.body);}catch(e){reqBody='[non-serializable body]';}}
    var rid='f-'+Date.now()+'-'+Math.random().toString(36).slice(2,6);
    var entry={url:reqUrl,method:reqMethod,requestHeaders:reqHeaders,requestBody:reqBody,responseBody:null,status:null,contentType:null,timestamp:Date.now(),type:'fetch'};
    window.__kinsight_responses__[rid]=entry;
    var keys=Object.keys(window.__kinsight_responses__);
    if(keys.length>200){var oldest=keys.sort(function(a,b){return window.__kinsight_responses__[a].timestamp-window.__kinsight_responses__[b].timestamp;});for(var i=0;i<oldest.length-200;i++)delete window.__kinsight_responses__[oldest[i]];}
    return origFetch.apply(this,args).then(function(resp){
      var ct=resp.headers.get('content-type')||'';
      entry.status=resp.status;
      entry.contentType=ct;
      var cloned=resp.clone();
      (async function(){
        try{
          var text=await cloned.text();
          entry.responseBody=text;
          if(text.length>2000000)entry.responseBody='[truncated]'+text.slice(-500000);
        }catch(e){}
      })();
      if(ct.indexOf('text/event-stream')>-1||ct.indexOf('stream')>-1){
        var sid='sse-'+Date.now();
        var sseData={url:reqUrl,contentType:ct,chunks:[],fullText:'',startedAt:Date.now(),endedAt:null,requestHeaders:reqHeaders,requestBody:reqBody};
        window.__kinsight_sse_data__[sid]=sseData;
        var reader=resp.clone().body.getReader();
        var decoder=new TextDecoder();
        (function pump(){
          reader.read().then(function(result){
            if(result.done){sseData.endedAt=Date.now();return;}
            var chunk=decoder.decode(result.value,{stream:true});
            sseData.fullText+=chunk;
            sseData.chunks.push(chunk);
            sseData.chunks=sseData.chunks.slice(-50);
            if(sseData.fullText.length>2000000)sseData.fullText='[truncated]'+sseData.fullText.slice(-500000);
            pump();
          }).catch(function(){sseData.endedAt=Date.now();});
        })();
      }
      return resp;
    });
  };

  // ── XHR interception ──
  var origOpen=XMLHttpRequest.prototype.open;
  var origSend=XMLHttpRequest.prototype.send;
  var origSetReqHeader=XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open=function(method,url){
    this.__kinsight_method=method;
    this.__kinsight_url=url;
    this.__kinsight_headers={};
    return origOpen.apply(this,arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader=function(name,value){
    this.__kinsight_headers[name]=value;
    return origSetReqHeader.apply(this,arguments);
  };
  XMLHttpRequest.prototype.send=function(body){
    var xhr=this;
    var rid='x-'+Date.now()+'-'+Math.random().toString(36).slice(2,6);
    var reqBody=null;
    if(body!==undefined&&body!==null){try{reqBody=typeof body==='string'?body:JSON.stringify(body);}catch(e){reqBody='[non-serializable body]';}}
    var entry={url:xhr.__kinsight_url,method:xhr.__kinsight_method,requestHeaders:xhr.__kinsight_headers,requestBody:reqBody,responseBody:null,status:null,contentType:null,timestamp:Date.now(),type:'xhr'};
    window.__kinsight_responses__[rid]=entry;
    var keys=Object.keys(window.__kinsight_responses__);
    if(keys.length>200){var oldest=keys.sort(function(a,b){return window.__kinsight_responses__[a].timestamp-window.__kinsight_responses__[b].timestamp;});for(var i=0;i<oldest.length-200;i++)delete window.__kinsight_responses__[oldest[i]];}
    this.addEventListener('load',function(){
      try{
        var ct=xhr.getResponseHeader('content-type')||'';
        entry.status=xhr.status;
        entry.contentType=ct;
        entry.responseBody=xhr.responseText;
        if(xhr.responseText&&xhr.responseText.length>2000000)entry.responseBody='[truncated]'+xhr.responseText.slice(-500000);
      }catch(e){}
    });
    return origSend.apply(this,arguments);
  };

  // ── EventSource interception ──
  var origES=window.EventSource;
  if(origES){
    window.EventSource=function(url,opts){
      var sid='es-'+Date.now();
      var data={url:url,contentType:'text/event-stream',chunks:[],fullText:'',startedAt:Date.now(),endedAt:null};
      window.__kinsight_sse_data__[sid]=data;
      var es=new origES(url,opts);
      var origAdd=es.addEventListener;
      es.addEventListener=function(type,handler){
        return origAdd.call(this,type,function(e){
          try{
            var chunk='event:'+type+'\\ndata:'+e.data+'\\n\\n';
            data.chunks.push(chunk);
            data.fullText+=chunk;
            data.chunks=data.chunks.slice(-50);
            if(data.fullText.length>2000000)data.fullText='[truncated]'+data.fullText.slice(-500000);
          }catch(err){}
          return handler.call(this,e);
        });
      };
      es.onmessage=es.onmessage;
      var origOnMsg=Object.getOwnPropertyDescriptor(EventSource.prototype,'onmessage');
      if(origOnMsg&&origOnMsg.set){
        var _superOnMsgSet=origOnMsg.set;
        Object.defineProperty(es,'onmessage',{
          set:function(fn){
            _superOnMsgSet.call(this,function(e){
              try{
                var chunk='event:message\\ndata:'+e.data+'\\n\\n';
                data.chunks.push(chunk);
                data.fullText+=chunk;
                data.chunks=data.chunks.slice(-50);
                if(data.fullText.length>2000000)data.fullText='[truncated]'+data.fullText.slice(-500000);
              }catch(err){}
              fn.call(this,e);
            });
          },
          get:origOnMsg.get
        });
      }
      return es;
    };
    window.EventSource.prototype=origES.prototype;
    window.EventSource.CONNECTING=origES.CONNECTING;
    window.EventSource.OPEN=origES.OPEN;
    window.EventSource.CLOSED=origES.CLOSED;
  }
})();`;

// ─── Request store (lightweight meta only, no response bodies) ───
interface RequestInfo {
  requestId: string;
  url: string;
  method: string;
  type: string;
  status?: number;
  hasBody?: boolean;
  error?: boolean;
  timestamp: number;
}

const requestStore = new Map<string, RequestInfo[]>();
const consoleBuffers = new Map<string, any[]>();
const monitoredTabs = new Set<string>();

function getRequestStore(wsUrl: string): RequestInfo[] {
  if (!requestStore.has(wsUrl)) requestStore.set(wsUrl, []);
  return requestStore.get(wsUrl)!;
}

function getConsoleBuffer(wsUrl: string): any[] {
  if (!consoleBuffers.has(wsUrl)) consoleBuffers.set(wsUrl, []);
  return consoleBuffers.get(wsUrl)!;
}

async function startMonitoring(wsUrl: string) {
  if (monitoredTabs.has(wsUrl)) return;
  monitoredTabs.add(wsUrl);

  const store = getRequestStore(wsUrl);
  const consoleBuffer: any[] = [];

  const handler = (method: string, params: any) => {
    if (method === "Network.requestWillBeSent") {
      store.push({
        requestId: params.requestId,
        url: params.request.url,
        method: params.request.method,
        type: params.type || "other",
        timestamp: Date.now(),
      });
      if (store.length > 1000) requestStore.set(wsUrl, store.slice(-1000));
    }
    if (method === "Network.responseReceived") {
      const req = store.find((r) => r.requestId === params.requestId);
      if (req) {
        req.status = params.response.status;
        req.hasBody = true;
      }
    }
    if (method === "Network.loadingFailed") {
      const req = store.find((r) => r.requestId === params.requestId);
      if (req) req.error = true;
    }

    if (method === "Runtime.consoleAPICalled") {
      const text = (params.args || []).map((a: any) => a.value ?? a.description ?? "").join(" ");
      consoleBuffer.push({ level: params.type, text, timestamp: Date.now() });
    }
    if (method === "Runtime.exceptionThrown") {
      const text = params.exceptionDetails?.text || "Exception";
      const desc = params.exceptionDetails?.exception?.description || "";
      consoleBuffer.push({ level: "error", text: text + (desc ? "\n" + desc : ""), timestamp: Date.now() });
    }
    if (method === "Log.entryAdded") {
      const entry = params.entry;
      consoleBuffer.push({ level: entry.level, text: entry.text, url: entry.url, line: entry.lineNumber, timestamp: Date.now() });
    }

    // On main frame navigation: clear buffers and re-enable
    if (method === "Page.frameNavigated" && params.frame?.parentId === undefined) {
      consoleBuffer.length = 0;
      store.length = 0;
      setTimeout(async () => {
        try { await cdpSend(wsUrl, "Runtime.enable", {}); } catch {}
        try { await cdpSend(wsUrl, "Log.enable", {}); } catch {}
      }, 500);
    }
  };

  cdpOnEvent(wsUrl, handler);

  await cdpSend(wsUrl, "Network.enable", {});
  await cdpSend(wsUrl, "Runtime.enable", {});
  try { await cdpSend(wsUrl, "Log.enable", {}); } catch {}
  try { await cdpSend(wsUrl, "Page.enable", {}); } catch {}

  // Inject capture script — persists across navigations
  try {
    await cdpSend(wsUrl, "Page.addScriptToEvaluateOnNewDocument", {
      source: INJECT_SCRIPT
    });
  } catch {}
  // Also inject on the current page right now
  try {
    await cdpSend(wsUrl, "Runtime.evaluate", {
      expression: INJECT_SCRIPT,
      returnByValue: true
    });
  } catch {}

  consoleBuffers.set(wsUrl, consoleBuffer);
}

// ─── Resolve target ───
async function resolveTarget(tabId?: string) {
  const targets = await cdpGet("/json");
  const pages = targets.filter((t: any) => t.type === "page");
  if (tabId) return pages.find((t: any) => t.id === tabId);
  return pages.find((t: any) => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)/.test(t.url)) || pages[0];
}

// ─── list_tabs ───
server.tool("list_tabs", {}, async () => {
  try {
    const targets = await cdpGet("/json");
    const pages = targets.filter((t: any) => t.type === "page");
    for (const page of pages) startMonitoring(page.webSocketDebuggerUrl).catch(() => {});
    return {
      content: [{
        type: "text" as const,
        text: pages.map((t: any, i: number) =>
          `[${i}] id=${t.id} | ${/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)/.test(t.url) ? "🔧 " : ""}${t.title} | ${t.url}`
        ).join("\n"),
      }],
    };
  } catch (err: any) {
    return { content: [{ type: "text" as const, text: `Error: Cannot connect to Chrome DevTools. Run "chrome" or "edge" command to launch browser with debugging enabled.` }] };
  }
});

// ─── get_console_logs ───
// Returns buffered console logs from CDP events + injected script capture
server.tool(
  "get_console_logs",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    level: z.enum(["error", "warning", "log", "all"]).optional().describe("Filter level: error/warning/log/all (default: all)"),
  },
  async ({ tabId, level = "all" }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };

      await startMonitoring(target.webSocketDebuggerUrl);

      // 1. Get CDP event buffer
      const cdpBuffer = getConsoleBuffer(target.webSocketDebuggerUrl);

      // 2. Get logs from injected console capture script
      let injectedLogs: any[] = [];
      try {
        const result = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
          expression: "JSON.stringify(window.__kinsight_logs__ || [])",
          returnByValue: true,
        });
        if (result?.result?.value) {
          injectedLogs = JSON.parse(result.result.value);
        }
      } catch {}

      // 3. Merge and dedupe by text prefix
      const seen = new Set<string>();
      const all = [...cdpBuffer, ...injectedLogs].filter((l: any) => {
        const key = l.text.slice(0, 200);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      // 4. Filter by level
      let filtered = all;
      if (level === "error") {
        filtered = all.filter((l: any) => l.level === "error");
      } else if (level === "warning") {
        filtered = all.filter((l: any) => l.level === "warning");
      } else if (level === "log") {
        filtered = all.filter((l: any) => l.level === "log" || l.level === "info" || l.level === "debug" || l.level === "verbose");
      }

      return { content: [{ type: "text" as const, text: filtered.length === 0 ? `No ${level === "all" ? "" : level + " "}logs found.` : JSON.stringify(filtered.slice(-100), null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── get_network_requests ───
server.tool(
  "get_network_requests",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    filterStatus: z.number().optional().describe("Filter by status code group, e.g. 4 or 5"),
    urlContains: z.string().optional().describe("Filter by URL substring"),
    action: z.string().optional().describe("Filter by Action parameter value, e.g. DescribeUsers"),
  },
  async ({ tabId, filterStatus, urlContains, action }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };

      await startMonitoring(target.webSocketDebuggerUrl);
      const cdpRequests = getRequestStore(target.webSocketDebuggerUrl);

      // Also read historical requests from Performance API
      const histResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
        expression: `
          (performance.getEntriesByType('resource') || [])
            .filter(e => e.initiatorType === 'xmlhttprequest' || e.initiatorType === 'fetch')
            .map(e => ({ url: e.name, initiatorType: e.initiatorType, responseStatus: e.responseStatus || null }))
        `,
        returnByValue: true,
      });
      const historical = histResult?.result?.value || [];

      // Merge and dedupe
      const urlSet = new Set<string>();
      const merged: any[] = [];
      for (const r of cdpRequests) {
        if (!urlSet.has(r.url)) {
          urlSet.add(r.url);
          merged.push({ url: r.url, method: r.method, status: r.status, type: r.type, hasBody: r.hasBody, error: r.error });
        }
      }
      for (const r of historical) {
        if (!urlSet.has(r.url)) {
          urlSet.add(r.url);
          merged.push({ url: r.url, method: r.initiatorType === "xmlhttprequest" ? "POST" : r.initiatorType.toUpperCase(), status: r.responseStatus, type: r.initiatorType, hasBody: false });
        }
      }

      let filtered = merged;
      if (filterStatus) filtered = filtered.filter((r) => r.status && Math.floor(r.status / 100) === filterStatus);
      if (urlContains) filtered = filtered.filter((r) => r.url.toLowerCase().includes(urlContains.toLowerCase()));
      if (action) filtered = filtered.filter((r) => {
        try {
          const url = new URL(r.url);
          return url.searchParams.get("Action") === action;
        } catch { return false; }
      });

      return { content: [{ type: "text" as const, text: filtered.length === 0 ? "No matching network requests" : JSON.stringify(filtered, null, 2) }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── get_network_response ───
// Save full response to temp file, return file path + summary
server.tool(
  "get_network_response",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    urlContains: z.string().optional().describe("URL substring to find the request"),
    action: z.string().optional().describe("Exact Action parameter value, e.g. DescribeUsers (use this for precise matching)"),
  },
  async ({ tabId, urlContains, action }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };

      await startMonitoring(target.webSocketDebuggerUrl);

      // 1. Try injected responses first (captures all fetch/XHR + SSE)
      let injectedId: string | null = null;
      try {
        const filterKey = action || urlContains || "";
        const useAction = !!action;
        const result = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
          expression: `(function(){
            var entries=window.__kinsight_responses__||{};
            var matched=[];
            for(var k in entries){
              var e=entries[k];
              var match=false;
              if('${filterKey.replace(/'/g,"\\'")}'&&${useAction}){
                try{match=new URL(e.url).searchParams.get('Action')==='${(action||"").replace(/'/g,"\\'")}';}catch(err){}
              } else if('${filterKey.replace(/'/g,"\\'")}'&&${!useAction}){
                match=e.url.toLowerCase().indexOf('${(urlContains||"").replace(/'/g,"\\'").toLowerCase()}')>-1;
              } else {
                match=true;
              }
              if(match)matched.push(k);
            }
            return matched.length?matched[matched.length-1]:'';
          })()`,
          returnByValue: true,
        });
        injectedId = result?.result?.value || null;
        if (!injectedId) injectedId = null;
      } catch {}

      if (injectedId) {
        // Get full request + response data
        const fullResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
          expression: `(function(){
            var e=window.__kinsight_responses__['${injectedId}'];
            if(!e)return null;
            var reqHeaders=JSON.stringify(e.requestHeaders||{});
            var reqBody=e.requestBody;
            if(reqBody&&reqBody.length>5000)reqBody=reqBody.slice(0,5000)+'\\n... (truncated)';
            var respBody=e.responseBody;
            if(respBody&&respBody.length>5000)respBody=respBody.slice(0,5000)+'\\n... (truncated)';
            return JSON.stringify({url:e.url,method:e.method,status:e.status,contentType:e.contentType,requestHeaders:reqHeaders,requestBody:reqBody,responseBody:respBody,timestamp:e.timestamp,type:e.type||'unknown'});
          })()`,
          returnByValue: true
        });
        const data = JSON.parse(fullResult?.result?.value || "null");
        if (data) {
          const isSSE = (data.contentType || "").includes("event-stream") || (data.contentType || "").includes("stream");
          const filename = `resp-${Date.now()}.txt`;
          const filepath = path.join(TMP_DIR, filename);
          // Save full response body to file
          const rawBodyResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
            expression: `(window.__kinsight_responses__['${injectedId}']||{}).responseBody||''`,
            returnByValue: true
          });
          fs.writeFileSync(filepath, rawBodyResult?.result?.value || "", "utf-8");

          let respSummary: string;
          try {
            const parsed = JSON.parse(rawBodyResult?.result?.value || "");
            const s = JSON.stringify(parsed, null, 2);
            respSummary = s.length > 3000 ? s.slice(0, 3000) + "\n... (truncated, read full file for details)" : s;
          } catch {
            const sizeKB = Math.round((rawBodyResult?.result?.value || "").length / 1024);
            respSummary = (rawBodyResult?.result?.value || "").length > 3000
              ? (rawBodyResult?.result?.value || "").slice(0, 3000) + `\n... (truncated, ${sizeKB}KB total, read full file for details)`
              : rawBodyResult?.result?.value || "";
          }

          return {
            content: [{
              type: "text" as const,
              text: [
                `URL: ${data.url}`,
                `Method: ${data.method}`,
                `Status: ${data.status}`,
                `Type: ${isSSE ? "SSE stream" : data.contentType || "unknown"} (${data.type}, intercepted via injected script)`,
                ``,
                `── 请求 Headers ──`,
                data.requestHeaders,
                ``,
                `── 请求 Body ──`,
                data.requestBody || "(无)",
                ``,
                `── 响应摘要 ──`,
                respSummary,
                ``,
                `完整响应已保存到: ${filepath}`,
                `用 Read 工具读取该文件查看完整响应内容，读取后可删除该文件。`,
              ].join("\n"),
            }],
          };
        }
      }

      // 2. Fallback: CDP Network.getResponseBody
      const store = getRequestStore(target.webSocketDebuggerUrl);
      let matched = store.filter((r) => r.hasBody);

      if (action) {
        matched = matched.filter((r) => {
          try {
            const url = new URL(r.url);
            return url.searchParams.get("Action") === action;
          } catch { return false; }
        });
      } else if (urlContains) {
        matched = matched.filter((r) => r.url.toLowerCase().includes(urlContains.toLowerCase()));
      }

      if (matched.length === 0) {
        // CDP has no response body — try injected SSE data
        try {
          const sseResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
            expression: `(function(){
              var entries=window.__kinsight_sse_data__||{};
              var matched=[];
              for(var k in entries){
                var e=entries[k];
                if(e.url&&(e.url.indexOf('${(urlContains || action || "").replace(/'/g, "\\'")}')>-1))matched.push({id:k,url:e.url,fullText:e.fullText,startedAt:e.startedAt,endedAt:e.endedAt,chunkCount:e.chunks.length});
              }
              return JSON.stringify(matched);
            })()`,
            returnByValue: true,
          });
          const sseMatches = JSON.parse(sseResult?.result?.value || "[]");
          if (sseMatches.length > 0) {
            const last = sseMatches[sseMatches.length - 1];
            const filename = `resp-${Date.now()}.txt`;
            const filepath = path.join(TMP_DIR, filename);
            fs.writeFileSync(filepath, last.fullText, "utf-8");
            let summary: string;
            try {
              const parsed = JSON.parse(last.fullText);
              const s = JSON.stringify(parsed, null, 2);
              summary = s.length > 3000 ? s.slice(0, 3000) + "\n... (truncated)" : s;
            } catch {
              const lines = last.fullText.split("\n");
              const eventTypes = new Set<string>();
              let lastDataLines: string[] = [];
              for (const line of lines) {
                if (line.startsWith("event:")) eventTypes.add(line.slice(6).trim());
                if (line.startsWith("data:") && line.trim().length > 6) {
                  lastDataLines.push(line.slice(5).trim());
                  if (lastDataLines.length > 5) lastDataLines.shift();
                }
              }
              const sizeKB = Math.round(last.fullText.length / 1024);
              summary = `SSE stream (${sizeKB}KB, ${lines.length} lines, ${last.chunkCount} chunks)\nEvent types: ${[...eventTypes].join(", ")}\nLast data: ${lastDataLines.join(" | ")}`;
            }
            return {
              content: [{
                type: "text" as const,
                text: [
                  `URL: ${last.url}`,
                  `Type: SSE (intercepted via injected script)`,
                  `Started: ${new Date(last.startedAt).toISOString()}`,
                  `Ended: ${last.endedAt ? new Date(last.endedAt).toISOString() : "still streaming"}`,
                  ``,
                  `摘要:`,
                  summary,
                  ``,
                  `完整响应已保存到: ${filepath}`,
                  `用 Read 工具读取该文件查看完整内容，读取后可删除该文件。`,
                ].join("\n"),
              }],
            };
          }
        } catch {}
        return { content: [{ type: "text" as const, text: `无法读取该请求的响应——此请求发生在监控启动之前，浏览器已释放了响应数据。请刷新页面重新触发请求，然后再让我读取。` }] };
      }

      const last = matched[matched.length - 1];
      try {
        const bodyResult = await cdpSend(target.webSocketDebuggerUrl, "Network.getResponseBody", {
          requestId: last.requestId,
        });

        let rawBody = bodyResult.body;
        if (bodyResult.base64Encoded) {
          rawBody = Buffer.from(rawBody, "base64").toString("utf-8");
        }

        // Save full response to temp file
        const filename = `resp-${Date.now()}.txt`;
        const filepath = path.join(TMP_DIR, filename);
        fs.writeFileSync(filepath, rawBody, "utf-8");

        // Generate summary
        let summary: string;
        let isSSE = rawBody.startsWith("data:") || rawBody.includes("\nevent:");
        let isJSON = false;
        let parsedBody: any = null;

        try {
          parsedBody = JSON.parse(rawBody);
          isJSON = true;
        } catch {}

        if (isJSON) {
          const summaryStr = JSON.stringify(parsedBody, null, 2);
          summary = summaryStr.length > 3000
            ? summaryStr.slice(0, 3000) + "\n... (truncated, read full file for details)"
            : summaryStr;
        } else if (isSSE) {
          // For SSE: extract event types and last few data lines
          const lines = rawBody.split("\n");
          const eventTypes = new Set<string>();
          let lastDataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith("event:")) eventTypes.add(line.slice(6).trim());
            if (line.startsWith("data:") && line.trim().length > 6) {
              lastDataLines.push(line.slice(5).trim());
              if (lastDataLines.length > 5) lastDataLines.shift();
            }
          }
          const sizeKB = Math.round(rawBody.length / 1024);
          summary = `SSE stream (${sizeKB}KB, ${lines.length} lines)\nEvent types: ${[...eventTypes].join(", ")}\nLast data chunks: ${lastDataLines.join(" | ")}`;
        } else {
          const sizeKB = Math.round(rawBody.length / 1024);
          summary = rawBody.length > 3000
            ? rawBody.slice(0, 3000) + `\n... (truncated, ${sizeKB}KB total, read full file for details)`
            : rawBody;
        }

        return {
          content: [{
            type: "text" as const,
            text: [
              `URL: ${last.url}`,
              `Method: ${last.method}`,
              `Status: ${last.status}`,
              ``,
              `摘要:`,
              summary,
              ``,
              `完整响应已保存到: ${filepath}`,
              `用 Read 工具读取该文件查看完整内容，读取后可删除该文件。`,
            ].join("\n"),
          }],
        };
      } catch (err: any) {
        // CDP failed to get body — try injected SSE data as fallback
        try {
          const sseResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
            expression: `(function(){
              var entries=window.__kinsight_sse_data__||{};
              var matched=[];
              var filter='${(urlContains || action || "").replace(/'/g, "\\'")}';
              for(var k in entries){
                var e=entries[k];
                if(e.url&&(e.url.indexOf(filter)>-1))matched.push({id:k,url:e.url,fullText:e.fullText,startedAt:e.startedAt,endedAt:e.endedAt,chunkCount:e.chunks.length});
              }
              return JSON.stringify(matched);
            })()`,
            returnByValue: true,
          });
          const sseMatches = JSON.parse(sseResult?.result?.value || "[]");
          if (sseMatches.length > 0) {
            const last = sseMatches[sseMatches.length - 1];
            const filename = `resp-${Date.now()}.txt`;
            const filepath = path.join(TMP_DIR, filename);
            fs.writeFileSync(filepath, last.fullText, "utf-8");
            let summary: string;
            try {
              const parsed = JSON.parse(last.fullText);
              const s = JSON.stringify(parsed, null, 2);
              summary = s.length > 3000 ? s.slice(0, 3000) + "\n... (truncated)" : s;
            } catch {
              const lines = last.fullText.split("\n");
              const eventTypes = new Set<string>();
              let lastDataLines: string[] = [];
              for (const line of lines) {
                if (line.startsWith("event:")) eventTypes.add(line.slice(6).trim());
                if (line.startsWith("data:") && line.trim().length > 6) {
                  lastDataLines.push(line.slice(5).trim());
                  if (lastDataLines.length > 5) lastDataLines.shift();
                }
              }
              const sizeKB = Math.round(last.fullText.length / 1024);
              summary = `SSE stream (${sizeKB}KB, ${lines.length} lines, ${last.chunkCount} chunks)\nEvent types: ${[...eventTypes].join(", ")}\nLast data: ${lastDataLines.join(" | ")}`;
            }
            return {
              content: [{
                type: "text" as const,
                text: [
                  `URL: ${last.url}`,
                  `Type: SSE (intercepted via injected script)`,
                  `Started: ${new Date(last.startedAt).toISOString()}`,
                  `Ended: ${last.endedAt ? new Date(last.endedAt).toISOString() : "still streaming"}`,
                  ``,
                  `摘要:`,
                  summary,
                  ``,
                  `完整响应已保存到: ${filepath}`,
                  `用 Read 工具读取该文件查看完整内容，读取后可删除该文件。`,
                ].join("\n"),
              }],
            };
          }
        } catch {}
        return { content: [{ type: "text" as const, text: `浏览器已释放该请求的响应数据（${err.message}）。请刷新页面重新触发请求，然后再让我读取。` }] };
      }
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── clean_temp_files ───
server.tool(
  "clean_temp_files",
  {},
  async () => {
    try {
      const files = fs.readdirSync(TMP_DIR);
      let count = 0;
      for (const f of files) {
        if (f.startsWith("resp-")) {
          fs.unlinkSync(path.join(TMP_DIR, f));
          count++;
        }
      }
      return { content: [{ type: "text" as const, text: `已清理 ${count} 个临时响应文件。` }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── take_screenshot ───
server.tool(
  "take_screenshot",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    selector: z.string().optional().describe("CSS selector for element clip"),
  },
  async ({ tabId, selector }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };

      if (selector) {
        const clipResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
          expression: `JSON.stringify((() => {
            const el = document.querySelector('${selector}');
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: window.devicePixelRatio || 1 };
          })())`,
          returnByValue: true,
        });
        if (clipResult?.result?.value) {
          const clip = JSON.parse(clipResult.result.value);
          const screenshot = await cdpSend(target.webSocketDebuggerUrl, "Page.captureScreenshot", { clip: { ...clip, scale: clip.scale || 1 }, format: "png" });
          return { content: [{ type: "image" as const, data: screenshot.data, mimeType: "image/png" }] };
        }
      }

      await cdpSend(target.webSocketDebuggerUrl, "Page.enable", {});
      const screenshot = await cdpSend(target.webSocketDebuggerUrl, "Page.captureScreenshot", { format: "png" });
      return { content: [{ type: "image" as const, data: screenshot.data, mimeType: "image/png" }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── get_dom_snapshot ───
server.tool(
  "get_dom_snapshot",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    selector: z.string().optional().describe("CSS selector, defaults to 'body'"),
  },
  async ({ tabId, selector = "body" }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };
      const evalResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
        expression: `document.querySelector('${selector}')?.outerHTML?.slice(0, 50000) || 'Element not found: ${selector}'`,
        returnByValue: true,
      });
      return { content: [{ type: "text" as const, text: evalResult?.result?.value || "Failed" }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── get_computed_styles ───
server.tool(
  "get_computed_styles",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    selector: z.string().describe("CSS selector of the element"),
    properties: z.array(z.string()).optional().describe("Specific CSS properties, e.g. ['display', 'color']"),
  },
  async ({ tabId, selector, properties }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };
      const propsArg = properties ? JSON.stringify(properties) : "null";
      const evalResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
        expression: `(() => {
          const el = document.querySelector('${selector}');
          if (!el) return 'Element not found: ${selector}';
          const styles = window.getComputedStyle(el);
          const props = ${propsArg};
          if (props) return JSON.stringify(Object.fromEntries(props.map(p => [p, styles.getPropertyValue(p)])));
          const result = {};
          for (let i = 0; i < styles.length; i++) result[styles[i]] = styles.getPropertyValue(styles[i]);
          return JSON.stringify(result);
        })()`,
        returnByValue: true,
      });
      return { content: [{ type: "text" as const, text: evalResult?.result?.value || "Failed" }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── get_page_text ───
// Extract readable text from the page DOM (not raw HTML)
server.tool(
  "get_page_text",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    selector: z.string().optional().describe("CSS selector to scope extraction, defaults to 'body'"),
  },
  async ({ tabId, selector = "body" }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };
      const evalResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
        expression: `(() => {
          const root = document.querySelector('${selector}');
          if (!root) return 'Element not found: ${selector}';
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
              const parent = node.parentElement;
              if (!parent) return NodeFilter.FILTER_REJECT;
              const tag = parent.tagName;
              if (['SCRIPT','STYLE','NOSCRIPT','SVG','META','LINK'].includes(tag)) return NodeFilter.FILTER_REJECT;
              const style = window.getComputedStyle(parent);
              if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return NodeFilter.FILTER_REJECT;
              return NodeFilter.FILTER_ACCEPT;
            }
          });
          const lines = [];
          let lastBlock = null;
          while (walker.nextNode()) {
            const text = walker.currentNode.textContent.trim();
            if (!text) continue;
            const parent = walker.currentNode.parentElement;
            const style = parent ? window.getComputedStyle(parent) : null;
            const isBlock = style && (style.display.startsWith('block') || style.display.startsWith('flex') || style.display.startsWith('grid') || style.display === 'list-item' || style.display === 'table-row' || style.display === 'table-cell');
            if (isBlock || !lastBlock) {
              lines.push(text);
              lastBlock = parent;
            } else {
              lines[lines.length - 1] += ' ' + text;
            }
          }
          return lines.join('\\n');
        })()`,
        returnByValue: true,
      });
      const text = evalResult?.result?.value || "Failed";
      if (text.length > 50000) {
        const snippet = text.slice(0, 50000);
        return { content: [{ type: "text" as const, text: snippet + `\n\n... (truncated, total ${text.length} chars)` }] };
      }
      return { content: [{ type: "text" as const, text }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── execute_js ───
server.tool(
  "execute_js",
  {
    tabId: z.string().optional().describe("Tab ID from list_tabs"),
    expression: z.string().describe("JavaScript to evaluate"),
  },
  async ({ tabId, expression }) => {
    try {
      const target = await resolveTarget(tabId);
      if (!target) return { content: [{ type: "text" as const, text: "No tab found" }] };
      const evalResult = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", { expression, returnByValue: true });
      if (evalResult?.exceptionDetails) {
        return { content: [{ type: "text" as const, text: `Error: ${evalResult.exceptionDetails.text}\n${evalResult.exceptionDetails.exception?.description || ""}` }] };
      }
      const value = evalResult?.result?.value;
      return { content: [{ type: "text" as const, text: typeof value === "object" ? JSON.stringify(value, null, 2) : String(value ?? "undefined") }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: `Error: ${err.message}` }] };
    }
  }
);

// ─── Start ───
// Immediately connect and start monitoring all tabs on startup
// This ensures console logs are captured before the user even asks
(async () => {
  try {
    const targets = await cdpGet("/json");
    const pages = targets.filter((t: any) => t.type === "page");
    for (const page of pages) {
      startMonitoring(page.webSocketDebuggerUrl).catch(() => {});
    }
  } catch {
    // Chrome not running yet, that's ok — list_tabs will retry
  }
})();

const transport = new StdioServerTransport();
await server.connect(transport);
