// Browsteer MCP SHIM — what Claude Code spawns per session. `bun run setup`
// registers it once (claude mcp add -s user browsteer -- <bun> run <repo>/bridge/mcp.ts).
//
// It binds no port and holds no browser logic. It exposes the browser_* tools and
// forwards each call to the shared hub (hub.ts) over a control WebSocket. On first
// use it lazily spawns the hub DETACHED so the hub outlives this session and the
// extension stays paired. Many shims (sessions) share one hub.
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn as nodeSpawn } from "node:child_process";
import { readToken } from "./security";
import { VERSION, cmpVersion } from "./version";

const HUB_URL = `ws://127.0.0.1:${process.env.BRIDGE_PORT ?? 8787}`;
const HUB_PATH = fileURLToPath(new URL("./hub.ts", import.meta.url));

type PendingCall = {
  resolve: (m: any) => void;
  timer: ReturnType<typeof setTimeout>;
  onProgress?: (m: { progress: number; total?: number; message?: string }) => void;
  cleanup?: () => void;
};

let ws: WebSocket | null = null;
let ensuring: Promise<void> | null = null;
const pending = new Map<string, PendingCall>();
let seq = 0;
// Set when the hub runs newer code than this session loaded: every reply then says to restart the session.
let staleNote = "";
// A newer shim restarts an older hub once. Once only, so a checkout that went backwards cannot loop.
let restartedHub = false;

class Denied extends Error {}
const failAll = (text: string) => {
  for (const [id, w] of pending) {
    clearTimeout(w.timer);
    w.cleanup?.();
    pending.delete(id);
    w.resolve({ id, ok: false, text });
  }
};

/** Connect and say hello. Resolves with the hub's version, or null for a hub too old to report one. */
function openControl(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(HUB_URL);
    let settled = false;
    let legacyTo: ReturnType<typeof setTimeout> | undefined;
    const done = (v: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(to);
      if (legacyTo) clearTimeout(legacyTo);
      ws = sock;
      resolve(v);
    };
    const to = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (legacyTo) clearTimeout(legacyTo);
      try { sock.close(); } catch {}
      reject(new Error("connect timeout"));
    }, 2000);
    sock.onopen = () => {
      sock.send(JSON.stringify({ type: "hello", role: "control", token: readToken(), version: VERSION }));
      clearTimeout(to);
      // Hubs from before 2.0.0 never answer the hello; give a current one a moment to.
      legacyTo = setTimeout(() => done(null), 1500);
    };
    sock.onmessage = (ev) => {
      let m: any; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.type === "welcome") return done(typeof m.version === "string" ? m.version : null);
      if (m.type === "denied") {
        const text = `The Browsteer hub refused this session: ${m.reason} Restart the hub (bun run hub:stop) and try again.`;
        console.error(`[browsteer] ${text}`);
        if (!settled) {
          settled = true;
          clearTimeout(to);
          if (legacyTo) clearTimeout(legacyTo);
          reject(new Denied(text));
        } else failAll(text);
        return;
      }
      if (m.type === "progress") {
        const p = pending.get(m.id);
        if (p?.onProgress) p.onProgress(m);
        return;
      }
      const p = pending.get(m.id); if (!p) return;
      clearTimeout(p.timer);
      p.cleanup?.();
      pending.delete(m.id);
      p.resolve(m);
    };
    sock.onclose = () => {
      if (!settled) {
        settled = true;
        clearTimeout(to);
        if (legacyTo) clearTimeout(legacyTo);
        reject(new Error("hub closed before welcome"));
        return;
      }
      if (ws !== sock) return;
      ws = null;
      // A hub restart (e.g. after an update) must not leave calls waiting for the 130 s timeout.
      failAll("The Browsteer hub restarted while this call was running. Run it again.");
    };
    sock.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(to);
        if (legacyTo) clearTimeout(legacyTo);
        reject(new Error("connect error"));
      }
    };
  });
}

