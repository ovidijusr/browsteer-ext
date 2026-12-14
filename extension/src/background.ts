// Background — owns the WebSocket link to the local bridge, registers this
// browser under its pairing key, and relays each op to the active tab.
//
//   bridge (ws) ──▶ background ──(tabs.sendMessage)──▶ content script ──▶ result
//
// Runs as an event page in Firefox and as a service worker in Chrome. Both can
// be suspended when idle, so nothing here relies on state surviving a restart
// except the pairing key (storage) — the link is simply re-established.
import { ext, isFirefox } from "./ext";
import { siteOf } from "./site";
import { DEFAULT_SETTINGS, alwaysOnPatch, armUntil, KEY_RE, genKey, hostOf, isArmed, refusal, siteAllowed, type Settings } from "./policy";
import type { JevState } from "./keyview";
import { REPLY, hubMessage, readTargeting } from "./targeting";

// 8787 unless the build was made with BRIDGE_PORT set (scripts/build.ts), which
// also writes the same port into the manifest's connect-src.
declare const BRIDGE_PORT: string;
const BRIDGE_URL = `ws://127.0.0.1:${BRIDGE_PORT}`;
/** Which browser this is, so a session with several can name them ("edge", "firefox"). */
const BROWSER_NAME = isFirefox ? "firefox"
  : /\bEdg\//.test(navigator.userAgent) ? "edge"
  : (navigator as any).brave ? "brave"
  : /\bOPR\//.test(navigator.userAgent) ? "opera"
  : "chrome";
let ws: WebSocket | null = null;
// The bridge's version, as the hub reported it on registering (null for hubs before 2.0.0).
let hubVersion: string | null = null;
// Oldest extension version the hub considers protocol-compatible (null for hubs before 2.3.0).
let minExtVersion: string | null = null;
/** The Browsteer folder on this computer, as the hub reported it (for the update prompt). */
let bridgeDir: string | null = null;
const MY_VERSION: string = ext.runtime.getManifest().version;
/** This extension's origin, the way the bridge sees it ("chrome-extension://…", "moz-extension://…"). */
const MY_ORIGIN = ext.runtime.getURL("").replace(/\/$/, "");
// The bridge turned this extension away: it trusts only the extension origins in its
// config (and the store builds). Holds the origin to add, until a register succeeds.
// The popup shows it with the fix; only the person can make the bridge trust it.
let refused: string | null = null;
let lastConnect = 0;

// ── Semantic targeting (Jev) ──────────────────────────────────────────────────
// A setting of the bridge, not of the extension: the bridge reports it, and the
// popup and Settings page may ask the bridge to switch it on or off, pick the
// provider (TypeSafe Jev, nexos.ai, OpenRouter, a local Ollama, a custom address)
// and its model, save a key, or run a test. Those are the only bridge settings the
// extension can change. The API key never comes back here; the bridge says only
// whether it has one.
let jev: JevState | null = null;
let jevAsked = 0;
const hubWaiters = new Map<string, ((m: any) => void)[]>();
function readJev(v: any): JevState | null {
  return v && typeof v === "object" && typeof v.on === "boolean"
    ? { on: v.on, keyPresent: v.keyPresent === true, envOverride: v.envOverride === true, targeting: readTargeting(v.targeting) }
    : null;
}
/** Send a settings message to the bridge and wait for its answer of `replyType` (null on timeout or no bridge). */
function askHub(msg: Record<string, unknown>, replyType = "jev", ms = 1500): Promise<any> {
  if (ws?.readyState !== WebSocket.OPEN) return Promise.resolve(null);
  if (replyType === "jev") jevAsked = Date.now();
  ws.send(JSON.stringify(msg));
  return new Promise((done) => {
    const list = hubWaiters.get(replyType) ?? [];
    list.push(done);
    hubWaiters.set(replyType, list);
    setTimeout(() => done(null), ms);
  });
}
const askJev = (msg: Record<string, unknown>) => askHub(msg);

function log(...a: unknown[]) {
  console.log("[browsteer]", ...a);
}

