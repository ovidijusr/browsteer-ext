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
  const delays = [20, 40, 80, 150];
  let attempt = 0;
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    try { return await openControl(); } catch (e) {
      if (e instanceof Denied) throw e;
      await Bun.sleep(delays[Math.min(attempt++, delays.length - 1)]);
    }
  }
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
      "Snapshot lines `[N] role \"name\"` are actionable refs. Refs stay stable for the life of the page; use snapshot:'diff' after actions. " +
      "Prefer fast batched calls: browser_navigate({ url, snapshot:'interactive' }), browser_do (supports ref-based click/fill/fillForm/select/waitFor without Jev), browser_wait_for (never sleep blindly), and batch browser_fetch({ urls }) for multiple URLs.",
  },
);

const BROWSER_ARG = z.string().optional();
const ACTION_SNAPSHOT = z.enum(["none", "diff", "interactive", "full"]).optional();
const SETTLE_MS = z.number().int().min(0).max(10000).optional();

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
  title: "Pair browser",
  description: "Pair by popup key (or omit key in YOLO mode / pass browser name). Last paired is default.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    key: z.string().optional().describe("Popup key"),
    browser: z.string().optional().describe("YOLO browser name"),
  },
});

tool("browser_snapshot", {
  title: "Snapshot page",
  description: "Accessibility tree of active tab (`[N] role \"name\"` refs). Auto-applies saved filters and reductions.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    interactiveOnly: z.boolean().optional().describe("Actionable refs only"),
    raw: z.boolean().optional().describe("Bypass filters/reductions"),
    maxChars: z.number().int().min(500).max(200_000).optional(),
    viewportOnly: z.boolean().optional().describe("In-viewport only"),
  },
});

tool("browser_links", {
  title: "List links",
  description: "List page or [ref] subtree links as `label ⇢ url` with common prefix/suffix hoisted.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  },
});

tool("browser_form", {
  title: "Inspect form",
  description: "List form controls with live values, *checked, *required, *disabled, and errors (passwords masked). Uses page-lifetime refs.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional(),
  },
});

tool("browser_click", {
  title: "Click",
  description: "Click [ref] or viewport (x, y) from browser_scan; waits briefly to settle.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional(),
    confirm: z.boolean().optional().describe("Confirm irreversible control"),
    x: z.number().optional(),
    y: z.number().optional(),
    settle: z.number().int().min(0).max(5000).optional().describe("Settle ms (0=none)"),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_fill", {
  title: "Fill input",
  description: "Enter text into [ref]. Use type:true when frameworks ignore value-set.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int(),
    value: z.string(),
    type: z.boolean().optional().describe("Keyboard typing fallback"),
    commit: z.boolean().optional().describe("Blur after typing"),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_scan", {
  title: "Visual scan",
  description: "Hit-test viewport or [ref] grid for visible targets with refs and @x,y coords when snapshot misses a widget.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional(),
    step: z.number().int().min(6).max(80).optional(),
    limit: z.number().int().min(10).max(400).optional(),
  },
});

tool("browser_dialogs", {
  title: "Page dialogs",
  description: "Set one-shot policy for next confirm()/prompt() (alert auto-answered) and return seen dialog text.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    confirm: z.enum(["native", "accept", "dismiss"]).optional(),
    prompt: z.string().nullable().optional().describe("Next prompt() text (null=native)"),
  },
});

tool("browser_select", {
  title: "Select option",
  description: "Select native <select> [ref] option by label or value.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int(),
    value: z.string(),
    settleMs: SETTLE_MS,
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_upload", {
  title: "Upload file",
  description: "Attach file(s) from uploadDir (max 10 MB) to [ref]. Only upload when asked.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    ref: z.number().int(),
    file: z.string().optional(),
    files: z.array(z.string()).optional(),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_options", {
  title: "Select options",
  description: "List option labels of native <select> [ref].",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { ref: z.number().int() },
});

tool("browser_read", {
  title: "Read element",
  description: "Read text or live value of [ref].",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { ref: z.number().int() },
});