function spawnHub() {
  // Detached so it survives this session; the hub singleton-guards itself.
  try { const c = nodeSpawn(process.execPath, ["run", HUB_PATH], { detached: true, stdio: "ignore" }); c.unref(); } catch {}
}

async function waitForHub(): Promise<string | null> {
  const end = Date.now() + 6000;
  while (Date.now() < end) { try { return await openControl(); } catch (e) { if (e instanceof Denied) throw e; await Bun.sleep(200); } }
  throw new Error("could not reach or start the browsteer hub");
}

/** The hub keeps running across sessions, so after `bun run update` it can be older or newer than this shim. */
async function checkVersion(hubVersion: string | null): Promise<void> {
  const d = hubVersion ? cmpVersion(hubVersion, VERSION) : -1;
  if (d > 0) {
    staleNote = `\n⚠ This Claude Code session loaded Browsteer v${VERSION}, but the hub runs v${hubVersion}. Start a new Claude Code session to get the current browser tools.`;
    return;
  }
  staleNote = "";
  if (d === 0 || restartedHub) return;
  // The hub runs older code than is on disk now: replace it with the current one.
  restartedHub = true;
  console.error(`[browsteer] hub is v${hubVersion ?? "<2.0.0"}, this session is v${VERSION}: restarting the hub`);
  try { ws?.send(JSON.stringify({ type: "shutdown", token: readToken() })); } catch {}
  ws = null;
  await Bun.sleep(400);
  spawnHub();
  const v = await waitForHub();
  if (v !== VERSION) console.error(`[browsteer] hub restarted but reports v${v ?? "?"}`);
}

async function ensureHub(): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  if (ensuring) return ensuring;
  ensuring = (async () => {
    let v: string | null;
    try { v = await openControl(); } catch (e) { if (e instanceof Denied) throw e; spawnHub(); v = await waitForHub(); }
    await checkVersion(v);
  })().finally(() => { ensuring = null; });
  return ensuring;
}

async function forward(op: string, args: Record<string, unknown>, extra?: any): Promise<{ ok: boolean; text: string }> {
  if (extra?.signal?.aborted) return { ok: false, text: "Cancelled." };
  try { await ensureHub(); } catch (e: any) { return { ok: false, text: e?.message ?? "hub unavailable" }; }
  if (!ws) return { ok: false, text: "browsteer hub unavailable" };
  if (extra?.signal?.aborted) return { ok: false, text: "Cancelled." };
  const id = `${op}-${++seq}`;
  const progressToken = extra?._meta?.progressToken;
  const onProgress = progressToken !== undefined && typeof extra?.sendNotification === "function"
    ? (m: { progress: number; total?: number; message?: string }) => {
        extra.sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress: m.progress, total: m.total, message: m.message },
        }).catch(() => {});
      }
    : undefined;
  const r = await new Promise<{ ok: boolean; text: string }>((resolve) => {
    const signal: AbortSignal | undefined = extra?.signal;
    let onAbort: (() => void) | undefined;
    const cleanup = () => { if (signal && onAbort) signal.removeEventListener("abort", onAbort); };
    const timer = setTimeout(() => {
      cleanup();
      pending.delete(id);
      try { ws?.send(JSON.stringify({ type: "cancel", id })); } catch {}
      resolve({ ok: false, text: `hub timeout on '${op}'` });
    }, 130_000);
    if (signal) {
      onAbort = () => {
        if (!pending.has(id)) return;
        clearTimeout(timer);
        cleanup();
        pending.delete(id);
        try { ws?.send(JSON.stringify({ type: "cancel", id })); } catch {}
        resolve({ ok: false, text: "Cancelled." });
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pending.set(id, { resolve: (m: any) => resolve({ ok: m.ok, text: m.text }), timer, onProgress, cleanup });
    try {
      ws!.send(JSON.stringify({ id, op, params: args }));
    } catch (e: any) {
      clearTimeout(timer);
      cleanup();
      pending.delete(id);
      resolve({ ok: false, text: `failed to send '${op}' to hub: ${e?.message ?? e}` });
    }
  });
  return staleNote ? { ok: r.ok, text: r.text + staleNote } : r;
}

const mcp = new McpServer(
  { name: "browsteer", version: VERSION },
  {
    instructions:
      "Browsteer drives the user's real signed-in browser (Chrome, Edge, Brave, Firefox). " +
      "In YOLO mode (red toolbar icon), no pairing key is needed — call any browser_* tool directly (or pass browser:'firefox' if multiple YOLO browsers are open); otherwise call browser_pair({ key }) first. " +
      "Snapshot lines `[N] role \"name\"` are actionable refs valid until the next DOM change/navigation. " +
      "Prefer fast batched calls: browser_navigate({ url, snapshot:'interactive' }), browser_do (supports ref-based click/fill/fillForm/select/waitFor without Jev), browser_wait_for (never sleep blindly), and batch browser_fetch({ urls }) for multiple URLs.",
  },
);

const BROWSER_ARG = z.string().optional().describe("Browser name or key");
const ACTION_SNAPSHOT = z.enum(["none", "diff", "interactive", "full"]).optional().describe("Post-action diff/snapshot");

function tool(name: string, config: any) {
  const op = name.replace(/^browser_/, "");
  // pair takes key/browser itself, and compare names its own browsers.
  if (name !== "browser_pair" && name !== "browser_compare") {
    config = { ...config, inputSchema: { ...(config.inputSchema ?? {}), browser: BROWSER_ARG } };
  }
  mcp.registerTool(name, config, async (args: any, extra?: any) => {
    const r = await forward(op, args ?? {}, extra);
    return { isError: !r.ok, content: [{ type: "text", text: r.text }] };
  });
}

tool("browser_pair", {
  title: "Pair with a browser",
  description:
    "Select a browser by pairing key (e.g. 'bst-ab12-cd34-ef56') or omit key in YOLO mode (or pass browser name). Call once per browser; last paired is default.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    key: z.string().optional().describe("Pairing key from popup"),
    browser: z.string().optional().describe("YOLO browser name"),
  },
});