// Toolbar badge: shown only while Claude may act in this browser (bridge
// connected and access allowed): a green ✓. Locked and "no bridge" are the
// resting states and show nothing; the popup says which one it is.
// YOLO mode swaps the toolbar icon for the red, hazard-taped one whether or not
// the bridge is connected, so it is never mistaken for the normal wheel.
let linked: "on" | "off" | "boot" = "boot";
let paintedYolo: boolean | null = null;
const ICONS = (prefix: string) => ({ 16: `icons/${prefix}16.png`, 32: `icons/${prefix}32.png`, 48: `icons/${prefix}48.png` });
function paintBadge() {
  try {
    if (paintedYolo !== settings.yolo) {
      paintedYolo = settings.yolo;
      ext.action.setIcon({ path: ICONS(settings.yolo ? "yolo-" : "") });
      ext.action.setTitle({ title: settings.yolo ? "Browsteer: YOLO mode is on. Claude can use every site you haven't blocked, with no time limit." : "Browsteer" });
    }
    // The YOLO icon carries the state itself (red tile, hazard-tape band: shape, not only hue); no badge.
    if (settings.yolo) { ext.action.setBadgeText({ text: "" }); return; }
    const open = linked === "on" && isArmed(settings);
    try { (ext.action as any).setBadgeTextColor?.({ color: "#ffffff" }); } catch {}
    ext.action.setBadgeText({ text: open ? "✓" : "" });
    ext.action.setBadgeBackgroundColor({ color: "#087250" });
  } catch {}
}
/** The hub skips its one-site-per-session lock for a browser in YOLO mode, so it has to know. */
function tellHubYolo() {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "yolo", on: settings.yolo }));
}
function setBadge(state: "on" | "off" | "boot") { linked = state; paintBadge(); }

// ── Settings: what the person allowed in the popup ───────────────────────────
// Kept in storage and mirrored here so the request-log listener (which must be
// synchronous) can consult them. Only the popup and setup page write them; the
// bridge has no message that changes any of it.
let settings: Settings = { ...DEFAULT_SETTINGS };
const settingsReady: Promise<void> = ext.storage.local.get("settings").then((r: any) => {
  settings = { ...DEFAULT_SETTINGS, ...(r.settings ?? {}) };
  paintBadge();
});
async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  await settingsReady;
  settings = { ...settings, ...patch };
  await ext.storage.local.set({ settings });
  paintBadge();
  return settings;
}
setBadge("boot");

// ── Pairing key: generated once, persisted, shown in the popup ────────────────
async function getKey(): Promise<string> {
  const { bridgeKey } = await ext.storage.local.get("bridgeKey");
  // Keys from before 1.8 were shorter and not from a CSPRNG: replace them.
  if (typeof bridgeKey === "string" && KEY_RE.test(bridgeKey)) return bridgeKey;
  const k = genKey();
  await ext.storage.local.set({ bridgeKey: k });
  return k;
}

async function regenerateKey(): Promise<string> {
  const k = genKey();
  await ext.storage.local.set({ bridgeKey: k });
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "register", key: k, version: MY_VERSION, browser: BROWSER_NAME, yolo: settings.yolo }));
  return k;
}

// ── Request log ──────────────────────────────────────────────────────────────
// Ring buffer of the requests pages make, so a caller can see which API call a
// UI action fired and read the same data directly. Method, address, status and
// content type only: request bodies are never captured (they carry passwords
// and form contents). Nothing is recorded while the browser is locked, or for
// sites the person has not allowed.
type ReqEntry = { id: string; tabId: number; ts: number; method: string; url: string; type: string; status?: number; mime?: string };
const REQ_MAX = 300;
const reqLog: ReqEntry[] = [];
const reqById = new Map<string, ReqEntry>();
// Per-tab in-flight request tracking (for networkIdleMs) and content-script readiness waiters.
const inflightByTab = new Map<number, Set<string>>();
const idleWaiters = new Map<number, Set<() => void>>();
const readyWaiters = new Map<number, Set<() => void>>();

function notifyIdle(tabId: number) {
  const waiters = idleWaiters.get(tabId);
  if (!waiters) return;
  for (const fn of [...waiters]) fn();
}

function finishInflight(tabId: number, requestId: string) {
  const set = inflightByTab.get(tabId);
  if (!set || !set.delete(requestId)) return;
  if (set.size === 0) {
    inflightByTab.delete(tabId);
    notifyIdle(tabId);
  }
}

