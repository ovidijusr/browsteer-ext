// Reproducible Browsteer performance benchmark — run with: bun run test/bench-perf.ts
// Measures:
//   1. DOM snapshot() latency + expensive DOM API call counts on a 900-element SPA listing page
//   2. MCP tools/list wire & LLM-facing byte/token footprint
//   3. Hub round-trip counts (extension ops + wall-clock ms) for forms, batch fetch, navigate+snapshot
import { Window } from "happy-dom";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../extension/src/snapshot";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function buildListingHtml(cards = 80): string {
  const rows: string[] = [];
  for (let i = 1; i <= cards; i++) {
    rows.push(
      `<article class="card" data-id="${i}" style="cursor:pointer">` +
        `<div class="thumb"><img src="/img/${i}.jpg" alt="Car ${i}" style="cursor:pointer" /></div>` +
        `<div class="body">` +
          `<h3><a href="https://shop.example/item/${i}">BMW i4 eDrive40 M Sport #${i}</a></h3>` +
          `<div class="meta"><span>2024</span><span>${12_000 + i * 310} km</span><span>${41_500 + i * 100} EUR</span></div>` +
          `<div class="tags"><span class="tag">EV</span><span class="tag">HUD</span><span class="tag">AWD</span></div>` +
          `<div class="actions"><button type="button">Compare</button><button type="button" class="fav">Save</button></div>` +
        `</div>` +
      `</article>`,
    );
  }
  return `<!doctype html><html><head><title>Listings</title><style>.card:hover{cursor:pointer}.fav:hover{cursor:pointer}.nav-item{cursor:pointer}</style></head><body>` +
    `<header><nav><a href="/">Home</a><a href="/search">Search</a><a href="/saved">Saved</a><input type="search" placeholder="Search cars" /></nav></header>` +
    `<main><h1>Electric cars (${cards})</h1><form id="f"><input name="make" value="BMW" /><input name="price" /><select name="sort"><option>Price asc</option><option>Newest</option></select><button type="submit">Apply</button></form><section class="results">${rows.join("")}</section></main>` +
    `<footer><a href="/terms">Terms</a><a href="/privacy">Privacy</a></footer></body></html>`;
}

function benchDomSnapshot() {
  const win = new Window({ url: "https://shop.example/search" });
  win.document.write(buildListingHtml(80));
  const doc = win.document as unknown as Document;
  const g = globalThis as any;
  const prevWin = g.window, prevDoc = g.document, prevEl = g.Element, prevHtml = g.HTMLElement, prevNode = g.Node, prevGCS = g.getComputedStyle;
  g.window = win; g.document = doc; g.Element = win.Element; g.HTMLElement = win.HTMLElement; g.Node = win.Node;

  const counts = { getComputedStyle: 0, getBoundingClientRect: 0, matches: 0, querySelector: 0, closest: 0 };
  const origGCS = win.getComputedStyle.bind(win) as (el: any, pseudo?: any) => any;
  const wrappedGCS = (el: any, pseudo?: any) => { counts.getComputedStyle++; return pseudo !== undefined ? origGCS(el, pseudo) : origGCS(el); };
  (win as any).getComputedStyle = wrappedGCS;
  g.getComputedStyle = wrappedGCS;

  const origRect = (win.Element.prototype as any).getBoundingClientRect;
  (win.Element.prototype as any).getBoundingClientRect = function (...a: any[]) {
    counts.getBoundingClientRect++;
    const r = origRect.apply(this, a);
    // happy-dom returns 0x0 rects; fake realistic non-zero layout boxes so isVisible doesn't short-circuit
    return r.width || r.height ? r : { x: 10, y: 10, top: 10, left: 10, right: 110, bottom: 40, width: 100, height: 30 };
  };
  const origMatches = (win.Element.prototype as any).matches;
  (win.Element.prototype as any).matches = function (...a: any[]) { counts.matches++; return origMatches.apply(this, a); };
  const origQS = (win.Element.prototype as any).querySelector;
  (win.Element.prototype as any).querySelector = function (...a: any[]) { counts.querySelector++; return origQS.apply(this, a); };
  const origClosest = (win.Element.prototype as any).closest;
  (win.Element.prototype as any).closest = function (...a: any[]) { counts.closest++; return origClosest.apply(this, a); };

  const totalElements = doc.querySelectorAll("*").length;
  // Warmup
  snapshot(doc, { interactiveOnly: false });
  // Instrumented single pass
  for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] = 0;
  const sample = snapshot(doc, { interactiveOnly: false });
  const instrumentedCounts = { ...counts };

  // Timing (10 iterations)
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    snapshot(doc, { interactiveOnly: false });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const medianMs = Number(times[Math.floor(times.length / 2)].toFixed(2));

  // Instrumented interactive-only pass
  for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] = 0;
  const sampleInt = snapshot(doc, { interactiveOnly: true });
  const interactiveCounts = { ...counts };
  const intTimes: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    snapshot(doc, { interactiveOnly: true });
    intTimes.push(performance.now() - t0);
  }
  intTimes.sort((a, b) => a - b);
  const interactiveMedianMs = Number(intTimes[Math.floor(intTimes.length / 2)].toFixed(2));

  g.window = prevWin; g.document = prevDoc; g.Element = prevEl; g.HTMLElement = prevHtml; g.Node = prevNode; g.getComputedStyle = prevGCS;
  win.close();
  return {
    totalElements,
    refs: sample.count,
    treeBytes: Buffer.byteLength(sample.tree),
    medianMs,
    domApiCalls: instrumentedCounts,
    interactiveOnly: {
      refs: sampleInt.count,
      treeBytes: Buffer.byteLength(sampleInt.tree),
      medianMs: interactiveMedianMs,
      domApiCalls: interactiveCounts,
    },
  };
}