tool("browser_snapshot", {
  title: "Snapshot page",
  description:
    "Compact accessibility tree of the active tab (`[N] role \"name\"` refs valid until next DOM change). Auto-applies saved filters and reductions (raw:true bypasses).",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    interactiveOnly: z.boolean().optional().describe("Actionable refs only (cheapest)"),
    raw: z.boolean().optional().describe("Bypass filters and reductions"),
    maxChars: z.number().int().min(500).max(200_000).optional().describe("Cap tree length in chars"),
    viewportOnly: z.boolean().optional().describe("Only in-viewport elements"),
  },
});

tool("browser_links", {
  title: "List links",
  description: "List page (or [ref] subtree) links as `label ⇢ url` with shared prefix/suffix hoisted.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional().describe("Scope to element subtree"),
    limit: z.number().int().optional().describe("Max links (default 200)"),
  },
});

tool("browser_form", {
  title: "Inspect form state",
  description: "List form controls with live values, *checked, selected option, *required, *disabled, and errors (passwords masked). Reassigns refs.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional().describe("Scope to form/container ref"),
  },
});

tool("browser_click", {
  title: "Click element",
  description: "Click [ref] or viewport (x, y) from browser_scan. Waits briefly to settle; if nothing changed, escalate to browser_scan.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional().describe("Element ref"),
    confirm: z.boolean().optional().describe("Confirm irreversible control"),
    x: z.number().optional().describe("Viewport x px"),
    y: z.number().optional().describe("Viewport y px"),
    settle: z.number().int().min(0).max(5000).optional().describe("Settle cap ms (default 800, 0 = none)"),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_fill", {
  title: "Fill input",
  description: "Enter text into [ref]. Set type:true for keyboard-style typing fallback when frameworks ignore value-set.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().describe("Element ref"),
    value: z.string().describe("Text to enter"),
    type: z.boolean().optional().describe("Keyboard typing fallback"),
    commit: z.boolean().optional().describe("Blur after typing"),
  },
});