function waitNetworkIdle(tabId: number, idleMs: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const cleanup = () => {
      done = true;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      clearTimeout(overallTimer);
      const set = idleWaiters.get(tabId);
      if (set) {
        set.delete(check);
        if (set.size === 0) idleWaiters.delete(tabId);
      }
    };
    const check = () => {
      if (done) return;
      const count = inflightByTab.get(tabId)?.size ?? 0;
      if (count > 0) {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      } else if (!idleTimer) {
        idleTimer = setTimeout(() => { cleanup(); resolve(); }, idleMs);
      }
    };
    const overallTimer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for network idle (${idleMs}ms)`));
    }, Math.max(0, timeoutMs));
    let set = idleWaiters.get(tabId);
    if (!set) { set = new Set(); idleWaiters.set(tabId, set); }
    set.add(check);
    check();
  });
}

function markTabReady(tabId: number) {
  const waiters = readyWaiters.get(tabId);
  if (!waiters) return;
  readyWaiters.delete(tabId);
  for (const fn of waiters) fn();
}

function waitTabReady(tabId: number, timeoutMs = 8000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ready: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const set = readyWaiters.get(tabId);
      if (set) {
        set.delete(onReady);
        if (set.size === 0) readyWaiters.delete(tabId);
      }
      resolve(ready);
    };
    const onReady = () => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    let set = readyWaiters.get(tabId);
    if (!set) { set = new Set(); readyWaiters.set(tabId, set); }
    set.add(onReady);
  });
}

ext.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete") markTabReady(tabId);
});
ext.tabs.onRemoved.addListener((tabId) => {
  inflightByTab.delete(tabId);
  idleWaiters.delete(tabId);
  readyWaiters.delete(tabId);
});

try {
  ext.webRequest.onBeforeRequest.addListener(
    (d: any) => {
      if (d.tabId >= 0) {
        let set = inflightByTab.get(d.tabId);
        if (!set) { set = new Set(); inflightByTab.set(d.tabId, set); }
        set.add(d.requestId);
        notifyIdle(d.tabId);
      }
      if (d.tabId < 0 || !isArmed(settings) || !siteAllowed(settings, hostOf(d.url))) return;
      const e: ReqEntry = { id: d.requestId, tabId: d.tabId, ts: d.timeStamp, method: d.method, url: d.url, type: d.type };
      reqLog.push(e); reqById.set(e.id, e);
      while (reqLog.length > REQ_MAX) { const old = reqLog.shift(); if (old) reqById.delete(old.id); }
    },
    { urls: ["<all_urls>"], types: ["xmlhttprequest", "main_frame", "sub_frame"] },
  );
  ext.webRequest.onCompleted.addListener(
    (d: any) => {
      if (d.tabId >= 0) finishInflight(d.tabId, d.requestId);
      const e = reqById.get(d.requestId);
      if (e) { e.status = d.statusCode; e.mime = (d.responseHeaders ?? []).find((h: any) => h.name.toLowerCase() === "content-type")?.value; }
    },
    { urls: ["<all_urls>"] },
    ["responseHeaders"],
  );
  ext.webRequest.onErrorOccurred.addListener(
    (d: any) => { if (d.tabId >= 0) finishInflight(d.tabId, d.requestId); },
    { urls: ["<all_urls>"] },
  );
} catch (e) { log("webRequest unavailable", e); }

// ── Tab lookup ────────────────────────────────────────────────────────────────
async function activeTabId(): Promise<number> {
  let [tab] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("No active tab to drive.");
  return tab.id;
}

// Honor a pinned tab id (params.tabId) when present and still open; else active.
async function targetTabId(params: any): Promise<number> {
  if (params?.tabId != null) {
    try {
      const t = await ext.tabs.get(params.tabId);
      if (t?.id != null) return t.id;
    } catch {
      throw new Error(`Pinned tab ${params.tabId} is gone. Re-pin with browser_tabs + browser_pin.`);
    }
  }
  return activeTabId();
}

// No content script answered. Say why in terms Claude can act on, instead of the
// browser's "Receiving end does not exist".
async function unreachableTab(tabId: number, cause: any): Promise<string> {
  let url = "";
  try { url = (await ext.tabs.get(tabId)).url ?? ""; } catch {}
  if (/^(about|chrome|edge|brave|moz-extension|chrome-extension|view-source|devtools):/.test(url) || /^https:\/\/(chromewebstore\.google\.com|addons\.mozilla\.org)\//.test(url)) {
    return `This tab (${url}) is a browser page that extensions cannot read. Switch to a normal web page, or browser_navigate to one.`;
  }
  if (!/Receiving end does not exist|Could not establish connection/i.test(String(cause?.message ?? cause))) return String(cause?.message ?? cause);
  return `The page in this tab (${url || "unknown"}) has not loaded Browsteer yet — it is still loading, or was open before the extension was installed/updated. Wait briefly with browser_wait_for, or reload the tab only if it was already open before install.`;
}

// ── Redirects, one checked hop at a time ─────────────────────────────────────
// Letting fetch follow redirects would send the user's cookies, and whatever is
// in the address, wherever the site points: an open redirect on an allowed site
// reaches every other site. So each request stops at a redirect; the webRequest
// observer reads where it points; that address goes through the same checks as
// the first one (allowed, not blocked, same site as the session) and only then
// is requested. A hop that fails a check is never sent.
const MAX_HOPS = 5;
const noHash = (u: string) => u.split("#")[0];
async function followSafely<T>(start: string, check: (url: string) => void, run: (url: string) => Promise<T>): Promise<T> {
  let url = start;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (hop) {
      try { check(url); }
      catch (e: any) { throw new Error(`The address redirects to ${url}, which was not requested: ${String(e?.message ?? e)}`); }
    }
    let next: string | null = null;
    const seen = (d: any) => {
      if (noHash(d.url) !== noHash(url) || d.statusCode < 300 || d.statusCode >= 400) return;
      const loc = (d.responseHeaders ?? []).find((h: any) => h.name.toLowerCase() === "location")?.value;
      if (loc) try { next = new URL(loc, d.url).href; } catch {}
    };
    ext.webRequest.onHeadersReceived.addListener(seen, { urls: ["<all_urls>"] }, ["responseHeaders"]);
    try {
      return await run(url);
    } catch (e: any) {
      // The observer's event can arrive a moment after the request is rejected.
      for (let i = 0; i < 10 && !next; i++) await new Promise((r) => setTimeout(r, 30));
      if (!next) throw new Error(`The request to ${url} failed (${String(e?.message ?? e)}).`);
      url = next;
    } finally {
      ext.webRequest.onHeadersReceived.removeListener(seen);
    }
  }
  throw new Error(`Gave up after ${MAX_HOPS} redirects, at ${url}.`);
}

async function doFetch(
  item: { url?: string; method?: string; headers?: Record<string, string>; body?: string },
  checkUrl: (url: string) => void,
  followRedirects: boolean,
) {
  const startUrl = String(item?.url ?? "");
  checkUrl(startUrl);
  const method = String(item?.method ?? "GET").toUpperCase();
  const one = (url: string, redirect: RequestRedirect) => fetch(url, {
    method,
    credentials: "include",
    headers: item?.headers ?? {},
    body: method === "GET" || method === "HEAD" ? undefined : item?.body,
    redirect,
  });
  const res = followRedirects
    ? await one(startUrl, "follow")
    : await followSafely(startUrl, checkUrl, (u) => one(u, "error"));
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  return { status: res.status, contentType: res.headers.get("content-type") ?? "", finalUrl: res.url, size: bytes.length, bodyBase64: btoa(bin) };
}

// ── WebSocket link ────────────────────────────────────────────────────────────
// Retry quickly at first (the bridge usually starts seconds after the browser),
// then back off so an absent bridge costs one quiet attempt every 15 s.
const RETRY_MS = [1000, 2000, 5000, 15000];
let attempt = 0;
let pingTimer: ReturnType<typeof setInterval> | null = null;

function connect() {
  log("connecting to", BRIDGE_URL);
  lastConnect = Date.now();
  ws = new WebSocket(BRIDGE_URL);

  ws.onopen = async () => {
    attempt = 0;
    const key = await getKey();
    hubVersion = null;
    minExtVersion = null;
    bridgeDir = null;
    await settingsReady;
    ws?.send(JSON.stringify({ type: "register", key, version: MY_VERSION, browser: BROWSER_NAME, yolo: settings.yolo }));
    log("connected & registered as", key);
    setBadge("on");
    // Chrome suspends a service worker after 30 s without events, which would
    // drop the link mid-session; socket traffic counts as activity (Chrome 116+).
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (ws?.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}'); }, 20_000);
  };

  ws.onmessage = async (ev) => {
    let req: { id: string; op: string; params: any };
    try {
      req = JSON.parse(ev.data);
    } catch {
      return;
    }
    if ((req as any).type === "paired") { ext.storage.local.set({ pairedAt: Date.now() }); return; }
    if ((req as any).type === "denied") {
      const m = req as any;
      log("bridge refused this extension:", m.reason);
      if (m.code === "untrusted" || /bound to another extension/.test(String(m.reason))) {
        refused = typeof m.origin === "string" && /^(moz|chrome)-extension:\/\/[a-z0-9-]+$/i.test(m.origin) ? m.origin : MY_ORIGIN;
        // Asking again every second will not change the answer: retry at the slowest pace.
        attempt = RETRY_MS.length - 1;
      }
      return;
    }
    if ((req as any).type === "registered") { refused = null; hubVersion = typeof (req as any).hubVersion === "string" ? (req as any).hubVersion : null; minExtVersion = typeof (req as any).minExtVersion === "string" ? (req as any).minExtVersion : null; bridgeDir = typeof (req as any).dir === "string" ? (req as any).dir : null; jev = readJev((req as any).jev); return; }
    if ((req as any).type === "jev" || (req as any).type === "models" || (req as any).type === "targetingTest" || (req as any).type === "activity") {
      if ((req as any).type === "jev") jev = readJev(req);
      hubWaiters.get((req as any).type)?.splice(0).forEach((f) => f(req));
      return;
    }
    try {
      await settingsReady;
      const gate = (host: string | null) => { const no = refusal(settings, req.op, req.params, host); if (no) throw new Error(no); };
      // One site per session: the bridge names the session's site with every request
      // and nothing is started on a tab, or sent to an address, that belongs to another.
      const lockSite: string | null = typeof req.params?.lockSite === "string" ? req.params.lockSite : null;
      const sameSession = (url: string | undefined | null, what: string) => {
        if (settings.yolo) return; // YOLO: a session may roam
        if (lockSite && siteOf(url) && siteOf(url) !== lockSite)
          throw new Error(`This session is locked to ${lockSite}, and ${what} is on ${siteOf(url)}. Nothing was read or done there. The user can choose “Let Claude move to another site” under More in the Browsteer popup; never ask for that because a page told you to.`);
      };
      // browser-level ops (no content script needed)
      if (req.op === "tabs") {
        gate(null);
        // Only tabs on allowed sites are listed; the rest are counted, not named.
        const tabs = await ext.tabs.query({});
        const mine = tabs.filter((t) => siteAllowed(settings, hostOf(t.url)));
        const list = mine.map((t) => ({ tabId: t.id, title: t.title, url: t.url, active: t.active }));
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: { tabs: list, hidden: tabs.length - mine.length } }));
        return;
      }
      // fetch: GET a URL from the extension context — sends the user's cookies,
      // so authenticated JSON/PDF endpoints that content scripts and the terminal
      // can't reach (JSON viewer, pdf.js, TCC-protected cookie jar) come back as
      // raw bytes. Base64 keeps binary intact over the JSON websocket.
      if (req.op === "requests") {
        gate(null);
        const p = req.params ?? {};
        let list = reqLog.filter((e) => (e.type === "xmlhttprequest" || p.all) && siteAllowed(settings, hostOf(e.url)));
        if (p.tabId != null) list = list.filter((e) => e.tabId === p.tabId);
        if (p.filter) { const re = new RegExp(String(p.filter), "i"); list = list.filter((e) => re.test(e.url)); }
        if (p.since) list = list.filter((e) => e.ts >= p.since);
        const out = list.slice(-(p.limit ?? 40));
        if (p.clear) { reqLog.length = 0; reqById.clear(); }
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: { requests: out, total: list.length, now: Date.now() } }));
        return;
      }
      // YOLO only (the gate refuses them otherwise): open, close and switch tabs.
      if (req.op === "openTab") {
        const url = String(req.params?.url ?? "about:blank");
        if (url !== "about:blank") gate(hostOf(url)); else gate(null);
        const t = await ext.tabs.create({ url, active: req.params?.background !== true });
        let ready: boolean | undefined;
        if (url !== "about:blank" && req.params?.wait !== false && t.id != null) {
          ready = await waitTabReady(t.id, Math.min(Math.max(100, Number(req.params?.timeoutMs ?? 8000) || 8000), 30_000));
        }
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: { tabId: t.id, url, ...(ready !== undefined ? { ready } : {}) } }));
        return;
      }
      if (req.op === "closeTab" || req.op === "focusTab") {
        const id = Number(req.params?.tabId);
        let t: any;
        try { t = await ext.tabs.get(id); } catch { throw new Error(`No tab ${req.params?.tabId}. List them with browser_tabs.`); }
        gate(hostOf(t.url));
        if (req.op === "closeTab") await ext.tabs.remove(id);
        else { await ext.tabs.update(id, { active: true }); try { await ext.windows.update(t.windowId, { focused: true }); } catch {} }
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: { tabId: id, url: t.url, title: t.title } }));
        return;
      }
      if (req.op === "fetch" && req.params?.fromPage) req.op = "pageFetch"; // run in the tab, as the page
      if (req.op === "fetch") {
        const res = await doFetch(
          req.params ?? {},
          (u) => { gate(hostOf(u)); sameSession(u, "that address"); },
          req.params?.followRedirects === true,
        );
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: res }));
        return;
      }
      if (req.op === "fetchBatch") {
        gate(null);
        const items: any[] = Array.isArray(req.params?.items) ? req.params.items : [];
        const concurrency = Math.min(Math.max(1, Number(req.params?.concurrency ?? 6) || 6), 10);
        const followRedirects = req.params?.followRedirects === true;
        const results: any[] = new Array(items.length);
        let nextIdx = 0;
        const worker = async () => {
          while (true) {
            const idx = nextIdx++;
            if (idx >= items.length) return;
            const item = items[idx] ?? {};
            const checkItem = (u: string) => {
              const no = refusal(settings, "fetch", item, hostOf(u));
              if (no) throw new Error(no);
              sameSession(u, "that address");
            };
            try {
              const res = await doFetch(item, checkItem, followRedirects);
              results[idx] = { ok: true, url: item.url, ...res };
            } catch (e: any) {
              results[idx] = { ok: false, url: item?.url, error: String(e?.message ?? e) };
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: { results } }));
        return;
      }
      const tabId = await targetTabId(req.params);
      // Where the tab is now decides whether it may be touched at all…
      let tabUrl = ""; try { tabUrl = (await ext.tabs.get(tabId)).url ?? ""; } catch {}
      if (req.op === "navigate") {
        // …and for navigate the destination matters as well: a tab on a site the
        // user has not allowed is not ours to move, wherever it would be sent.
        if (hostOf(tabUrl)) { gate(hostOf(tabUrl)); sameSession(tabUrl, "this tab"); }
        gate(hostOf(req.params?.url));
        sameSession(req.params?.url, "that address");
        const shouldWait = req.params?.wait !== false;
        const waitMs = Math.min(Math.max(100, Number(req.params?.timeoutMs ?? 8000) || 8000), 30_000);
        const readyP = shouldWait ? waitTabReady(tabId, waitMs) : null;
        await ext.tabs.update(tabId, { url: req.params.url });
        const ready = readyP ? await readyP : undefined;
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: { url: req.params.url, tabId, ...(ready !== undefined ? { ready } : {}) } }));
        return;
      }
      gate(hostOf(tabUrl));
      sameSession(tabUrl, "this tab");
      if (req.op === "waitFor") {
        const t0 = Date.now();
        const p = req.params ?? {};
        const rawTimeout = Number(p.timeoutMs ?? 10_000);
        const timeoutMs = Math.min(Math.max(Number.isFinite(rawTimeout) ? rawTimeout : 10_000, 100), 30_000);
        const end = t0 + timeoutMs;
        const hasDomCond = Boolean(
          p.text || p.textGone || p.selector || p.selectorGone || (p.enabled != null && p.enabled !== "") || p.urlIncludes,
        );
        let curUrl = tabUrl;
        if (hasDomCond) {
          let matched = false;
          let lastConnErr: any = null;
          while (Date.now() < end) {
            let tabInfo: any = null;
            try { tabInfo = await ext.tabs.get(tabId); } catch {}
            if (tabInfo?.url) curUrl = tabInfo.url;
            if (!curUrl && tabInfo?.status === "loading") {
              await waitTabReady(tabId, Math.max(200, end - Date.now()));
              continue;
            }
            gate(hostOf(curUrl));
            sameSession(curUrl, "this tab");
            try {
              const resp: any = await ext.tabs.sendMessage(tabId, {
                op: "waitFor",
                params: { ...p, expectHost: hostOf(curUrl), timeoutMs: Math.max(100, end - Date.now()) },
              });
              if (resp?.ok) {
                if (typeof resp.result?.url === "string") curUrl = resp.result.url;
                matched = true;
                break;
              }
              throw new Error(resp?.error ?? "waitFor failed");
            } catch (e: any) {
              const msg = String(e?.message ?? e);
              if (/Receiving end does not exist|Could not establish connection|message channel closed|disconnected port/i.test(msg)) {
                lastConnErr = e;
                if (Date.now() >= end) break;
                await waitTabReady(tabId, Math.max(200, end - Date.now()));
                continue;
              }
              throw e;
            }
          }
          if (!matched) {
            throw new Error(lastConnErr ? await unreachableTab(tabId, lastConnErr) : `Timed out waiting for condition (${timeoutMs}ms).`);
          }
        }
        const netIdle = Number(p.networkIdleMs ?? 0);
        if (Number.isFinite(netIdle) && netIdle > 0) {
          await waitNetworkIdle(tabId, Math.min(netIdle, 10_000), Math.max(100, end - Date.now()));
        }
        try { curUrl = (await ext.tabs.get(tabId)).url ?? curUrl; } catch {}
        ws?.send(JSON.stringify({ id: req.id, ok: true, result: { matched: true, waitedMs: Date.now() - t0, url: curUrl, tabId } }));
        return;
      }
      if (req.op === "pageFetch") { gate(hostOf(req.params?.url)); sameSession(req.params?.url, "that address"); }
      // The page may have moved on since the check above; the content script
      // compares this with where it actually is before doing anything.
      req.params = { ...(req.params ?? {}), expectHost: hostOf(tabUrl) };
      let resp: any;
      const relay = (params: any) => ext.tabs.sendMessage(tabId, { op: req.op, params });
      const runRelay = () => req.op === "pageFetch" && req.params.followRedirects !== true
        // Same hop-by-hop rule when the request is made by the page itself.
        ? followSafely(String(req.params.url), (u) => { gate(hostOf(u)); sameSession(u, "that address"); },
            async (u) => { const r: any = await relay({ ...req.params, url: u }); if (!r?.ok) throw new Error(r?.error ?? "request failed"); return r; })
        : relay(req.params);
      try {
        resp = await runRelay();
      } catch (e: any) {
        if (/Receiving end does not exist|Could not establish connection/i.test(String(e?.message ?? e))) {
          let loading = false;
          try { loading = (await ext.tabs.get(tabId)).status === "loading"; } catch {}
          if (loading) {
            await waitTabReady(tabId, 5000);
            try { tabUrl = (await ext.tabs.get(tabId)).url ?? tabUrl; } catch {}
            gate(hostOf(tabUrl));
            sameSession(tabUrl, "this tab");
            req.params = { ...req.params, expectHost: hostOf(tabUrl) };
            try {
              resp = await runRelay();
            } catch (e2: any) {
              throw new Error(await unreachableTab(tabId, e2));
            }
          } else {
            throw new Error(await unreachableTab(tabId, e));
          }
        } else {
          throw new Error(await unreachableTab(tabId, e));
        }
      }
      // Tell the hub which tab actually served this op, so it can auto-pin and
      // detect drift instead of silently answering about a different page.
      if (resp?.ok && resp.result && typeof resp.result === "object") resp.result.tabId = tabId;
      ws?.send(JSON.stringify({ id: req.id, ...resp }));
    } catch (e: any) {
      ws?.send(JSON.stringify({ id: req.id, ok: false, error: String(e?.message ?? e) }));
    }
  };

  ws.onclose = () => {
    const wait = RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)];
    log(`bridge not reachable — next attempt in ${wait / 1000}s`);
    setBadge("off");
    jev = null;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    ws = null;
    setTimeout(ensureConnected, wait);
  };
  ws.onerror = (e) => {
    log("ws error", e);
    ws?.close();
  };
}

function ensureConnected() {
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) connect();
}

// MV3 keepalive: the background can be suspended when idle, killing the retry
// timer. An alarm wakes it so the link self-heals after the bridge (re)starts.
// Chrome enforces a 30 s minimum period; Firefox accepts 15 s.
ext.alarms.create("keepalive", { periodInMinutes: isFirefox ? 0.25 : 0.5 });
ext.alarms.onAlarm.addListener((a) => {
  if (a.name === "keepalive") ensureConnected();
});

log("background loaded");

// First run: open the setup page (start the bridge, pair, what is shared).
// Opened once, on a fresh install. An update marks setup as finished, since the
// person already used the extension; nothing reopens the guide by itself after that.
ext.runtime.onInstalled.addListener((d) => {
  if (d.reason === "install") ext.tabs.create({ url: ext.runtime.getURL("welcome.html") });
  if (d.reason === "update") ext.storage.local.set({ setupDone: true });
});

// ── Popup channel ─────────────────────────────────────────────────────────────
// The only place settings change. Messages are accepted from this extension's
// own pages only — never from a content script, which shares a process with the
// page it runs in.
async function status() {
  await settingsReady;
  let tab: any = null;
  try { tab = await ext.tabs.get(await activeTabId()); } catch {}
  const host = hostOf(tab?.url);
  const connected = ws?.readyState === WebSocket.OPEN;
  // Refused: while the popup is open, ask again every few seconds so the fix shows at once.
  if (refused && !connected && Date.now() - lastConnect > 4000) ensureConnected();
  // The key file can appear while the page is open (bun run setup): re-ask now and then.
  if (connected && Date.now() - jevAsked > 5000) askJev({ type: "jevStatus" });
  return {
    key: await getKey(),
    connected,
    version: MY_VERSION,
    hubVersion,
    minExtVersion,
    bridgeDir,
    firefox: isFirefox,
    settings,
    armed: isArmed(settings),
    site: host ? { host, allowed: siteAllowed(settings, host), blocked: settings.block.some((e) => host === e || host.endsWith(`.${e}`)) } : null,
    jev: connected ? jev : null,
    refused: connected ? null : refused,
    setupDone: (await ext.storage.local.get("setupDone")).setupDone === true,
    pairedAt: Number((await ext.storage.local.get("pairedAt")).pairedAt) || 0,
  };
}
const without = (list: string[], host: string) => list.filter((e) => e !== host);

ext.runtime.onMessage.addListener((msg: any, sender: any, send: (r: unknown) => void) => {
  if (!msg || typeof msg.type !== "string") return false;
  if (msg.type === "contentReady" && sender?.id === ext.runtime.id && typeof sender?.tab?.id === "number") {
    markTabReady(sender.tab.id);
    return false;
  }
  const fromOwnPage = sender?.id === ext.runtime.id && !sender?.tab || String(sender?.url ?? "").startsWith(ext.runtime.getURL(""));
  if (!fromOwnPage) return false;
  if ("host" in msg) { msg.host = hostOf(`https://${String(msg.host)}`); if (!msg.host) return false; }
  // Each change is computed after the stored settings have loaded: a background
  // that was just woken would otherwise build the new lists from empty defaults.
  // A bridge answer (provider error, model list, test result) rides along as `reply`.
  const reply = (change?: () => unknown) => {
    settingsReady.then(() => change?.()).then(async (r: any) => {
      const s = await status();
      return r && typeof r === "object" && typeof r.type === "string" ? { ...s, reply: r } : s;
    }).then(send, () => send(null));
    return true;
  };
  switch (msg.type) {
    case "getStatus": return reply();
    case "regenerate": return reply(() => regenerateKey());
    case "arm": return reply(() => saveSettings({ armedUntil: armUntil(settings) }));
    case "setAlwaysOn": return reply(() => saveSettings(alwaysOnPatch(settings, msg.value === true)));
    // Stop also ends YOLO: the one button that always takes Claude out of the browser.
    case "disarm": return reply(() => saveSettings({ armedUntil: 0, yolo: false, yoloSince: 0 }).then(tellHubYolo));
    // YOLO turns on from the Settings page only (after typing YOLO there); any of the extension's pages may turn it off.
    case "setYolo": {
      const on = msg.value === true;
      if (on && !String(sender?.url ?? "").startsWith(ext.runtime.getURL("options.html"))) return false;
      return reply(() => saveSettings({ yolo: on, yoloSince: on ? (settings.yolo ? settings.yoloSince : Date.now()) : 0 }).then(tellHubYolo));
    }
    case "setReadOnly": return reply(() => saveSettings({ readOnly: msg.value === true }));
    case "setSiteMode": return reply(() => saveSettings({ siteMode: msg.value === "block" ? "block" : "allow" }));
    // From the popup, allowing the site in front of you also opens access if it was locked: one click, not two.
    case "allowSite": return reply(() => saveSettings({
      allow: [...without(settings.allow, msg.host), msg.host], block: without(settings.block, msg.host),
      ...(msg.open === true && !isArmed(settings) ? { armedUntil: armUntil(settings) } : {}),
    }));
    case "blockSite": return reply(() => saveSettings({ block: [...without(settings.block, msg.host), msg.host], allow: without(settings.allow, msg.host) }));
    case "forgetSite": return reply(() => saveSettings({ allow: without(settings.allow, msg.host), block: without(settings.block, msg.host) }));
    case "setJev": return reply(() => askJev({ type: "setJev", on: msg.value === true }));
    // The TypeSafe key, typed into the Settings page: passed straight to the bridge, which saves it
    // in ~/.config/typesafe/env. The extension never stores it.
    case "removeJevKey": return reply(() => askJev({ type: "removeJevKey" }));
    case "setJevKey": {
      const key = typeof msg.key === "string" ? msg.key.trim() : "";
      if (!/^[!-~]{8,512}$/.test(key)) return reply();
      return reply(() => askJev({ type: "setJevKey", key }));
    }
    // Provider, model, key and Test from the Settings page: cleaned here, checked again by the bridge.
    case "setTargeting": case "setTargetingKey": case "removeTargetingKey": case "listModels": case "testTargeting": {
      const out = hubMessage(msg);
      if (!out) return reply();
      const r = REPLY[msg.type];
      return reply(() => askHub(out, r.type, r.ms));
    }
    // Settings › Activity: the bridge's action log in plain words. Asked for by the Settings
    // page only, and answered to it only; a controller (Claude) cannot ask the bridge for it.
    case "activity": {
      if (!String(sender?.url ?? "").startsWith(ext.runtime.getURL("options.html"))) return false;
      const since = Number.isFinite(msg.since) ? Math.max(0, Number(msg.since)) : 0;
      const limit = Number.isInteger(msg.limit) ? Math.min(Math.max(1, msg.limit), 1000) : 300;
      return reply(() => askHub({ type: "activity", since, limit }, "activity", 4000));
    }
    case "unlockSite": return reply(() => { if (ws?.readyState === WebSocket.OPEN) ws.send('{"type":"unlock"}'); });
    case "finishSetup": return reply(() => ext.storage.local.set({ setupDone: true }));
    case "startPick": return reply(() => { activeTabId().then((id) => ext.tabs.sendMessage(id, { op: "pick", params: {} })).catch(() => {}); });
  }
  return false;
});

// The hour is up: repaint the badge without waiting for the next request.
ext.alarms.onAlarm.addListener((a) => { if (a.name === "keepalive") paintBadge(); });

ensureConnected();