tool("browser_navigate", {
  title: "Navigate",
  description: "Load URL in active tab (waits for ready by default). Pass snapshot:'interactive'|'full' to return the page in one call.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    url: z.string().url(),
    wait: z.boolean().optional(),
    timeoutMs: z.number().int().min(100).max(30000).optional(),
    snapshot: z.enum(["none", "interactive", "full"]).optional(),
  },
});

tool("browser_wait_for", {
  title: "Wait for condition",
  description: "Event-driven wait via MutationObserver and network idle (pass at least one condition; all must match).",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    text: z.string().optional(),
    textGone: z.string().optional(),
    selector: z.string().optional(),
    selectorGone: z.string().optional(),
    enabled: z.union([z.string(), z.number().int()]).optional().describe("CSS selector or [ref]"),
    urlIncludes: z.string().optional(),
    networkIdleMs: z.number().int().min(100).max(10000).optional(),
    timeoutMs: z.number().int().min(100).max(30000).optional(),
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_fetch", {
  title: "Fetch with cookies",
  description: "Fetch 1 URL (`url`) or 1–100 in parallel (`urls`) with browser cookies. GET by default; supports saveTo/saveDir and extract ('json:path'|'regex:pat').",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    url: z.string().url().optional(),
    urls: z.array(z.union([
      z.string().url(),
      z.object({
        url: z.string().url(),
        saveTo: z.string().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        method: z.enum(["GET", "POST", "PUT", "PATCH"]).optional(),
        body: z.string().optional(),
      }),
    ])).min(1).max(100).optional(),
    concurrency: z.number().int().min(1).max(10).optional(),
    saveTo: z.string().optional(),
    saveDir: z.string().optional(),
    extract: z.string().optional().describe("'json:a.b.0' or 'regex:<pat>'"),
    maxBytes: z.number().int().min(1).max(100_000).optional(),
    preview: z.number().int().positive().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    method: z.enum(["GET", "POST", "PUT", "PATCH"]).optional(),
    body: z.string().optional(),
    fromPage: z.boolean().optional().describe("Run in tab with page Origin"),
  },
});

tool("browser_requests", {
  title: "Recent requests",
  description: "List recent XHR/fetch requests (last 300) to find API endpoints; pass clear:true before an action to isolate calls.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: {
    filter: z.string().optional().describe("URL regex"),
    limit: z.number().int().min(1).max(200).optional(),
    since: z.number().optional(),
    all: z.boolean().optional().describe("Include navigations"),
    clear: z.boolean().optional(),
  },
});

tool("browser_html", {
  title: "Raw HTML",
  description: "Return raw HTML (prefer browser_snapshot). Scope via [ref] and `up`; page via offset/maxBytes.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    ref: z.number().int().optional(),
    clean: z.boolean().optional(),
    up: z.number().int().optional(),
    offset: z.number().int().min(0).optional(),
    maxBytes: z.number().int().min(1).max(100_000).optional(),
  },
});

tool("browser_tabs", {
  title: "List tabs",
  description: "List open tabs on allowed sites (tabId, title, url, active).",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {},
});

tool("browser_tab", {
  title: "Manage tabs (YOLO)",
  description: "Open, close, or focus a tab (YOLO mode only). Open/focus pins the tab.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    action: z.enum(["open", "close", "focus"]),
    url: z.string().url().optional(),
    tabId: z.number().int().optional(),
    background: z.boolean().optional(),
    wait: z.boolean().optional(),
    timeoutMs: z.number().int().min(100).max(30000).optional(),
    snapshot: z.enum(["none", "interactive", "full"]).optional(),
  },
});

tool("browser_pin", {
  title: "Pin tab",
  description: "Lock actions onto tabId to prevent focus drift; omit tabId to unpin.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { tabId: z.number().int().optional() },
});

tool("browser_press", {
  title: "Press key",
  description: "Dispatch key (Enter, Tab, Escape, Arrow*, Backspace, or char) to [ref] or focused element.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    key: z.string(),
    ref: z.number().int().optional(),
    confirm: z.boolean().optional(),
    settleMs: SETTLE_MS,
    snapshot: ACTION_SNAPSHOT,
  },
});

tool("browser_pick", {
  title: "Pick element",
  description: "Show browser picker and wait up to 2 min for user click; returns CSS selector, match count, tag, text.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { hint: z.string().optional() },
});