tool("browser_scan", {
  title: "Visual scan (fallback)",
  description: "Hit-test viewport (or [ref]) grid to list visible targets with refs and @x,y coordinates when snapshot misses a widget.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional().describe("Scope to element box"),
    step: z.number().int().min(6).max(80).optional().describe("Grid spacing px (default 16)"),
    limit: z.number().int().min(10).max(400).optional().describe("Max targets (default 120)"),
  },
});

tool("browser_dialogs", {
  title: "Answer page dialogs",
  description: "Set one-shot policy for next confirm()/prompt() (alert auto-answered) and return seen dialog text.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    confirm: z.enum(["native", "accept", "dismiss"]).optional().describe("Next confirm() policy"),
    prompt: z.string().nullable().optional().describe("Next prompt() text (null = native)"),
  },
});

tool("browser_select", {
  title: "Select dropdown option",
  description: "Select a native <select> [ref] option by label or value. Use browser_click for custom dropdowns.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().describe("Combobox ref"),
    value: z.string().describe("Option label or value"),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_upload", {
  title: "Upload file",
  description: "Attach file(s) from uploadDir (default ~/Downloads/browsteer-upload, max 10 MB) to [ref]. Only upload when asked.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().describe("File input/button/drop-zone ref"),
    file: z.string().optional().describe("File name in uploadDir"),
    files: z.array(z.string()).optional().describe("Multiple file names in uploadDir"),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_options", {
  title: "List dropdown options",
  description: "List option labels of a native <select> [ref].",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { ref: z.number().int().describe("Combobox ref") },
});

tool("browser_read", {
  title: "Read element",
  description: "Read the text or live value of a single element [ref] without a full snapshot.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { ref: z.number().int().describe("Element ref") },
});

tool("browser_navigate", {
  title: "Navigate",
  description:
    "Load a URL in the active tab, waiting for ready by default. Pass snapshot:'interactive' or 'full' to return the loaded page in the same call.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    url: z.string().url().describe("URL to load"),
    wait: z.boolean().optional().describe("Wait for tab ready (default true)"),
    timeoutMs: z.number().int().min(100).max(30000).optional().describe("Ready wait cap ms (default 8000)"),
    snapshot: z.enum(["none", "interactive", "full"]).optional().describe("Return inline snapshot after load"),
  },
});

tool("browser_wait_for", {
  title: "Wait for page condition",
  description:
    "Event-driven wait via MutationObserver and network idle (never sleep blindly). Pass at least one condition; all specified conditions must be met.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    text: z.string().optional().describe("Wait until page text includes this"),
    textGone: z.string().optional().describe("Wait until this text disappears"),
    selector: z.string().optional().describe("Wait until CSS selector matches"),
    selectorGone: z.string().optional().describe("Wait until CSS selector matches nothing"),
    enabled: z.union([z.string(), z.number().int()]).optional().describe("Wait until CSS selector or [ref] is enabled"),
    urlIncludes: z.string().optional().describe("Wait until URL contains this substring"),
    networkIdleMs: z.number().int().min(100).max(10000).optional().describe("Wait until no tab requests for N ms"),
    timeoutMs: z.number().int().min(100).max(30000).optional().describe("Timeout ms (default 10000, max 30000)"),
    snapshot: z.enum(["none", "interactive", "full"]).optional().describe("Return inline snapshot once matched"),
  },
});