async function benchMcpToolsList() {
  const proc = Bun.spawn(["bun", "run", "bridge/mcp.ts"], { cwd: ROOT, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const send = (msg: object) => { proc.stdin.write(JSON.stringify(msg) + "\n"); };
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const nextJson = async () => {
    while (true) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) { const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (line) return JSON.parse(line); continue; }
      const { value, done } = await reader.read();
      if (done) throw new Error("EOF");
      buf += dec.decode(value);
    }
  };
  try {
    const t0 = performance.now();
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "bench", version: "1.0" } } });
    const init = await nextJson();
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const list = await nextJson();
    const coldInitMs = Math.round(performance.now() - t0);
    const wireBytes = Buffer.byteLength(JSON.stringify(list.result));
    const llmFacing = list.result.tools.map((t: any) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
    const llmBytes = Buffer.byteLength(JSON.stringify(llmFacing));
    const instructionsBytes = Buffer.byteLength(String(init.result?.instructions ?? ""));
    return { tools: list.result.tools.length, coldInitMs, wireBytes, llmBytes, instructionsBytes, estTokensPerTurn: Math.round((llmBytes + instructionsBytes) / 4) };
  } finally {
    try { proc.stdin.end(); proc.kill(); await proc.exited; } catch {}
  }
}

async function benchHubOps() {
  const port = 8860 + Math.floor(Math.random() * 40);
  const dbDir = mkdtempSync(join(tmpdir(), "browsteer-bench-"));
  const key = "bst-bnch-0001-aaaa";
  const hub = Bun.spawn(["bun", "run", "bridge/hub.ts"], {
    cwd: ROOT,
    env: { ...process.env, BRIDGE_PORT: String(port), BROWSTEER_DB_DIR: dbDir, BROWSTEER_JEV: "0" },
    stdout: "ignore",
    stderr: "ignore",
  });
  let ext: WebSocket | null = null, ctl: WebSocket | null = null;
  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}`)).ok) break; } catch { await Bun.sleep(50); }
    }
    const token = readFileSync(join(dbDir, "token"), "utf8").trim();
    let extOps = 0;
    ext = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" } } as any);
    await new Promise<void>((res, rej) => { ext!.onopen = () => res(); ext!.onerror = () => rej(new Error("ext")); });
    ext.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      extOps++;
      if (req.op === "batch") {
        const results = (req.params.steps ?? []).map((s: any) => ({ ok: true, op: s.op, summary: `${s.op} ok`, value: s.op === "read" ? "OK" : undefined }));
        ext!.send(JSON.stringify({ id: req.id, ok: true, result: { results, url: "https://shop.example/form", title: "Form", tabId: 1 } }));
        return;
      }
      if (req.op === "fetchBatch") {
        const results = (req.params.items ?? []).map((it: any, idx: number) => ({ ok: true, url: it.url, status: 200, contentType: "application/json", finalUrl: it.url, size: 18, bodyBase64: btoa(JSON.stringify({ id: idx })) }));
        ext!.send(JSON.stringify({ id: req.id, ok: true, result: { results } }));
        return;
      }
      if (req.op === "snapshot") {
        ext!.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://shop.example/form", tabId: 1, count: 4, tree: '[1] textbox "Name"', applied: null, dropped: { subtrees: 0, textLines: 0 }, chrome: 0, collapsed: 0, deduped: 0 } }));
        return;
      }
      const snapPayload = { url: req.params?.url ?? "https://shop.example/form", tabId: 1, count: 4, epoch: "bench1", tree: '[1] textbox "Name"', applied: null, dropped: { subtrees: 0, textLines: 0 }, chrome: 0, collapsed: 0, deduped: 0 };
      ext!.send(JSON.stringify({ id: req.id, ok: true, result: { url: req.params?.url ?? "https://shop.example/form", tabId: 1, ready: true, selected: "A", text: "OK", ...(req.params?.snapshotOpts ? { snapshot: snapPayload } : {}) } }));
    };
    ext.send(JSON.stringify({ type: "register", key, browser: "firefox", yolo: true }));
    await Bun.sleep(60);

    ctl = new WebSocket(`ws://127.0.0.1:${port}`);
    const waits = new Map<string, (m: any) => void>();
    let seq = 0;
    await new Promise<void>((res, rej) => { ctl!.onopen = () => res(); ctl!.onerror = () => rej(new Error("ctl")); });
    ctl.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); if (m.id && m.type !== "progress") { waits.get(m.id)?.(m); waits.delete(m.id); } };
    ctl.send(JSON.stringify({ type: "hello", role: "control", token }));
    await Bun.sleep(60);
    const call = (op: string, params: Record<string, unknown> = {}) => new Promise<{ ok: boolean; text: string }>((res) => {
      const id = `b-${++seq}`; waits.set(id, res); ctl!.send(JSON.stringify({ id, op, params }));
    });

    // 1. 10-field form + select + read in 1 coalesced `do` call (keyless YOLO!)
    extOps = 0;
    const tForm = performance.now();
    const rForm = await call("do", {
      steps: [
        { fillForm: { "1": "Ada", "2": "Lovelace", "3": "ada@example.com", "4": "123", "5": "Tokyo", "6": "100-0001", "7": "JP", "8": "Note" } },
        { ref: 9, select: "Express" },
        { read: 10 },
      ],
      finalSnapshot: false,
    });
    const formMs = Number((performance.now() - tForm).toFixed(2));
    const formExtOps = extOps;

    // 2. 20-URL batch fetch in 1 hub call
    extOps = 0;
    const tFetch = performance.now();
    const urls = Array.from({ length: 20 }, (_, i) => `https://shop.example/api/item/${i + 1}`);
    const rFetch = await call("fetch", { urls, concurrency: 6, extract: "json:id" });
    const fetchMs = Number((performance.now() - tFetch).toFixed(2));
    const fetchExtOps = extOps;

    // 3. Navigate + inline snapshot in 1 hub call
    extOps = 0;
    const tNav = performance.now();
    const rNav = await call("navigate", { url: "https://shop.example/form", snapshot: "interactive" });
    const navMs = Number((performance.now() - tNav).toFixed(2));
    const navExtOps = extOps;

    return {
      keylessYoloForm10Steps: { ok: rForm.ok, hubCalls: 1, extOps: formExtOps, ms: formMs },
      batchFetch20Urls: { ok: rFetch.ok, hubCalls: 1, extOps: fetchExtOps, ms: fetchMs },
      navigateWithSnapshot: { ok: rNav.ok, hubCalls: 1, extOps: navExtOps, ms: navMs },
    };
  } finally {
    try { ctl?.close(); ext?.close(); } catch {}
    try { hub.kill(); await hub.exited; } catch {}
    try { rmSync(dbDir, { recursive: true, force: true }); } catch {}
  }
}

const dom = benchDomSnapshot();
const mcp = await benchMcpToolsList();
const hub = await benchHubOps();
console.log(JSON.stringify({ timestamp: new Date().toISOString(), dom, mcp, hub }, null, 2));