tool("browser_save_filter", {
  title: "Save filter",
  description: "Save URL-matched snapshot pruning/extraction filter (`root`, `drop`, `dropText`, or `extract`).",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    name: z.string(),
    match: z.string().describe("URL glob"),
    root: z.string().optional(),
    drop: z.array(z.string()).optional(),
    dropText: z.array(z.string()).optional(),
    extract: z.object({
      item: z.string(),
      fields: z.array(z.object({ name: z.string(), sel: z.string().optional() })),
    }).optional(),
  },
});

tool("browser_find", {
  title: "Find element",
  description: "Resolve description(s) to [ref] via memos/lexical/semantic targeting. Single target supports act:'click'|'fill'.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    target: z.string().optional(),
    targets: z.array(z.string()).min(2).max(8).optional(),
    act: z.enum(["none", "click", "fill"]).optional(),
    value: z.string().optional(),
    fresh: z.boolean().optional(),
  },
});

const STEP = z.object({
  fillForm: z.record(z.string(), z.string()).optional().describe("ref->value map"),
  ref: z.number().int().optional(),
  fill: z.string().optional(),
  type: z.boolean().optional(),
  commit: z.boolean().optional(),
  select: z.string().optional(),
  click: z.union([z.boolean(), z.number().int(), z.object({ x: z.number(), y: z.number() })]).optional(),
  confirm: z.boolean().optional(),
  settle: z.number().int().min(0).max(5000).optional(),
  press: z.string().optional(),
  read: z.number().int().optional(),
  form: z.union([z.boolean(), z.number().int()]).optional(),
  upload: z.object({ ref: z.number().int(), file: z.string().optional(), files: z.array(z.string()).optional() }).optional(),
  waitFor: z.record(z.string(), z.unknown()).optional().describe("Same args as browser_wait_for"),
  navigate: z.string().optional(),
  wait: z.union([z.number().min(0).max(5000), z.boolean()]).optional(),
  timeoutMs: z.number().int().min(100).max(30000).optional(),
  find: z.string().optional(),
  fresh: z.boolean().optional(),
  pursue: z.string().optional(),
  maxSteps: z.number().int().min(1).max(12).optional(),
});

tool("browser_do", {
  title: "Run steps",
  description:
    "Run 1–50 steps in one call (fillForm, ref+fill/select, click, press, read, form, upload, waitFor, navigate, find, pursue, wait). Consecutive DOM steps coalesce into one batch.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    steps: z.array(STEP).min(1).max(50),
    continue: z.boolean().optional(),
    finalSnapshot: z.enum(["diff", "interactive", "full", "none"]).optional(),
  },
});

tool("browser_compare", {
  title: "Compare browsers",
  description: "Run optional steps in each paired browser and diff URL, title, form state, and optional text/snapshot.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    browsers: z.array(z.string()).min(2).max(6).optional(),
    steps: z.array(z.record(z.string(), z.unknown())).min(1).max(30).optional().describe("Same step objects as browser_do"),
    check: z.enum(["form", "text", "snapshot"]).optional(),
    continue: z.boolean().optional(),
  },
});

tool("browser_memos", {
  title: "Target memos",
  description: "List or clear cached browser_find memos.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    host: z.string().optional(),
    clear: z.union([z.boolean(), z.string()]).optional().describe("true=all, string=host"),
  },
});

tool("browser_pursue", {
  title: "Pursue goal",
  description: "Multi-hop click-only navigation toward a goal (default 6, max 12 hops). Stops on reached, blocker, low confidence, or irreversible click.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    goal: z.string(),
    maxSteps: z.number().int().min(1).max(12).optional(),
    finalSnapshot: z.boolean().optional(),
  },
});

tool("browser_list_filters", {
  title: "List filters",
  description: "List saved pruning filters.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {},
});

tool("browser_delete_filter", {
  title: "Delete filter",
  description: "Delete a saved pruning filter by name.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { name: z.string() },
});

// Strip Zod v4 / JSON Schema serializer bloat from tools/list responses.
function stripSchemaBloat(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripSchemaBloat);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$schema" || k === "propertyNames") continue;
    if (k === "additionalProperties" && v === false) continue;
    if (k === "required" && Array.isArray(v) && v.length === 0) continue;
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