tool("browser_fetch", {
  title: "Fetch URL(s) with browser cookies",
  description:
    "Fetch one URL (`url`) or up to 100 URLs in parallel (`urls`) using the browser's signed-in cookies. " +
    "Defaults to GET (non-GET requires fetchWrite:true in config.json). Supports inline text, saveTo/saveDir under downloadDir, and extract ('json:path' or 'regex:pat').",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    url: z.string().url().optional().describe("Single absolute URL"),
    urls: z.array(z.union([
      z.string().url(),
      z.object({
        url: z.string().url(),
        saveTo: z.string().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        method: z.enum(["GET", "POST", "PUT", "PATCH"]).optional(),
        body: z.string().optional(),
      }),
    ])).min(1).max(100).optional().describe("Batch of 1–100 URLs fetched in parallel"),
    concurrency: z.number().int().min(1).max(10).optional().describe("Batch concurrency (default 6, max 10)"),
    saveTo: z.string().optional().describe("Single-URL save path under downloadDir"),
    saveDir: z.string().optional().describe("Batch save subfolder under downloadDir"),
    extract: z.string().optional().describe("Extract from text: 'json:a.b.0' or 'regex:<pat>'"),
    maxBytes: z.number().int().positive().optional().describe("Inline text cap (default 50000)"),
    preview: z.number().int().positive().optional().describe("With saveTo: leading bytes echoed (default 600)"),
    headers: z.record(z.string(), z.string()).optional().describe("Extra request headers"),
    method: z.enum(["GET", "POST", "PUT", "PATCH"]).optional().describe("Default GET; non-GET needs fetchWrite"),
    body: z.string().optional().describe("Raw body for non-GET"),
    fromPage: z.boolean().optional().describe("Run in pinned/active tab with page Origin"),
  },
});

tool("browser_requests", {
  title: "Recent XHR/fetch requests",
  description:
    "List recent XHR/fetch requests (last 300) fired by pages to discover API endpoints/params for browser_fetch. Pass clear:true before an action to isolate its calls.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    filter: z.string().optional().describe("URL regex filter"),
    limit: z.number().int().positive().optional().describe("Max entries (default 40)"),
    since: z.number().optional().describe("Only after epoch-ms timestamp"),
    all: z.boolean().optional().describe("Include page navigations"),
    clear: z.boolean().optional().describe("Clear log after returning"),
  },
});

tool("browser_html", {
  title: "Get raw HTML (escape hatch)",
  description:
    "Return raw HTML (expensive — prefer browser_snapshot). Pass [ref] (and optional `up`) to scope to a subtree; pages via offset/maxBytes.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional().describe("Scope to this element's subtree"),
    clean: z.boolean().optional().describe("Strip script/style/svg/link/iframe (default true)"),
    up: z.number().int().optional().describe("Climb N ancestors from ref"),
    offset: z.number().int().optional().describe("Start byte offset (default 0)"),
    maxBytes: z.number().int().optional().describe("Max bytes (default 50000)"),
  },
});

tool("browser_tabs", {
  title: "List open tabs",
  description: "List open tabs on allowed sites (tabId, title, url, active). Use with browser_pin to lock onto a tab.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {},
});

tool("browser_tab", {
  title: "Open, close or switch tabs (YOLO only)",
  description:
    "Open, close, or focus a tab (requires YOLO mode; otherwise use browser_navigate). Open/focus pins the tab; open waits for ready by default and supports inline snapshot.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    action: z.enum(["open", "close", "focus"]).describe("Tab action"),
    url: z.string().url().optional().describe("open: URL (default about:blank)"),
    tabId: z.number().int().optional().describe("close/focus: tab id"),
    background: z.boolean().optional().describe("open: don't steal focus"),
    wait: z.boolean().optional().describe("open: wait for tab ready (default true)"),
    timeoutMs: z.number().int().min(100).max(30000).optional().describe("open: ready wait cap ms (default 8000)"),
    snapshot: z.enum(["none", "interactive", "full"]).optional().describe("open: inline snapshot after load"),
  },
});

tool("browser_pin", {
  title: "Pin / unpin target tab",
  description:
    "Lock actions onto tabId so focus changes can't cause drift; omit tabId to unpin (disables auto-pin for this session).",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { tabId: z.number().int().optional().describe("Tab id; omit to unpin") },
});

tool("browser_press", {
  title: "Press key",
  description:
    "Dispatch a key (Enter, Tab, Escape, Arrow*, Backspace, or char) to [ref] or the focused element.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    key: z.string().describe("Key name or single character"),
    ref: z.number().int().optional().describe("Target ref (omit for focused element)"),
    confirm: z.boolean().optional().describe("Required for irreversible submits after user approval"),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_pick", {
  title: "Pick element (user clicks)",
  description:
    "Show a picker in the browser and wait up to 2 min for the user to click an element; returns its CSS selector, match count, tag, and text.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { hint: z.string().optional().describe("Note on what to ask the user to click") },
});

tool("browser_save_filter", {
  title: "Save pruning filter",
  description:
    "Save or update a URL-matched pruning/extraction filter auto-applied by browser_snapshot (`root`, `drop`, `dropText`, or structured `extract` rows with implicit trailing url).",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    name: z.string().describe("Stable filter id"),
    match: z.string().describe("URL glob"),
    root: z.string().optional().describe("CSS selector to keep"),
    drop: z.array(z.string()).optional().describe("CSS selectors to remove"),
    dropText: z.array(z.string()).optional().describe("Text patterns to drop"),
    extract: z.object({
      item: z.string().describe("Repeating item CSS selector"),
      fields: z.array(z.object({ name: z.string(), sel: z.string().optional() })).describe("Relative field selectors"),
    }).optional().describe("Emit compact positional rows + implicit url"),
  },
});

tool("browser_find", {
  title: "Find (and act on) elements by description",
  description:
    "Resolve plain-language target description(s) to [ref] via memos/lexical match or semantic targeting. Single target supports act:'click'|'fill' (irreversible controls refused).",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    target: z.string().optional().describe("Single target description"),
    targets: z.array(z.string()).min(2).max(8).optional().describe("Multiple targets in one request (shortlist only)"),
    act: z.enum(["none", "click", "fill"]).optional().describe("Action on confident top match (default 'none')"),
    value: z.string().optional().describe("Text when act:'fill'"),
    fresh: z.boolean().optional().describe("Bypass memos/lexical and ask model"),
  },
});

const WAIT_FOR_STEP = z.object({
  text: z.string().optional(),
  textGone: z.string().optional(),
  selector: z.string().optional(),
  selectorGone: z.string().optional(),
  enabled: z.union([z.string(), z.number().int()]).optional(),
  urlIncludes: z.string().optional(),
  networkIdleMs: z.number().int().min(100).max(10000).optional(),
  timeoutMs: z.number().int().min(100).max(30000).optional(),
});

const STEP = z.object({
  // Jev-free / ref-based verbs (pure-DOM consecutive steps coalesce into one batch message)
  fillForm: z.record(z.string(), z.string()).optional().describe("Map of ref -> value filled in one batch"),
  ref: z.number().int().optional().describe("Target [ref] for fill, select, or press"),
  fill: z.string().optional().describe("Text to enter (with ref or find)"),
  type: z.boolean().optional().describe("Keyboard typing mode for fill/fillForm"),
  commit: z.boolean().optional().describe("Blur after typing"),
  select: z.string().optional().describe("Option label/value (with ref)"),
  click: z.union([z.boolean(), z.number().int(), z.object({ x: z.number(), y: z.number() })]).optional().describe("Ref, {x,y} coords, or true (with find)"),
  confirm: z.boolean().optional().describe("Confirm irreversible click/press"),
  settle: z.number().int().min(0).max(5000).optional().describe("Click/press settle ms (0 enables batching)"),
  press: z.string().optional().describe("Key to press (optional ref)"),
  read: z.number().int().optional().describe("Read text/value of [ref]"),
  form: z.union([z.boolean(), z.number().int()]).optional().describe("Inspect form (true or container ref)"),
  upload: z.object({ ref: z.number().int(), file: z.string().optional(), files: z.array(z.string()).optional() }).optional().describe("Upload file(s) from uploadDir"),
  waitFor: WAIT_FOR_STEP.optional().describe("Event-driven wait condition"),
  // Navigation & semantic verbs
  navigate: z.string().optional().describe("URL to load"),
  wait: z.union([z.number(), z.boolean()]).optional().describe("Sleep ms (max 5000), or ready-wait flag with navigate"),
  timeoutMs: z.number().int().min(100).max(30000).optional().describe("Ready-wait timeout for navigate"),
  find: z.string().optional().describe("Semantic target (clicks unless fill is set)"),
  fresh: z.boolean().optional().describe("Bypass memo/lexical for find"),
  pursue: z.string().optional().describe("Multi-hop goal (click-only)"),
  maxSteps: z.number().int().min(1).max(12).optional(),
});

tool("browser_do", {
  title: "Run scripted steps in one call",
  description:
    "Run up to 50 steps in one call: ref-based Jev-free verbs (fillForm, ref+fill/select, click ref/{x,y}, press, read, form, upload, waitFor) plus navigate/find/pursue/wait. " +
    "Consecutive pure-DOM steps and fillForm coalesce into a single content-script batch; stops on first error unless continue:true.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    steps: z.array(STEP).min(1).max(50),
    continue: z.boolean().optional().describe("Continue after a failed step"),
    finalSnapshot: z.boolean().optional().describe("Append final interactive snapshot (default true)"),
  },
});

tool("browser_compare", {
  title: "Compare a page across browsers",
  description:
    "Run optional steps in each paired browser and diff final URL, title, form state, and (optionally) page text or full snapshot. Ref numbers are ignored; browser refusals are reported separately.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    browsers: z.array(z.string()).min(2).max(6).optional().describe("Browsers by name or key (default: all paired)"),
    steps: z.array(STEP).max(50).optional().describe("Optional browser_do steps to run first"),
    check: z.enum(["form", "text", "snapshot"]).optional().describe("Diff scope (default 'form')"),
    continue: z.boolean().optional().describe("Continue a browser's steps after error"),
  },
});

tool("browser_memos", {
  title: "List or clear target memos",
  description: "List or clear cached browser_find memos (role/name shortcuts per host).",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    host: z.string().optional().describe("Filter by host"),
    clear: z.union([z.boolean(), z.string()]).optional().describe("true = clear all; string = clear that host"),
  },
});

tool("browser_pursue", {
  title: "Browse toward a goal (click-only)",
  description:
    "Multi-hop click-only navigation toward a destination goal using semantic targeting (default 6, max 12 hops). Stops on goal reached, human blocker, low confidence, or irreversible click.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    goal: z.string().describe("Destination or outcome to reach"),
    maxSteps: z.number().int().min(1).max(12).optional().describe("Click budget (default 6)"),
    finalSnapshot: z.boolean().optional().describe("Append interactive snapshot at end"),
  },
});

tool("browser_list_filters", {
  title: "List pruning filters",
  description: "List saved pruning filters.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {},
});

tool("browser_delete_filter", {
  title: "Delete pruning filter",
  description: "Delete a saved pruning filter by name.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { name: z.string().describe("Filter name") },
});

// Strip Zod v4 / JSON Schema serializer bloat from tools/list responses.
function stripSchemaBloat(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripSchemaBloat);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$schema") continue;
    if (k === "minimum" && v === Number.MIN_SAFE_INTEGER) continue;
    if (k === "maximum" && v === Number.MAX_SAFE_INTEGER) continue;
    out[k] = stripSchemaBloat(v);
  }
  return out;
}

const requestHandlers = (mcp.server as any)._requestHandlers as Map<string, (req: any, extra: any) => Promise<any>> | undefined;
const origListTools = requestHandlers?.get("tools/list");
if (requestHandlers && origListTools) {
  requestHandlers.set("tools/list", async (req: any, extra: any) => {
    const res = await origListTools(req, extra);
    if (Array.isArray(res?.tools)) {
      for (const t of res.tools) {
        if (t?.inputSchema) t.inputSchema = stripSchemaBloat(t.inputSchema);
      }
    }
    return res;
  });
}

await mcp.connect(new StdioServerTransport());
console.error("[browsteer] MCP shim ready (forwards to hub)");
