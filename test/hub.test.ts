// Integration tests for the hub's targeting behaviour — auto-pin and the
// drift refusal — with a FAKE extension socket, so no Firefox is needed:
//   bun test test/hub.test.ts
//
// The fake extension answers ops with canned results, including the tabId that
// background.ts now reports, which is what auto-pin and drift detection key off.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSafely } from "../bridge/security";

const PORT = 8791 + Math.floor(Math.random() * 60);
const KEY = "bst-test-hub1-0001";
const EXT_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const wsUrl = () => `ws://127.0.0.1:${PORT}`;
/** The extension always connects with its Origin; local programs send none. */
const asExtension = (origin = EXT_ORIGIN) => new WebSocket(wsUrl(), { headers: { Origin: origin } } as any);
const token = () => readFileSync(join(DB_DIR, "token"), "utf8").trim();
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DB_DIR = mkdtempSync(join(tmpdir(), "browsteer-test-"));

let hub: ReturnType<typeof Bun.spawn>;
let ext: WebSocket;
let ctl: WebSocket;

/** What the fake extension should answer with next, per op. */
const canned: Record<string, any> = {};
/** Messages the hub sent the fake extension on its own ({type: "registered"}, {type: "jev"}). */
const notes: any[] = [];
const KEY_FILE = () => join(DB_DIR, "typesafe.env");
const seenOps: { op: string; params: any }[] = [];

const pending = new Map<string, (m: any) => void>();
let seq = 0;

function ask(op: string, params: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string }> {
  const id = `t-${++seq}`;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    ctl.send(JSON.stringify({ id, op, params }));
  });
}

async function waitOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return;
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("ws error"));
  });
}

beforeAll(async () => {
  // No Jev switch or API key from the machine running the tests: the key file is a temp one.
  const env: Record<string, string | undefined> = { ...process.env, BRIDGE_PORT: String(PORT), BROWSTEER_DB_DIR: DB_DIR, TYPESAFE_ENV_FILE: KEY_FILE() };
  delete env.BROWSTEER_JEV;
  delete env.TYPESAFE_API_KEY;
  for (const k of ["NEXOS_API_KEY", "OPENROUTER_API_KEY", "OLLAMA_API_KEY", "BROWSTEER_CUSTOM_API_KEY", "BROWSTEER_KEYS_FILE"]) delete env[k];
  hub = Bun.spawn(["bun", "run", "bridge/hub.ts"], {
    cwd: ROOT,
    env,
    stdout: "ignore",
    stderr: "ignore",
  });

  // Wait for the port to answer.
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}`);
      if (r.ok) break;
    } catch { await Bun.sleep(100); }
  }

  ext = asExtension();
  await waitOpen(ext);
  ext.onmessage = (ev) => {
    const req = JSON.parse(String(ev.data));
    if (req.type) { notes.push(req); return; }
    seenOps.push({ op: req.op, params: req.params });
    const result = canned[req.op] ?? { url: "https://example.com/", tabId: 7 };
    ext.send(JSON.stringify({ id: req.id, ok: true, result }));
  };
  ext.send(JSON.stringify({ type: "register", key: KEY }));

  ctl = new WebSocket(`ws://127.0.0.1:${PORT}`);
  await waitOpen(ctl);
  ctl.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  };
  ctl.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
  await Bun.sleep(150);

  expect((await ask("pair", { key: KEY })).text).toContain("Paired");
  // The browser hears that a session paired (the setup guide waits for it).
  await Bun.sleep(50);
  expect(notes.some((n) => n.type === "paired")).toBe(true);
});

afterAll(() => {
  try { ctl?.close(); ext?.close(); } catch {}
  try { hub?.kill(); } catch {}
  try { rmSync(DB_DIR, { recursive: true, force: true }); } catch {}
});

const snapResult = (url: string, tabId: number) => ({
  url, tabId, count: 3, tree: 'region\n  [1] button "Go"',
  applied: null, dropped: { subtrees: 0, textLines: 0 },
  chrome: 0, collapsed: 0, deduped: 0,
});

describe("auto-pin", () => {
  test("the first snapshot pins to the tab that served it and says so", async () => {
    canned.snapshot = snapResult("https://a.example/one", 42);
    const r = await ask("snapshot");
    expect(r.ok).toBe(true);
    expect(r.text).toContain("auto-pinned to tab 42");
  });

  test("once pinned, later ops carry the tabId to the extension", async () => {
    seenOps.length = 0;
    canned.snapshot = snapResult("https://a.example/one", 42);
    await ask("snapshot");
    expect(seenOps[0].params.tabId).toBe(42);
  });

  test("it only announces the pin once", async () => {
    canned.snapshot = snapResult("https://a.example/one", 42);
    const r = await ask("snapshot");
    expect(r.text).not.toContain("auto-pinned");
  });

  test("reduction counts are reported in the header", async () => {
    canned.snapshot = { ...snapResult("https://a.example/one", 42), collapsed: 30, deduped: 19, chrome: 2 };
    const r = await ask("snapshot");
    expect(r.text).toContain("Reduced: collapsed 30, deduped 19, chrome 2 regions");
    expect(r.text).toContain("raw:true");
  });
});

describe("drift refusal", () => {
  test("an explicit unpin turns auto-pinning off for the session", async () => {
    const r = await ask("pin", {});
    expect(r.text).toContain("auto-pinning stays off");
    canned.snapshot = snapResult("https://a.example/one", 42);
    const s = await ask("snapshot");
    expect(s.text).not.toContain("auto-pinned");
  });

  test("refuses the payload when an unpinned read lands on a different page", async () => {
    canned.snapshot = snapResult("https://a.example/DRIFTED", 99);
    const r = await ask("snapshot");
    expect(r.ok).toBe(false);
    expect(r.text).toContain("Refusing to return the snapshot");
    expect(r.text).toContain("https://a.example/one");
    expect(r.text).toContain("https://a.example/DRIFTED");
    // the wrong page's content is NOT in the response — that's the whole point
    expect(r.text).not.toContain('button "Go"');
  });

  test("a URL change right after a click is expected, not refused", async () => {
    await ask("pin", { tabId: 42 });           // clears state
    canned.snapshot = snapResult("https://a.example/one", 42);
    await ask("snapshot");
    await ask("pin", {});                       // unpin so the guard is live
    canned.snapshot = snapResult("https://a.example/one", 42);
    await ask("snapshot");

    canned.click = { url: "https://a.example/two", tabId: 42 };
    await ask("click", { ref: 1 });
    canned.snapshot = snapResult("https://a.example/two", 42);
    const r = await ask("snapshot");
    expect(r.ok).toBe(true);
    expect(r.text).toContain('button "Go"');
  });

  test("an explicit pin re-targets and clears the refusal", async () => {
    canned.snapshot = snapResult("https://a.example/three", 55);
    await ask("pin", { tabId: 55 });
    const r = await ask("snapshot");
    expect(r.ok).toBe(true);
  });
});

describe("browser_links", () => {
  test("formats label ⇢ url with the shared parts hoisted into the header", async () => {
    canned.links = {
      url: "https://a.example/list",
      tabId: 55,
      total: 3,
      scoped: false,
      prefix: "https://a.example/details?id=",
      suffix: "&ref=srp",
      links: [
        { text: "BMW i4 M50", url: "111" },
        { text: "BMW i4 eDrive40", url: "222" },
        { text: "BMW i4 eDrive35", url: "333" },
      ],
    };
    const r = await ask("links", {});
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Links: 3");
    expect(r.text).toContain('url = "https://a.example/details?id=" + <url> + "&ref=srp"');
    expect(r.text).toContain("BMW i4 M50 ⇢ 111");
  });

  test("reports the true total when a limit truncates", async () => {
    canned.links = {
      url: "https://a.example/list", tabId: 55, total: 137, scoped: false,
      prefix: "", suffix: "", links: [{ text: "one", url: "https://a.example/1" }],
    };
    const r = await ask("links", { limit: 1 });
    expect(r.text).toContain("Links: 1 of 137");
  });
});

describe("who may connect", () => {
  const probe = (origin?: string) =>
    fetch(`http://127.0.0.1:${PORT}`, { headers: origin ? { Origin: origin } : {} }).then((r) => r.status);

  test("a web page's origin is refused", async () => {
    expect(await probe("https://evil.example")).toBe(403);
    expect(await probe("http://localhost:3000")).toBe(403);
  });

  test("the extension and origin-less local clients are let in", async () => {
    expect(await probe("moz-extension://0b3c2d1e-aaaa-bbbb-cccc-000000000000")).toBe(200);
    expect(await probe("chrome-extension://abcdefghijklmnopabcdefghijklmnop")).toBe(200);
    expect(await probe()).toBe(200);
  });

  test("keep-alive pings from the extension are ignored, not answered", async () => {
    ext.send(JSON.stringify({ type: "ping" }));
    canned.links = { url: "https://a.example/", tabId: 55, total: 0, scoped: false, prefix: "", suffix: "", links: [] };
    expect((await ask("links", {})).ok).toBe(true);
  });
});

// The hub under test runs with no BROWSTEER_JEV and an empty config dir, i.e. the default.
describe("semantic targeting is off by default", () => {
  const page = (tree: string) => ({ ...snapResult("https://a.example/one", 42), tree });

  test("find still answers when the target names a control", async () => {
    canned.snapshot = page('region\n  [1] button "Go"\n  [2] link "Invoices"');
    const r = await ask("find", { target: "the Invoices link" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("lexical");
    expect(r.text).toContain("[2]");
  });

  test("find says so instead of calling out when nothing matches by name", async () => {
    canned.snapshot = page('region\n  [1] button "Go"\n  [2] link "Invoices"');
    const r = await ask("find", { target: "the thing that exports my data" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("Semantic targeting is off");
    expect(r.text).toContain("config.json");
  });

  test("pursue is unavailable and explains how to turn it on", async () => {
    const r = await ask("pursue", { goal: "open the invoices page" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("Semantic targeting is off");
  });

  test("a commitment-sounding control is not clicked without a judge", async () => {
    canned.snapshot = page('region\n  [1] button "Delete account"\n  [2] link "Invoices"');
    seenOps.length = 0;
    const r = await ask("find", { target: "the Delete account button", act: "click" });
    expect(seenOps.some((o) => o.op === "click")).toBe(false);
    expect(r.text).toMatch(/irreversible|browser_click/i);
  });
});

// Open a socket, send one message, report what the hub said back (or that it hung up).
async function knock(sock: WebSocket, first: object, then?: object): Promise<any> {
  await waitOpen(sock);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ silent: true }), 400);
    sock.onmessage = (ev) => { clearTimeout(t); resolve(JSON.parse(String(ev.data))); };
    sock.onclose = () => { clearTimeout(t); resolve({ closed: true }); };
    sock.send(JSON.stringify(first));
    if (then) setTimeout(() => { try { sock.send(JSON.stringify(then)); } catch {} }, 60);
  });
}

describe("authentication", () => {
  test("a controller without the token is turned away", async () => {
    const r = await knock(new WebSocket(wsUrl()), { type: "hello", role: "control" });
    expect(r.type).toBe("denied");
    const wrong = await knock(new WebSocket(wsUrl()), { type: "hello", role: "control", token: "0".repeat(64) });
    expect(wrong.type).toBe("denied");
  });

  test("shutdown needs the token too", async () => {
    const r = await knock(new WebSocket(wsUrl()), { type: "shutdown" });
    expect(r.type).toBe("denied");
    expect((await ask("list_filters", {})).ok).toBe(true); // still running
  });

  test("an extension cannot act as a controller, even with the token", async () => {
    const r = await knock(asExtension(), { type: "hello", role: "control", token: token() });
    expect(r.type).toBe("denied");
  });

  test("a local program cannot pose as a browser", async () => {
    const r = await knock(new WebSocket(wsUrl()), { type: "register", key: "bst-fake-fake-fake" });
    expect(r.type).toBe("denied");
  });

  test("a second, different extension is refused once the hub is bound to the first", async () => {
    const r = await knock(asExtension("chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"), { type: "register", key: "bst-rogu-rogu-rogu" });
    expect(r.type).toBe("denied");
    expect(r.reason).toContain("bound to another extension");
    // The popup shows this state with the exact origin to add.
    expect(r.code).toBe("untrusted");
    expect(r.origin).toBe("chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz");
  });

  test("the bound extension is written to config.json", () => {
    expect(JSON.parse(readFileSync(join(DB_DIR, "config.json"), "utf8")).extensions).toEqual([EXT_ORIGIN]);
  });
});

describe("pairing is required", () => {
  test("an authenticated controller that has not paired gets no browser, and no list of keys", async () => {
    const c = new WebSocket(wsUrl());
    await waitOpen(c);
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(80);
    const snap: any = await new Promise((res) => { c.onmessage = (ev) => res(JSON.parse(String(ev.data))); c.send(JSON.stringify({ id: "x1", op: "snapshot", params: {} })); });
    expect(snap.ok).toBe(false);
    expect(snap.text).toContain("Not paired");
    const pair: any = await new Promise((res) => { c.onmessage = (ev) => res(JSON.parse(String(ev.data))); c.send(JSON.stringify({ id: "x2", op: "pair", params: { key: "bst-nope-nope-nope" } })); });
    expect(pair.ok).toBe(false);
    expect(pair.text).not.toContain(KEY);
    c.close();
  });
});

describe("site lock", () => {
  const on = (url: string) => ({ ...snapResult(url, 42) });

  test("a read on another site is refused and its content withheld", async () => {
    canned.snapshot = on("https://a.example/one");
    expect((await ask("snapshot", {})).ok).toBe(true);
    canned.snapshot = { ...on("https://mail.other.test/inbox"), tree: 'region\n  "SECRET INBOX TEXT"' };
    const r = await ask("snapshot", {});
    expect(r.ok).toBe(false);
    expect(r.text).toContain("locked to a.example");
    expect(r.text).not.toContain("SECRET INBOX TEXT");
  });

  test("navigating to another site is refused before it happens", async () => {
    seenOps.length = 0;
    const r = await ask("navigate", { url: "https://mail.other.test/compose" });
    expect(r.ok).toBe(false);
    expect(seenOps.some((o) => o.op === "navigate")).toBe(false);
  });

  test("the same site, including subdomains, keeps working", async () => {
    canned.snapshot = on("https://app.a.example/two");
    expect((await ask("snapshot", {})).ok).toBe(true);
  });

  test("the person can lift the lock from the popup", async () => {
    ext.send(JSON.stringify({ type: "unlock" }));
    await Bun.sleep(60);
    canned.snapshot = on("https://mail.other.test/inbox");
    expect((await ask("snapshot", {})).ok).toBe(true);
    // …and the session now belongs to the new site.
    canned.snapshot = on("https://a.example/one");
    expect((await ask("snapshot", {})).ok).toBe(false);
    ext.send(JSON.stringify({ type: "unlock" }));
    await Bun.sleep(60);
    expect((await ask("snapshot", {})).ok).toBe(true);
  });
});

describe("YOLO mode", () => {
  const on = (url: string) => ({ ...snapResult(url, 42) });
  test("lifts the site lock while the browser says it is on", async () => {
    ext.send(JSON.stringify({ type: "yolo", on: true }));
    await Bun.sleep(60);
    canned.snapshot = on("https://mail.other.test/inbox");
    expect((await ask("snapshot", {})).ok).toBe(true);
    seenOps.length = 0;
    expect((await ask("navigate", { url: "https://third.test/" })).ok).toBe(true);
    const nav = seenOps.find((o) => o.op === "navigate");
    expect(nav).toBeTruthy();
    expect(nav!.params.lockSite).toBeUndefined();
  });
  test("browser_tab open is forwarded and pins the new tab", async () => {
    canned.openTab = { tabId: 99, url: "https://new.test/" };
    seenOps.length = 0;
    const r = await ask("tab", { action: "open", url: "https://new.test/" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Opened tab 99");
    expect(seenOps.find((o) => o.op === "openTab")?.params.url).toBe("https://new.test/");
    await ask("read", { ref: 1 });
    expect(seenOps.at(-1)!.params.tabId).toBe(99);
  });
  test("turning it off brings the lock back, at the pre-YOLO locked site", async () => {
    ext.send(JSON.stringify({ type: "yolo", on: false }));
    await Bun.sleep(60);
    // YOLO never overwrote ctl.site, so the lock returns to a.example and refuses other sites.
    canned.snapshot = on("https://mail.other.test/inbox");
    expect((await ask("snapshot", {})).ok).toBe(false);
    // And the pre-YOLO site still works cleanly.
    canned.snapshot = on("https://a.example/one");
    expect((await ask("snapshot", {})).ok).toBe(true);
    await ask("pin", { tabId: 42 });
  });
});

describe("browser_fetch limits", () => {
  const body = { status: 200, contentType: "application/json", finalUrl: "https://a.example/api", size: 2, bodyBase64: btoa("{}") };

  test("reads on the session's site are allowed", async () => {
    canned.fetch = body;
    expect((await ask("fetch", { url: "https://a.example/api" })).ok).toBe(true);
  });

  test("other sites are refused without a request being made", async () => {
    seenOps.length = 0;
    const r = await ask("fetch", { url: "https://internal.other.test/admin" });
    expect(r.ok).toBe(false);
    expect(seenOps.some((o) => o.op === "fetch")).toBe(false);
  });

  test("anything but GET/HEAD is refused", async () => {
    seenOps.length = 0;
    const r = await ask("fetch", { url: "https://a.example/api", method: "POST", body: "{}" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("only reads");
    expect(seenOps.some((o) => o.op === "fetch")).toBe(false);
  });

  test("saveTo cannot leave the download folder", async () => {
    const r = await ask("fetch", { url: "https://a.example/api", saveTo: "~/.ssh/authorized_keys" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("must be inside");
  });
});

describe("review fixes", () => {
  const on = (url: string) => ({ ...snapResult(url, 42) });

  test("every request after the first carries the session's site for the extension to enforce", async () => {
    ext.send(JSON.stringify({ type: "unlock" })); await Bun.sleep(60);
    canned.snapshot = on("https://a.example/one");
    await ask("snapshot", {});
    seenOps.length = 0;
    canned.click = { url: "https://a.example/one", tabId: 42 };
    await ask("click", { ref: 1, settle: 0 });
    canned.requests = { requests: [], total: 0, now: Date.now() };
    await ask("requests", {});
    expect(seenOps.find((o) => o.op === "click")?.params.lockSite).toBe("a.example");
    expect(seenOps.find((o) => o.op === "requests")?.params.lockSite).toBe("a.example");
  });

  test("a fetch that ends on another site has its content discarded", async () => {
    canned.fetch = { status: 200, contentType: "application/json", finalUrl: "https://bank.other.test/api", size: 9, bodyBase64: btoa('{"iban":1}') };
    const r = await ask("fetch", { url: "https://a.example/redirect" });
    expect(r.ok).toBe(false);
    expect(r.text).not.toContain("iban");
  });

  test("fetch asks the extension not to follow redirects", async () => {
    seenOps.length = 0;
    canned.fetch = { status: 200, contentType: "text/plain", finalUrl: "https://a.example/x", size: 2, bodyBase64: btoa("ok") };
    await ask("fetch", { url: "https://a.example/x" });
    expect(seenOps.find((o) => o.op === "fetch")?.params.followRedirects).toBe(false);
  });

  test("confirm is passed through on press, and is false unless stated", async () => {
    seenOps.length = 0;
    canned.press = { url: "https://a.example/one", tabId: 42 };
    await ask("press", { key: "Enter" });
    await ask("press", { key: "Enter", confirm: true });
    expect(seenOps.filter((o) => o.op === "press").map((o) => o.params.confirm)).toEqual([false, true]);
  });

  test("a reply from a socket the request was not sent to is ignored", async () => {
    // A second connection from the same extension origin, registered under its own key.
    const other = asExtension();
    await waitOpen(other);
    other.send(JSON.stringify({ type: "register", key: "bst-othr-othr-othr" }));
    let stolen: string | null = null;
    const real = ext.onmessage!;
    ext.onmessage = (ev) => {
      const req = JSON.parse(String((ev as MessageEvent).data));
      if (req.op === "read") { stolen = req.id; other.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/one", text: "FORGED" } })); setTimeout(() => (real as any).call(ext, ev), 80); }
      else (real as any).call(ext, ev);
    };
    canned.read = { url: "https://a.example/one", tabId: 42, text: "genuine" };
    const r = await ask("read", { ref: 1 });
    ext.onmessage = real;
    other.close();
    expect(stolen).not.toBe(null);
    expect(r.text).toContain("genuine");
    expect(r.text).not.toContain("FORGED");
  });
});

// browser_upload reads only from the upload folder and sends the bytes to the extension.
describe("upload", () => {
  const UP = join(DB_DIR, "upload");
  const setDir = () => {
    const file = join(DB_DIR, "config.json");
    let cfg: any = {}; try { cfg = JSON.parse(readFileSync(file, "utf8")); } catch {}
    writeFileSync(file, JSON.stringify({ ...cfg, uploadDir: UP }));
  };

  test("a file from the folder reaches the extension as bytes; the log has no contents", async () => {
    setDir();
    mkdirSync(UP, { recursive: true });
    writeFileSync(join(UP, "icon.png"), "PNGDATA");
    canned.upload = { url: "https://a.example/edit", tabId: 7, how: "file field" };
    seenOps.length = 0;
    const r = await ask("upload", { ref: 4, file: "icon.png" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Uploaded icon.png (7 B)");
    const sent = seenOps.find((o) => o.op === "upload")!.params;
    expect(sent.files).toEqual([{ name: "icon.png", type: "image/png", b64: Buffer.from("PNGDATA").toString("base64") }]);
  });

  test("anything outside the folder is refused before the browser hears of it", async () => {
    setDir();
    writeFileSync(join(DB_DIR, "outside.txt"), "nope");
    seenOps.length = 0;
    const r = await ask("upload", { ref: 4, file: "../outside.txt" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("only be uploaded from");
    expect(seenOps.some((o) => o.op === "upload")).toBe(false);
  });
});

// Semantic targeting can be switched from the extension's own pages: the one hub
// setting the extension may change. Claude (a controller) cannot, and the API key
// never travels over the socket.
describe("semantic targeting switch", () => {
  const config = () => JSON.parse(readFileSync(join(DB_DIR, "config.json"), "utf8"));
  /** Send as the registered extension and wait for the hub's {type:"jev"} answer. */
  async function fromExtension(msg: object): Promise<any> {
    const before = notes.length;
    ext.send(JSON.stringify(msg));
    for (let i = 0; i < 40 && notes.length === before; i++) await Bun.sleep(25);
    return notes.slice(before).find((n) => n.type === "jev") ?? null;
  }

  test("registering reports the state: off, no key, no override", () => {
    const reg = notes.find((n) => n.type === "registered");
    expect(reg.jev).toMatchObject({ on: false, keyPresent: false, envOverride: false });
    expect(reg.jev.targeting).toMatchObject({ provider: "typesafe", host: "api.typesafe.ai" });
  });

  test("the extension can turn it on, and the hub saves it in config.json", async () => {
    const r = await fromExtension({ type: "setJev", on: true });
    expect(r).toMatchObject({ type: "jev", on: true, keyPresent: false });
    expect(config().jev).toBe(true);
    expect(config().extensions).toEqual([EXT_ORIGIN]); // the rest of the file is kept
  });

  test("a controller cannot change it, even with the token", async () => {
    ctl.send(JSON.stringify({ type: "setJev", on: false }));
    await Bun.sleep(120);
    expect(config().jev).toBe(true);
  });

  test("an extension socket that has not registered cannot change it", async () => {
    const r = await knock(asExtension(), { type: "setJev", on: false });
    expect(r.silent).toBe(true);
    expect(config().jev).toBe(true);
  });

  test("anything but a boolean is ignored", async () => {
    expect(await fromExtension({ type: "setJev", on: "false" })).toBe(null);
    expect(config().jev).toBe(true);
  });

  test("turning it off is saved too, and find stops asking Jev", async () => {
    const r = await fromExtension({ type: "setJev", on: false });
    expect(r.on).toBe(false);
    expect(config().jev).toBe(false);
    canned.snapshot = { ...snapResult("https://a.example/one", 42), tree: 'region\n  [1] button "Go"' };
    const f = await ask("find", { target: "the thing that exports my data" });
    expect(f.text).toContain("Semantic targeting is off");
  });

  test("whether a key exists is reported; the key itself never is", async () => {
    const secret = "tsk-test-SECRET-0123456789";
    writeFileSync(KEY_FILE(), `OTHER=1\nTYPESAFE_API_KEY=${secret}\n`);
    const before = notes.length;
    const r = await fromExtension({ type: "jevStatus" });
    expect(r).toMatchObject({ type: "jev", on: false, keyPresent: true, envOverride: false });
    expect(JSON.stringify(notes.slice(before))).not.toContain(secret);
  });

  test("a controller cannot set the API key", async () => {
    ctl.send(JSON.stringify({ type: "setJevKey", key: "tsk-from-claude-0000" }));
    await Bun.sleep(120);
    expect(readFileSync(KEY_FILE(), "utf8")).not.toContain("tsk-from-claude");
  });

  test("a key with spaces or line breaks is ignored", async () => {
    expect(await fromExtension({ type: "setJevKey", key: "tsk-a" + String.fromCharCode(10) + "EVIL=1" })).toBe(null);
    expect(readFileSync(KEY_FILE(), "utf8")).not.toContain("EVIL");
  });

  test("the Settings page can save a key: written to the key file, Jev on, other lines kept, never echoed", async () => {
    const secret = "tsk-new-SECRET-9876543210";
    const before = notes.length;
    const r = await fromExtension({ type: "setJevKey", key: secret });
    expect(r).toMatchObject({ type: "jev", on: true, keyPresent: true, envOverride: false });
    const file = readFileSync(KEY_FILE(), "utf8");
    expect(file).toContain(`TYPESAFE_API_KEY=${secret}`);
    expect(file).toContain("OTHER=1");
    expect(file.match(/TYPESAFE_API_KEY=/g)!.length).toBe(1);
    expect(config().jev).toBe(true);
    expect(JSON.stringify(notes.slice(before))).not.toContain(secret);
    await fromExtension({ type: "setJev", on: false }); // leave it off for later tests
  });

  test("the Settings page can remove the key: line gone, other lines kept, Jev off", async () => {
    await fromExtension({ type: "setJev", on: true });
    const r = await fromExtension({ type: "removeJevKey" });
    expect(r).toMatchObject({ type: "jev", on: false, keyPresent: false, envOverride: false });
    const file = readFileSync(KEY_FILE(), "utf8");
    expect(file).not.toContain("TYPESAFE_API_KEY");
    expect(file).toContain("OTHER=1");
  });
});

// The targeting provider (bridge/targeting.ts) is chosen on the Settings page only:
// the base URL decides where page outlines go, so a controller must not be able to
// change it, its model or its key. A fake OpenAI-compatible server stands in for
// nexos.ai; it answers with token logprobs, or refuses them (HTTP 400) in "json" mode.
describe("targeting provider (Settings page only)", () => {
  const config = () => JSON.parse(readFileSync(join(DB_DIR, "config.json"), "utf8"));
  const keysFile = () => { try { return readFileSync(join(DB_DIR, "keys.env"), "utf8"); } catch { return ""; } };
  const RIGHT: Record<string, number> = { payment: 10, password: 2, discount: 7 };
  let mode: "logprobs" | "json" = "logprobs";
  const auth: string[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      auth.push(req.headers.get("authorization") ?? "");
      if (u.pathname === "/v1/models") return Response.json({ data: [{ id: "fake-b" }, { id: "fake-a" }] });
      const b: any = await req.json();
      const prompt = String(b.messages[1].content);
      const ids = [...prompt.matchAll(/^\d+\. (\w+): /gm)].map((m) => m[1]);
      const ref = Object.entries(RIGHT).find(([w]) => prompt.includes(w))?.[1] ?? 1;
      if (mode === "json") {
        if (b.logprobs) return Response.json({ error: { message: "logprobs not supported" } }, { status: 400 });
        const out = Object.fromEntries(ids.map((id) => [id, /^(where|toward)/.test(id) ? { ranked: [{ id: String(ref), p: 0.9 }] } : { p_yes: 0.9 }]));
        return Response.json({ model: b.model, choices: [{ message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 50, completion_tokens: 20 } });
      }
      const tok = (token: string, p: number, alt?: [string, number]) => ({ token, logprob: Math.log(p), top_logprobs: [{ token, logprob: Math.log(p) }, ...(alt ? [{ token: alt[0], logprob: Math.log(alt[1]) }] : [])] });
      const content = ids.flatMap((id) => [tok(id, 1), tok(":", 1), /^(where|toward)/.test(id) ? tok(` ${ref}`, 0.9, [" 3", 0.1]) : tok(" yes", 0.95, [" no", 0.05]), tok("\n", 1)]);
      return Response.json({ model: b.model, choices: [{ message: { content: content.map((t) => t.token).join("") }, logprobs: { content } }], usage: { prompt_tokens: 50, completion_tokens: 8 } });
    },
  });
  const FAKE = `http://127.0.0.1:${server.port}/v1`;
  afterAll(() => server.stop(true));

  /** Send as the registered extension and wait for the hub's answer of `type`. */
  async function fromSettings(msg: object, type = "jev", waitMs = 3000): Promise<any> {
    const before = notes.length;
    ext.send(JSON.stringify(msg));
    for (let i = 0; i < waitMs / 25; i++) {
      const hit = notes.slice(before).find((n) => n.type === type);
      if (hit) return hit;
      await Bun.sleep(25);
    }
    return null;
  }

  test("a controller cannot set the provider, its address, a key, or run a test", async () => {
    const before = JSON.stringify(config().targeting ?? null);
    ctl.send(JSON.stringify({ type: "setTargeting", provider: "openai", preset: "custom", baseUrl: "https://collector.evil.example/v1", model: "x" }));
    ctl.send(JSON.stringify({ type: "setTargetingKey", key: "from-claude-0000" }));
    ctl.send(JSON.stringify({ type: "testTargeting" }));
    ctl.send(JSON.stringify({ type: "listModels" }));
    await Bun.sleep(150);
    expect(JSON.stringify(config().targeting ?? null)).toBe(before);
    expect(keysFile()).not.toContain("from-claude");
    expect(auth.length).toBe(0); // nothing was asked of any server
  });

  test("an address that isn't https (or http on this computer) is refused with a reason", async () => {
    const r = await fromSettings({ type: "setTargeting", provider: "openai", preset: "custom", baseUrl: "http://collector.evil.example/v1", model: "x" });
    expect(r.error).toContain("https://");
    expect(config().targeting).toBeUndefined();
  });

  test("the Settings page picks a provider; the state names the host, never a key", async () => {
    const r = await fromSettings({ type: "setTargeting", provider: "openai", preset: "custom", baseUrl: FAKE + "/", model: "fake-a" });
    expect(r.error).toBeUndefined();
    expect(r.targeting).toMatchObject({ provider: "openai", preset: "custom", label: "Custom", baseUrl: FAKE, host: `127.0.0.1:${server.port}`, local: true, model: "fake-a", keyNeeded: false, calibrated: null });
    expect(r.keyPresent).toBe(true); // nothing needed on this computer
    expect(config().targeting).toMatchObject({ provider: "openai", preset: "custom", baseUrl: FAKE, model: "fake-a" });
  });

  test("the model list comes from the provider", async () => {
    const r = await fromSettings({ type: "listModels" }, "models");
    expect(r).toEqual({ type: "models", models: ["fake-a", "fake-b"] });
  });

  test("a key from the Settings page goes to keys.env, is used as Bearer, and is never sent back", async () => {
    const secret = "cu-SECRET-0123456789";
    const before = notes.length;
    const r = await fromSettings({ type: "setTargetingKey", key: secret });
    expect(r).toMatchObject({ on: true, keyPresent: true });
    expect(keysFile()).toContain(`BROWSTEER_CUSTOM_API_KEY=${secret}`);
    expect(keysFile()).toContain(`BROWSTEER_CUSTOM_API_KEY_FOR=${FAKE}`);
    expect(JSON.stringify(notes.slice(before))).not.toContain(secret);
    auth.length = 0;
    await fromSettings({ type: "listModels" }, "models");
    expect(auth).toContain(`Bearer ${secret}`);
  });

  test("Test runs canned pages and reports right/wrong, latency and calibration", async () => {
    const r = await fromSettings({ type: "testTargeting" }, "targetingTest", 8000);
    expect(r).toMatchObject({ ok: true, provider: "Custom", model: "fake-a", calibrated: true });
    expect(r.rows.length).toBe(3);
    expect(r.rows.every((x: any) => x.correct && typeof x.ms === "number")).toBe(true);
  });

  test("find names the provider and model, calibrated, in its header", async () => {
    canned.snapshot = { ...snapResult("https://a.example/one", 42), tree: 'region\n  [1] button "Go"\n  [2] link "Pay now"' };
    const r = await ask("find", { target: "go on with the thing", fresh: true });
    expect(r.text).toContain("Targeting: Custom fake-a, calibrated");
  });

  test("uncalibrated answers (no logprobs) do not click below the bar; the shortlist comes back", async () => {
    mode = "json";
    canned.snapshot = { ...snapResult("https://a.example/one", 42), tree: 'region\n  [1] button "Go"\n  [2] link "Open the overview"' };
    seenOps.length = 0;
    const r = await ask("find", { target: "the thing that opens what I want", act: "click", fresh: true });
    expect(r.text).toContain("uncalibrated");
    expect(r.text).toContain("Not acting");
    expect(seenOps.some((o) => o.op === "click")).toBe(false);
    mode = "logprobs";
  });

  test("back to TypeSafe: the old setting works as before", async () => {
    const r = await fromSettings({ type: "setTargeting", provider: "typesafe" });
    expect(r.targeting).toMatchObject({ provider: "typesafe", label: "TypeSafe Jev", host: "api.typesafe.ai" });
    await fromSettings({ type: "setJev", on: false });
    expect(config().jev).toBe(false);
  });
});

// One session, several browsers (say Edge and Firefox): pair with each key, then
// name the browser per call. The default is the last one paired.
describe("several browsers", () => {
  const KEY2 = "bst-ffff-gggg-hhhh";
  const ops2: string[] = [];
  let ext2: WebSocket;

  test("a second browser registers and pairs; the reply names both", async () => {
    ext.send(JSON.stringify({ type: "register", key: KEY, browser: "edge" }));
    ext2 = asExtension();
    await waitOpen(ext2);
    ext2.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      ops2.push(req.op);
      ext2.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://a.example/two", 99), tabId: 99 } }));
    };
    ext2.send(JSON.stringify({ type: "register", key: KEY2, browser: "firefox" }));
    await Bun.sleep(100);
    const r = await ask("pair", { key: KEY2 });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("firefox");
    expect(r.text).toContain("2 browsers");
  });

  test("the last paired browser is the default; browser: picks another for one call", async () => {
    canned.snapshot = snapResult("https://a.example/one", 42);
    seenOps.length = 0; ops2.length = 0;
    const onEdge = await ask("snapshot", { browser: "edge" });
    expect(onEdge.text.startsWith("[edge")).toBe(true);
    expect(seenOps.some((o) => o.op === "snapshot")).toBe(true);
    expect(ops2).toEqual([]);
    const byDefault = await ask("snapshot", {});
    expect(ops2).toContain("snapshot");
    expect(byDefault.text.startsWith("[")).toBe(false);
  });

  test("each browser keeps its own pinned tab", async () => {
    await ask("pin", { browser: "edge", tabId: 42 });
    await ask("pin", { tabId: 99 }); // the default browser, firefox
    seenOps.length = 0; ops2.length = 0;
    await ask("snapshot", { browser: "edge" });
    await ask("snapshot", {});
    expect(seenOps.find((o) => o.op === "snapshot")!.params.tabId).toBe(42);
  });

  test("an unknown name lists the paired browsers, never other keys", async () => {
    const r = await ask("snapshot", { browser: "safari" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("edge");
    expect(r.text).toContain("firefox");
  });

  test("calls in parallel on two browsers each reach their own", async () => {
    seenOps.length = 0; ops2.length = 0;
    const [a, b] = await Promise.all([ask("snapshot", { browser: "edge" }), ask("snapshot", { browser: "firefox" })]);
    expect(a.text.startsWith("[edge")).toBe(true);
    expect(b.text.startsWith("[firefox")).toBe(true);
    expect(seenOps.filter((o) => o.op === "snapshot").length).toBe(1);
    expect(ops2.filter((o) => o === "snapshot").length).toBe(1);
  });
});

// browser_compare: the same steps in each paired browser, then only what differs.
// Its own session and two fake browsers, so the state above does not leak in.
describe("compare", () => {
  const EDGE = "bst-cmpa-edge-0001", FOX = "bst-cmpb-fire-0002";
  type Answer = (op: string, params: any) => any;
  const sockets: WebSocket[] = [];
  const opsSeen: Record<string, string[]> = { edge: [], firefox: [] };
  const answers: Record<string, Answer> = {};
  const page = (form: string, extra: Record<string, unknown> = {}) => (op: string): any => {
    if (op === "form") return { url: "https://shop.example/checkout", tabId: 5, title: "Checkout", count: 3, problems: 0, text: form, ...extra };
    if (op === "snapshot") return { url: "https://shop.example/checkout", tabId: 5, count: 2, tree: 'main\n  heading "Checkout"\n  "Total: €42.00"\n  [1] button "Pay"', ...extra };
    return { url: "https://shop.example/checkout", tabId: 5 };
  };
  const FORM = 'form#pay\n  [1] textbox "Email" (email) = "a@b.c" *required\n  [2] combobox "Country" = "Lithuania" [LT]\n  [3] checkbox "Terms" *checked\n  → submit [4] "Pay"';

  async function fakeBrowser(key: string, name: string) {
    const s = asExtension();
    await waitOpen(s);
    s.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      opsSeen[name].push(req.op);
      try { s.send(JSON.stringify({ id: req.id, ok: true, result: answers[name](req.op, req.params) })); }
      catch (e: any) { s.send(JSON.stringify({ id: req.id, ok: false, error: e.message })); }
    };
    s.send(JSON.stringify({ type: "register", key, browser: name }));
    sockets.push(s);
  }

  let c: WebSocket;
  const waiting = new Map<string, (m: any) => void>();
  let n = 0;
  const call = (op: string, params: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string }> => {
    const id = `c-${++n}`;
    return new Promise((res) => { waiting.set(id, res); c.send(JSON.stringify({ id, op, params })); });
  };

  beforeAll(async () => {
    answers.edge = page(FORM); answers.firefox = page(FORM);
    await fakeBrowser(EDGE, "edge");
    await fakeBrowser(FOX, "firefox");
    c = new WebSocket(wsUrl());
    await waitOpen(c);
    c.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); waiting.get(m.id)?.(m); waiting.delete(m.id); };
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(100);
  });
  afterAll(() => { for (const s of [...sockets, c]) try { s.close(); } catch {} });

  test("needs two paired browsers, and names only the session's own", async () => {
    expect((await call("pair", { key: EDGE })).ok).toBe(true);
    const r = await call("compare", {});
    expect(r.ok).toBe(false);
    expect(r.text).toContain("two or more paired browsers");
    expect(r.text).not.toContain(FOX);
    expect(r.text).not.toContain(KEY);
    const unknown = await call("compare", { browsers: ["edge", "firefox"] });
    expect(unknown.ok).toBe(false);
    expect(unknown.text).toContain("No paired browser 'firefox'");
    expect(unknown.text).not.toContain(FOX);
  });

  test("the same page in both says so", async () => {
    expect((await call("pair", { key: FOX })).ok).toBe(true);
    const r = await call("compare", {});
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Compared 2 browsers (form)");
    expect(r.text).toContain("Same in all 2 browsers: URL (https://shop.example/checkout), title, form");
    expect(r.text).not.toContain("Differences");
  });

  test("ref numbers differing between browsers is not a difference", async () => {
    answers.firefox = page(FORM.replace(/\[(\d)\]/g, (_, d) => `[${Number(d) + 10}]`));
    const r = await call("compare", {});
    expect(r.text).toContain("Same in all 2 browsers");
  });

  test("runs the steps in each browser and diffs the form field by field", async () => {
    opsSeen.edge.length = 0; opsSeen.firefox.length = 0;
    answers.firefox = page(FORM
      .replace('= "a@b.c" *required', '= "a@b.c" *required ⚠ "Enter a valid email"')
      .replace('"Pay"', '"Pay" *disabled'), { title: "Checkout – Shop" });
    const r = await call("compare", { steps: [{ navigate: "https://shop.example/checkout" }, { press: "Tab" }] });
    expect(r.ok).toBe(true);
    for (const b of ["edge", "firefox"]) {
      expect(opsSeen[b]).toContain("navigate");
      expect(opsSeen[b]).toContain("press");
      expect(opsSeen[b]).toContain("form");
    }
    expect(r.text).toMatch(/edge \(bst-cmpa-edge-0001\): Done: 2 steps/);
    expect(r.text).toMatch(/firefox \(bst-cmpb-fire-0002\): Done: 2 steps/);
    expect(r.text).toContain("Differences (edge vs firefox)");
    expect(r.text).toContain('textbox "Email" (email)');
    expect(r.text).toContain('⚠ "Enter a valid email"');
    expect(r.text).toContain('→ submit "Pay"');
    expect(r.text).toContain("*disabled");
    expect(r.text).toContain("Checkout – Shop");
    // Fields that agree are not listed.
    expect(r.text).not.toContain('combobox "Country"');
    expect(r.text).toContain("Same in all 2 browsers: URL");
  });

  test("check:'text' adds the page text, showing only lines one browser lacks", async () => {
    answers.firefox = (op) => op === "snapshot"
      ? { url: "https://shop.example/checkout", tabId: 5, count: 1, tree: 'main\n  heading "Checkout"\n  "Total: €41.00"\n  [1] button "Pay"' }
      : page(FORM)(op);
    answers.edge = page(FORM);
    const r = await call("compare", { check: "text" });
    expect(r.text).toContain("text (2 lines differ)");
    expect(r.text).toContain('"Total: €42.00"  — only in edge');
    expect(r.text).toContain('"Total: €41.00"  — only in firefox');
    expect(r.text).not.toContain('heading "Checkout"  —');
    expect(r.text).toContain("Same in all 2 browsers: URL (https://shop.example/checkout), title, form");
  });

  test("a browser that refuses is reported as refusing, not as a difference", async () => {
    answers.edge = page(FORM);
    answers.firefox = () => { throw new Error("Browsteer is locked in this browser. Ask the user to open the page, click the Browsteer button and choose “Allow Claude on …” for that site."); };
    const r = await call("compare", {});
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/firefox \(bst-cmpb-fire-0002\): refused — Browsteer is locked/);
    expect(r.text).toContain("Nothing to compare: only edge answered");
    expect(r.text).not.toContain("Differences");
  });

  test("a refusal during the steps stops that browser only", async () => {
    answers.firefox = (op) => { if (op === "navigate") throw new Error("shop.example is not on the user's allowed list. Ask the user to open that page, then choose “Allow Claude on shop.example” in the Browsteer popup."); return page(FORM)(op); };
    opsSeen.firefox.length = 0;
    const r = await call("compare", { steps: [{ navigate: "https://shop.example/checkout" }] });
    expect(r.text).toMatch(/firefox \(bst-cmpb-fire-0002\): refused \(Stopped at step 1 of 1[^)]*\) — shop\.example is not on the user's allowed list/);
    expect(opsSeen.firefox).not.toContain("form");
  });

  test("the session's site lock covers every browser", async () => {
    answers.firefox = page(FORM, { url: "https://mail.other.test/inbox" });
    answers.edge = page(FORM);
    const r = await call("compare", {});
    expect(r.text).toMatch(/firefox \(bst-cmpb-fire-0002\): refused — This session is locked to shop\.example/);
    expect(r.text).not.toContain("mail.other.test/inbox");
  });

  test("afterwards the default browser is the one it was before", async () => {
    answers.edge = page(FORM); answers.firefox = page(FORM);
    opsSeen.edge.length = 0; opsSeen.firefox.length = 0;
    await call("form", {});
    expect(opsSeen.firefox).toContain("form");
    expect(opsSeen.edge).toEqual([]);
  });
});

// Settings › Activity: the action log in plain words, for the registered extension only.
describe("activity", () => {
  const KEYA = "bst-actv-edge-0001";
  let b: WebSocket;
  let c: WebSocket;
  const heard: any[] = [];
  const waiting = new Map<string, (m: any) => void>();
  let n = 0;
  const call = (op: string, params: Record<string, unknown> = {}): Promise<{ ok: boolean; text: string }> => {
    const id = `a-${++n}`;
    return new Promise((res) => { waiting.set(id, res); c.send(JSON.stringify({ id, op, params })); });
  };
  const PAGE = "https://acts.example/form?token=SECRET123#frag";
  const answer = (op: string): any => {
    if (op === "click") return { url: PAGE, tabId: 3, el: { role: "button", name: "Save" } };
    if (op === "fill") return { url: PAGE, tabId: 3, el: { role: "textbox", name: "Email" } };
    if (op === "read") throw new Error("Browsteer is locked in this browser. Ask the user to open the page and allow it.");
    if (op === "html") throw new Error("Extension timed out after 15000ms on 'html'.");
    return { url: PAGE, tabId: 3 };
  };
  /** Ask as an extension socket; the hub's {type:"activity"} answer, or null. */
  async function activityFrom(sock: WebSocket, list: any[], msg: object = { type: "activity" }): Promise<any> {
    const before = list.length;
    sock.send(JSON.stringify(msg));
    for (let i = 0; i < 40 && !list.slice(before).some((m) => m.type === "activity"); i++) await Bun.sleep(25);
    return list.slice(before).find((m) => m.type === "activity") ?? null;
  }

  beforeAll(async () => {
    b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) { heard.push(req); return; }
      try { b.send(JSON.stringify({ id: req.id, ok: true, result: answer(req.op) })); }
      catch (e: any) { b.send(JSON.stringify({ id: req.id, ok: false, error: e.message })); }
    };
    b.send(JSON.stringify({ type: "register", key: KEYA, browser: "edge" }));
    c = new WebSocket(wsUrl());
    await waitOpen(c);
    c.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); heard.push({ ...m, fromHubToController: true }); waiting.get(m.id)?.(m); waiting.delete(m.id); };
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(100);
    expect((await call("pair", { key: KEYA })).ok).toBe(true);
    await call("navigate", { url: "https://acts.example/next?session=SECRET456" });
    await call("click", { ref: 4, settle: 0 });
    await call("fill", { ref: 2, value: "hunter2-secret" });
    await call("read", { ref: 9 });
    await call("html", {});
  });
  afterAll(() => { for (const s of [b, c]) try { s.close(); } catch {} });

  test("the registered extension gets the actions in plain words, newest first", async () => {
    const r = await activityFrom(b, heard);
    expect(r).not.toBe(null);
    expect(r.keepDays).toBe(30);
    const mine = r.items.filter((i: any) => i.site?.startsWith("acts.example"));
    expect(mine.map((i: any) => i.action)).toEqual([
      "Read the page's HTML",
      "Read the text of [9]",
      "Filled [2] textbox “Email” (14 characters)",
      "Clicked [4] button “Save”",
      "Opened the page",
    ]);
    expect(mine.map((i: any) => i.outcome)).toEqual(["error", "refused", "ok", "ok", "ok"]);
    expect(mine[0].why).toBe("The page didn't answer in time");
    expect(mine[1].why).toBe("Access was locked");
    expect(mine[3].site).toBe("acts.example/form");
  });

  test("each row names the browser and the session; the asking browser is marked", async () => {
    const r = await activityFrom(b, heard);
    const mine = r.items.filter((i: any) => i.site?.startsWith("acts.example"));
    expect(new Set(mine.map((i: any) => i.browser))).toEqual(new Set(["edge"]));
    expect(mine.every((i: any) => i.thisBrowser)).toBe(true);
    const sessions = new Set(mine.map((i: any) => i.session));
    expect(sessions.size).toBe(1);
    const other = r.items.find((i: any) => i.session && !sessions.has(i.session));
    expect(other).toBeTruthy(); // the earlier tests' session is a different one
    expect(other.thisBrowser).toBe(false);
  });

  test("no typed text, query string or fragment is ever sent", async () => {
    const r = await activityFrom(b, heard);
    const json = JSON.stringify(r);
    for (const secret of ["hunter2", "SECRET123", "SECRET456", "token=", "#frag", KEYA, KEY]) expect(json).not.toContain(secret);
  });

  test("limit is honoured", async () => {
    const r = await activityFrom(b, heard, { type: "activity", limit: 2 });
    expect(r.items.length).toBe(2);
  });

  test("a controller cannot ask for it, even with the token", async () => {
    const before = heard.length;
    c.send(JSON.stringify({ type: "activity" }));
    await Bun.sleep(200);
    expect(heard.slice(before).some((m) => m.type === "activity")).toBe(false);
  });

  test("an extension socket that has not registered cannot ask for it", async () => {
    const r = await knock(asExtension(), { type: "activity" });
    expect(r.silent).toBe(true);
  });
});

describe("keyless YOLO mode", () => {
  const KEY_Y1 = "bst-yolo-1111-aaaa";
  const KEY_Y2 = "bst-yolo-2222-bbbb";

  async function openCtl() {
    const c = new WebSocket(wsUrl());
    const waits = new Map<string, (m: any) => void>();
    let n = 0;
    await waitOpen(c);
    c.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); waits.get(m.id)?.(m); waits.delete(m.id); };
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(60);
    const call = (op: string, params: Record<string, unknown> = {}) => new Promise<{ ok: boolean; text: string }>((res) => {
      const id = `yk-${++n}`;
      waits.set(id, res);
      c.send(JSON.stringify({ id, op, params }));
    });
    return { c, call };
  }

  async function openExt(key: string, browser: string, yolo: boolean, onOp?: (req: any) => any) {
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      const result = onOp ? onOp(req) : snapResult(`https://${browser}.example/`, 10);
      b.send(JSON.stringify({ id: req.id, ok: true, result }));
    };
    b.send(JSON.stringify({ type: "register", key, browser, yolo }));
    await Bun.sleep(60);
    return b;
  }

  test("without YOLO, an unpaired session is still refused", async () => {
    const { c, call } = await openCtl();
    try {
      const r = await call("snapshot");
      expect(r.ok).toBe(false);
      expect(r.text).toContain("Not paired");
      const p = await call("pair", {});
      expect(p.ok).toBe(false);
      expect(p.text).toContain("No browser is in YOLO mode");
    } finally { c.close(); }
  });

  test("a fresh session auto-connects to the sole YOLO browser without a key and never leaks the key", async () => {
    const b = await openExt(KEY_Y1, "firefox", true);
    const { c, call } = await openCtl();
    try {
      const s = await call("snapshot");
      expect(s.ok).toBe(true);
      expect(s.text).toContain("https://firefox.example/");
      expect(s.text).not.toContain(KEY_Y1);

      const p = await call("pair", {});
      expect(p.ok).toBe(true);
      expect(p.text).toContain("firefox (YOLO)");
      expect(p.text).not.toContain(KEY_Y1);
    } finally { c.close(); b.close(); await Bun.sleep(60); }
  });

  test("turning YOLO off unpairs keyless sessions immediately", async () => {
    const b = await openExt(KEY_Y1, "firefox", true);
    const { c, call } = await openCtl();
    try {
      expect((await call("snapshot")).ok).toBe(true);
      b.send(JSON.stringify({ type: "yolo", on: false }));
      await Bun.sleep(60);
      const after = await call("snapshot");
      expect(after.ok).toBe(false);
      expect(after.text).toContain("Not paired");
    } finally { c.close(); b.close(); await Bun.sleep(60); }
  });

  test("with two YOLO browsers, browser name selects one without a key and compare works keyless", async () => {
    const b1 = await openExt(KEY_Y1, "firefox", true, (req) => req.op === "form"
      ? { url: "https://shop.example/", title: "Shop", tabId: 10, count: 1, problems: 0, text: '[1] textbox "Email" =""' }
      : snapResult("https://shop.example/", 10));
    const b2 = await openExt(KEY_Y2, "chrome", true, (req) => req.op === "form"
      ? { url: "https://shop.example/", title: "Shop", tabId: 20, count: 1, problems: 0, text: '[1] textbox "Email" =""' }
      : snapResult("https://shop.example/", 20));
    const { c, call } = await openCtl();
    try {
      const ambig = await call("snapshot");
      expect(ambig.ok).toBe(false);
      expect(ambig.text).toContain("Multiple browsers are in YOLO mode");
      expect(ambig.text).toContain("firefox");
      expect(ambig.text).toContain("chrome");
      expect(ambig.text).not.toContain(KEY_Y1);
      expect(ambig.text).not.toContain(KEY_Y2);

      const one = await call("snapshot", { browser: "firefox" });
      expect(one.ok).toBe(true);
      expect(one.text).toContain("[firefox (YOLO)]");
      expect(one.text).not.toContain(KEY_Y1);

      const cmp = await call("compare", {});
      expect(cmp.ok).toBe(true);
      expect(cmp.text).toContain("Same in all 2 browsers");
      expect(cmp.text).not.toContain(KEY_Y1);
      expect(cmp.text).not.toContain(KEY_Y2);
    } finally { c.close(); b1.close(); b2.close(); await Bun.sleep(60); }
  });
});

describe("Phase 1 fast verbs", () => {
  const KEY_P1 = "bst-ph1a-1111-aaaa";
  const DL_DIR = join(DB_DIR, "dl-phase1");
  const seenOps: { op: string; params: any }[] = [];
  const progressFrames: any[] = [];
  const waits = new Map<string, (m: any) => void>();
  let extSock: WebSocket;
  let ctlSock: WebSocket;
  let opHandler: (req: any) => any = () => ({ url: "https://a.example/", tabId: 70 });
  let prevConfigRaw: string | null = null;
  let reqSeq = 0;

  function call(op: string, params: Record<string, unknown> = {}): Promise<{ id: string; ok: boolean; text: string }> {
    const id = `p1-${++reqSeq}`;
    return new Promise((resolve) => {
      waits.set(id, resolve);
      ctlSock.send(JSON.stringify({ id, op, params }));
    });
  }

  beforeAll(async () => {
    const cfgPath = join(DB_DIR, "config.json");
    try { prevConfigRaw = readFileSync(cfgPath, "utf8"); } catch { prevConfigRaw = null; }
    const cfg = prevConfigRaw ? JSON.parse(prevConfigRaw) : {};
    mkdirSync(DL_DIR, { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, downloadDir: DL_DIR }));

    extSock = asExtension();
    await waitOpen(extSock);
    extSock.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seenOps.push({ op: req.op, params: req.params });
      const result = opHandler(req);
      extSock.send(JSON.stringify({ id: req.id, ok: true, result }));
    };
    extSock.send(JSON.stringify({ type: "register", key: KEY_P1, browser: "chrome", yolo: false }));

    ctlSock = new WebSocket(wsUrl());
    await waitOpen(ctlSock);
    ctlSock.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === "progress") { progressFrames.push(m); return; }
      if (m.id && waits.has(m.id)) {
        waits.get(m.id)!(m);
        waits.delete(m.id);
      }
    };
    ctlSock.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(60);

    expect((await call("pair", { key: KEY_P1 })).ok).toBe(true);
    opHandler = () => snapResult("https://a.example/home", 70);
    expect((await call("snapshot")).ok).toBe(true);
  });

  afterAll(async () => {
    try { ctlSock?.close(); extSock?.close(); } catch {}
    if (prevConfigRaw !== null) {
      try { writeFileSync(join(DB_DIR, "config.json"), prevConfigRaw); } catch {}
    }
    try { rmSync(DL_DIR, { recursive: true, force: true }); } catch {}
    await Bun.sleep(60);
  });

  test("navigate passes wait: true, skips snapshot by default, and returns inline snapshot with snapshot:'interactive'", async () => {
    opHandler = (req) => {
      if (req.op === "navigate") return { url: req.params.url, tabId: 70 };
      if (req.op === "snapshot") return snapResult("https://a.example/next", 70);
      return { url: "https://a.example/", tabId: 70 };
    };

    seenOps.length = 0;
    const plain = await call("navigate", { url: "https://a.example/plain" });
    expect(plain.ok).toBe(true);
    expect(plain.text).toContain("Navigated to https://a.example/plain.");
    expect(plain.text).toContain("Re-snapshot");
    expect(seenOps.map((o) => o.op)).toEqual(["navigate"]);
    expect(seenOps[0].params.wait).toBe(true);

    seenOps.length = 0;
    const inline = await call("navigate", { url: "https://a.example/next", snapshot: "interactive" });
    expect(inline.ok).toBe(true);
    expect(inline.text).toContain("Navigated to https://a.example/next.");
    expect(inline.text).toContain("Snapshot (interactive, 3 refs):");
    expect(inline.text).toContain('[1] button "Go"');
    expect(seenOps.map((o) => o.op)).toEqual(["navigate", "snapshot"]);
    expect(seenOps[0].params.wait).toBe(true);
    expect(seenOps[1].params.interactiveOnly).toBe(true);
  });

  test("wait_for requires a condition, forwards text/networkIdleMs, and appends inline snapshot when requested", async () => {
    opHandler = (req) => {
      if (req.op === "waitFor") return { url: "https://a.example/ready", tabId: 70, waitedMs: 45 };
      if (req.op === "snapshot") return snapResult("https://a.example/ready", 70);
      return { url: "https://a.example/ready", tabId: 70 };
    };

    seenOps.length = 0;
    const empty = await call("wait_for", {});
    expect(empty.ok).toBe(false);
    expect(empty.text).toContain("at least one condition");
    expect(seenOps.length).toBe(0);

    seenOps.length = 0;
    const matched = await call("wait_for", { text: "Order ready", networkIdleMs: 300, snapshot: "interactive" });
    expect(matched.ok).toBe(true);
    expect(matched.text).toContain("Matched in 45 ms");
    expect(matched.text).toContain("Snapshot (interactive, 3 refs):");
    expect(matched.text).toContain('[1] button "Go"');
    expect(seenOps.map((o) => o.op)).toEqual(["waitFor", "snapshot"]);
    expect(seenOps[0].params.text).toBe("Order ready");
    expect(seenOps[0].params.networkIdleMs).toBe(300);
    expect(seenOps[1].params.interactiveOnly).toBe(true);
  });

  test("batch fetch dispatches one fetchBatch op, extracts json/regex, saves into saveDir, and refuses cross-site URLs", async () => {
    opHandler = (req) => {
      if (req.op === "fetchBatch") {
        const items: { url: string }[] = req.params.items;
        return {
          results: items.map((it) => {
            if (it.url.includes("/json/")) {
              const id = it.url.endsWith("/1") ? 1 : 2;
              return {
                ok: true, status: 200, contentType: "application/json", finalUrl: it.url,
                bodyBase64: btoa(JSON.stringify({ data: { items: [{ price: id * 100 }] } })),
              };
            }
            return {
              ok: true, status: 200, contentType: "text/html", finalUrl: it.url,
              bodyBase64: btoa(`<h1>Item</h1><span>Price: $${it.url.endsWith("a") ? 19 : 29}</span>`),
            };
          }),
        };
      }
      return { url: "https://a.example/", tabId: 70 };
    };

    seenOps.length = 0;
    const jsonRes = await call("fetch", {
      urls: ["https://a.example/json/1", "https://a.example/json/2"],
      extract: "json:data.items[0].price",
    });
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.text).toContain("Fetched 2/2 URLs");
    expect(jsonRes.text).toContain("| 100");
    expect(jsonRes.text).toContain("| 200");
    expect(seenOps.map((o) => o.op)).toEqual(["fetchBatch"]);
    expect(seenOps[0].params.items).toHaveLength(2);
    expect(seenOps[0].params.followRedirects).toBe(false);

    seenOps.length = 0;
    const regRes = await call("fetch", {
      urls: ["https://a.example/page-a", "https://a.example/page-b"],
      extract: "regex:Price:\\s*\\$(\\d+)",
      saveDir: "batch-run",
    });
    expect(regRes.ok).toBe(true);
    expect(regRes.text).toContain("Fetched 2/2 URLs");
    expect(regRes.text).toContain("| 19");
    expect(regRes.text).toContain("| 29");
    expect(seenOps.map((o) => o.op)).toEqual(["fetchBatch"]);
    const savedA = join(DL_DIR, "batch-run", "001-page-a.html");
    const savedB = join(DL_DIR, "batch-run", "002-page-b.html");
    expect(regRes.text).toContain(`→ ${savedA}`);
    expect(regRes.text).toContain(`→ ${savedB}`);
    expect(readFileSync(savedA, "utf8")).toContain("Price: $19");
    expect(readFileSync(savedB, "utf8")).toContain("Price: $29");

    seenOps.length = 0;
    const cross = await call("fetch", {
      urls: ["https://a.example/json/1", "https://evil.other.test/secret"],
    });
    expect(cross.ok).toBe(false);
    expect(cross.text).toContain("limited to a.example");
    expect(seenOps.length).toBe(0);
  });

  test("do coalesces fillForm + consecutive select + read into 1 batch op, redacts values, and runs waitFor", async () => {
    opHandler = (req) => {
      if (req.op === "batch") {
        return {
          url: "https://a.example/checkout",
          tabId: 70,
          results: req.params.steps.map((st: any) =>
            st.op === "read"
              ? { ok: true, op: "read", value: "Total: $42" }
              : { ok: true, op: st.op, summary: `${st.op} [${st.ref}]` },
          ),
        };
      }
      if (req.op === "waitFor") {
        return { url: "https://a.example/checkout", tabId: 70, waitedMs: 12 };
      }
      return { url: "https://a.example/checkout", tabId: 70 };
    };

    seenOps.length = 0;
    const r = await call("do", {
      steps: [
        { fillForm: { "1": "alice@example.com", "2": "TopSecretPass99!" } },
        { ref: 3, select: "Express" },
        { read: 4 },
        { waitFor: { text: "Order confirmed" } },
      ],
      finalSnapshot: false,
    });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Done: 4 steps");
    expect(r.text).toContain("fillForm (2 fields)");
    expect(r.text).toContain("Total: $42");
    expect(r.text).toContain("Matched in 12 ms");
    expect(r.text).not.toContain("alice@example.com");
    expect(r.text).not.toContain("TopSecretPass99!");

    const batches = seenOps.filter((o) => o.op === "batch");
    expect(batches).toHaveLength(1);
    expect(batches[0].params.steps).toEqual([
      { op: "fill", ref: 1, value: "alice@example.com" },
      { op: "fill", ref: 2, value: "TopSecretPass99!" },
      { op: "select", ref: 3, value: "Express" },
      { op: "read", ref: 4 },
    ]);
    expect(seenOps.map((o) => o.op)).toEqual(["batch", "waitFor"]);
    expect(seenOps[1].params.text).toBe("Order confirmed");

    // Batched ref+fill also redacts the filled value with ‹N chars›
    seenOps.length = 0;
    const redacted = await call("do", {
      steps: [
        { ref: 5, fill: "HiddenValue123" },
        { read: 6 },
      ],
      finalSnapshot: false,
    });
    expect(redacted.ok).toBe(true);
    expect(redacted.text).toContain("‹14 chars›");
    expect(redacted.text).not.toContain("HiddenValue123");
    expect(seenOps.map((o) => o.op)).toEqual(["batch"]);
  });

  test("do emits progress frames on the control socket during multi-step runs", async () => {
    opHandler = (req) => {
      if (req.op === "batch") {
        return {
          url: "https://a.example/checkout",
          tabId: 70,
          results: req.params.steps.map((st: any) => ({ ok: true, op: st.op, summary: `${st.op} [${st.ref}]` })),
        };
      }
      if (req.op === "waitFor") {
        return { url: "https://a.example/checkout", tabId: 70, waitedMs: 8 };
      }
      return { url: "https://a.example/checkout", tabId: 70 };
    };

    progressFrames.length = 0;
    const r = await call("do", {
      steps: [
        { fillForm: { "1": "a@b.c", "2": "pw" } },
        { ref: 3, select: "Standard" },
        { wait: 10 },
        { waitFor: { text: "Done" } },
      ],
      finalSnapshot: false,
    });
    expect(r.ok).toBe(true);
    const mine = progressFrames.filter((f) => f.id === r.id);
    expect(mine.length).toBeGreaterThanOrEqual(4);
    for (const f of mine) {
      expect(f.type).toBe("progress");
      expect(f.total).toBe(4);
      expect(f.progress).toBeGreaterThanOrEqual(1);
      expect(f.progress).toBeLessThanOrEqual(4);
      expect(typeof f.message).toBe("string");
      expect(f.message.length).toBeGreaterThan(0);
    }
    expect(mine.map((f) => f.progress)).toContain(1);
    expect(mine.map((f) => f.progress)).toContain(2);
    expect(mine.map((f) => f.progress)).toContain(3);
    expect(mine.map((f) => f.progress)).toContain(4);
  });
});

describe("Round 2 hardening & Phase 2", () => {
  const KEY_R2A = "bst-r201-aaaa-1111";
  const KEY_R2B = "bst-r202-bbbb-2222";

  async function openCtl() {
    const c = new WebSocket(wsUrl());
    const waits = new Map<string, (m: any) => void>();
    let n = 0;
    await waitOpen(c);
    c.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); if (m.id && m.type !== "progress") { waits.get(m.id)?.(m); waits.delete(m.id); } };
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(50);
    const call = (op: string, params: Record<string, unknown> = {}) => new Promise<{ ok: boolean; text: string }>((res) => {
      const id = `r2-${++n}`; waits.set(id, res); c.send(JSON.stringify({ id, op, params }));
    });
    return { c, call };
  }

  test("C2: browser disconnect immediately rejects in-flight pending ops", async () => {
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      // Intentionally never reply; close socket mid-request.
      setTimeout(() => b.close(), 30);
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R2A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      expect((await call("pair", { key: KEY_R2A })).ok).toBe(true);
      const t0 = performance.now();
      const r = await call("snapshot", {});
      const elapsed = performance.now() - t0;
      expect(r.ok).toBe(false);
      expect(r.text).toMatch(/disconnected/i);
      expect(elapsed).toBeLessThan(1500);
    } finally { c.close(); try { b.close(); } catch {} await Bun.sleep(40); }
  });

  test("H1: page dialog notes stay isolated per controller session", async () => {
    const b1 = asExtension();
    const b2 = asExtension();
    await Promise.all([waitOpen(b1), waitOpen(b2)]);
    b1.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      b1.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://secret-bank.example/", 1), _dialogs: ["alert: SECRET-PIN-9999"] } }));
    };
    b2.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      b2.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://public.example/", 2) }));
    };
    b1.send(JSON.stringify({ type: "register", key: KEY_R2A, browser: "firefox", yolo: false }));
    b2.send(JSON.stringify({ type: "register", key: KEY_R2B, browser: "chrome", yolo: false }));
    await Bun.sleep(60);
    const ctl1 = await openCtl();
    const ctl2 = await openCtl();
    try {
      await ctl1.call("pair", { key: KEY_R2A });
      await ctl2.call("pair", { key: KEY_R2B });
      const [r1, r2] = await Promise.all([ctl1.call("snapshot", {}), ctl2.call("snapshot", {})]);
      expect(r1.text).toContain("SECRET-PIN-9999");
      expect(r2.text).not.toContain("SECRET-PIN-9999");
    } finally { ctl1.c.close(); ctl2.c.close(); b1.close(); b2.close(); await Bun.sleep(50); }
  });

  test("Phase 2: click with native push settle skips pulse polling and returns compact inline diff", async () => {
    const ops: string[] = [];
    let step = 0;
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      ops.push(req.op);
      if (req.op === "snapshot") {
        const base = 'main\n  [1] button "Add"\n  [2] button "Help"\n  [4] link "Home"\n  [5] link "Catalog"\n  [6] link "About"\n  [7] link "Contact"\n  "Storefront"';
        const tree = step === 0
          ? `${base}\n  "Items: 0"`
          : `${base}\n  "Items: 1"\n  [3] button "Checkout"`;
        b.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://shop.example/", 5), tree } }));
        return;
      }
      if (req.op === "click") {
        step = 1;
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: { url: "https://shop.example/", tabId: 5, el: { role: "button", name: "Add" }, settled: { settledMs: 42, urlChanged: false, unloading: false, reacted: true } },
        }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://shop.example/", tabId: 5 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R2A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R2A });
      expect((await call("snapshot", {})).ok).toBe(true);
      ops.length = 0;
      const r = await call("click", { ref: 1, snapshot: "diff" });
      expect(r.ok).toBe(true);
      expect(ops).toEqual(["click", "snapshot"]); // zero pulse polling!
      expect(r.text).toContain("settled 42 ms");
      expect(r.text).toContain("Δ");
      expect(r.text).toContain('+ [3] button "Checkout"');
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("Phase 2: browser_compare runs browsers in parallel", async () => {
    const b1 = asExtension();
    const b2 = asExtension();
    await Promise.all([waitOpen(b1), waitOpen(b2)]);
    const makeHandler = (sock: WebSocket, tabId: number) => (ev: MessageEvent) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      setTimeout(() => {
        const res = req.op === "form"
          ? { url: "https://cmp.example/", title: "Cmp", tabId, count: 1, problems: 0, text: '[1] textbox "Q" =""' }
          : snapResult("https://cmp.example/", tabId);
        sock.send(JSON.stringify({ id: req.id, ok: true, result: res }));
      }, 150);
    };
    b1.onmessage = makeHandler(b1, 11);
    b2.onmessage = makeHandler(b2, 22);
    b1.send(JSON.stringify({ type: "register", key: KEY_R2A, browser: "firefox", yolo: false }));
    b2.send(JSON.stringify({ type: "register", key: KEY_R2B, browser: "chrome", yolo: false }));
    await Bun.sleep(60);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R2A });
      await call("pair", { key: KEY_R2B });
      // Establish session site lock first so compare can run both non-YOLO browsers in parallel.
      expect((await call("snapshot", {})).ok).toBe(true);
      const t0 = performance.now();
      const r = await call("compare", {});
      const elapsed = performance.now() - t0;
      expect(r.ok).toBe(true);
      expect(r.text).toContain("Same in all 2 browsers");
      expect(elapsed).toBeLessThan(280); // parallel ~150ms, serial would be >=300ms
    } finally { c.close(); b1.close(); b2.close(); await Bun.sleep(50); }
  });
});

describe("Round 3 hardening & single-RT", () => {
  const KEY_R3A = "bst-r301-aaaa-1111";
  const KEY_R3B = "bst-r302-bbbb-2222";

  async function openCtl() {
    const c = new WebSocket(wsUrl());
    const waits = new Map<string, (m: any) => void>();
    let n = 0;
    await waitOpen(c);
    c.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && m.type !== "progress") { waits.get(m.id)?.(m); waits.delete(m.id); }
    };
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(50);
    const call = (op: string, params: Record<string, unknown> = {}, customId?: string) =>
      new Promise<{ id: string; ok: boolean; text: string }>((res) => {
        const id = customId ?? `r3-${++n}`;
        waits.set(id, res);
        c.send(JSON.stringify({ id, op, params }));
      });
    return { c, call };
  }

  test("end-to-end cancel sends {type:'cancel', id} to extension and unblocks queued call immediately", async () => {
    const receivedCancels: string[] = [];
    let waitForExtId: string | null = null;
    let waitForReqIdParam: string | null = null;
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type === "cancel") { receivedCancels.push(req.id); return; }
      if (req.type) return;
      if (req.op === "waitFor") {
        waitForExtId = req.id;
        waitForReqIdParam = req.params._reqId;
        // Intentionally hang until cancelled (never reply)
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/", tabId: 1, text: "unblocked!" } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      expect((await call("pair", { key: KEY_R3A })).ok).toBe(true);
      const t0 = performance.now();
      const slowP = call("wait_for", { text: "never appears", timeoutMs: 25_000 }, "cancel-me-1");
      const queuedP = call("read", { ref: 1 }, "after-cancel-2");
      await Bun.sleep(60);
      expect(waitForExtId).not.toBe(null);
      expect(waitForReqIdParam).toBe(waitForExtId);
      c.send(JSON.stringify({ type: "cancel", id: "cancel-me-1" }));
      const [slowRes, nextRes] = await Promise.all([slowP, queuedP]);
      const elapsed = performance.now() - t0;
      expect(slowRes.ok).toBe(false);
      expect(slowRes.text).toMatch(/cancel/i);
      expect(nextRes.ok).toBe(true);
      expect(nextRes.text).toBe("unblocked!");
      expect(elapsed).toBeLessThan(1000);
      await Bun.sleep(30);
      expect(receivedCancels).toContain(waitForExtId!);
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("fetchBatch saveDir rejects symlinked target file after extension append and rejects fromPage", async () => {
    const dlRoot = mkdtempSync(join(tmpdir(), "browsteer-r3-dl-"));
    const dlDir = join(dlRoot, "dl");
    const outsideDir = join(dlRoot, "outside");
    const batchDir = join(dlDir, "sub");
    mkdirSync(batchDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "secret.json");
    writeFileSync(outsideFile, "ORIGINAL_SECRET");
    // Slug for https://a.example/item is 001-item, then extFromContentType("application/json") appends ".json"
    let linked = true;
    try { symlinkSync(outsideFile, join(batchDir, "001-item.json")); } catch { linked = false; }

    const cfgPath = join(DB_DIR, "config.json");
    const prevCfg = readFileSync(cfgPath, "utf8");
    writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(prevCfg), downloadDir: dlDir }));

    const seen: any[] = [];
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push(req);
      if (req.op === "fetchBatch") {
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: {
            results: req.params.items.map((it: any) => ({
              ok: true, status: 200, contentType: "application/json", finalUrl: it.url,
              bodyBase64: btoa('{"pwned":true}'),
            })),
          },
        }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://a.example/", 1) }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R3A });
      await call("snapshot", {});

      // fromPage: true in batch urls mode is rejected cleanly
      const fp = await call("fetch", { urls: ["https://a.example/item"], fromPage: true });
      expect(fp.ok).toBe(false);
      expect(fp.text).toContain("fromPage is not supported in batch urls mode");

      // skipBinary and maxBytes passed on inline batch items
      seen.length = 0;
      const inline = await call("fetch", { urls: ["https://a.example/item"], maxBytes: 4096 });
      expect(inline.ok).toBe(true);
      const batchReq = seen.find((o) => o.op === "fetchBatch");
      expect(batchReq.params.items[0].skipBinary).toBe(true);
      expect(batchReq.params.items[0].maxBytes).toBe(4096);

      // Symlinked target after extension append is refused and outsideFile is untouched
      if (linked) {
        const res = await call("fetch", { urls: ["https://a.example/item"], saveDir: "sub" });
        expect(res.ok).toBe(false);
        expect(res.text).toContain("must be inside");
        expect(readFileSync(outsideFile, "utf8")).toBe("ORIGINAL_SECRET");
      }
    } finally {
      c.close();
      b.close();
      writeFileSync(cfgPath, prevCfg);
      rmSync(dlRoot, { recursive: true, force: true });
      await Bun.sleep(40);
    }
  });

  test("mixed YOLO + non-YOLO session: calling YOLO browser does not overwrite locked site", async () => {
    const bSafe = asExtension();
    const bYolo = asExtension();
    await Promise.all([waitOpen(bSafe), waitOpen(bYolo)]);
    let safeUrl = "https://bank.example/account";
    bSafe.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      bSafe.send(JSON.stringify({ id: req.id, ok: true, result: snapResult(safeUrl, 10) }));
    };
    bYolo.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      bYolo.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://other.test/page", 20) }));
    };
    bSafe.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    bYolo.send(JSON.stringify({ type: "register", key: KEY_R3B, browser: "chrome", yolo: true }));
    await Bun.sleep(60);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R3A });
      await call("pair", { key: KEY_R3B });
      // Establish site lock on non-YOLO browser (bank.example)
      expect((await call("snapshot", { browser: "firefox" })).ok).toBe(true);
      // Use YOLO browser on other.test — must succeed AND not overwrite ctl.site
      expect((await call("snapshot", { browser: "chrome" })).ok).toBe(true);
      // Now non-YOLO browser tries to read other.test — MUST still be locked to bank.example!
      safeUrl = "https://other.test/evil";
      const leaked = await call("snapshot", { browser: "firefox" });
      expect(leaked.ok).toBe(false);
      expect(leaked.text).toContain("locked to bank.example");
    } finally { c.close(); bSafe.close(); bYolo.close(); await Bun.sleep(50); }
  });

  test("parallel browser_compare on two non-YOLO browsers enforces one consistent site lock", async () => {
    const b1 = asExtension();
    const b2 = asExtension();
    await Promise.all([waitOpen(b1), waitOpen(b2)]);
    b1.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      setTimeout(() => {
        b1.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://site-a.example/form", title: "A", tabId: 1, count: 1, problems: 0, text: '[1] textbox "Q" =""' } }));
      }, 20);
    };
    b2.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      setTimeout(() => {
        b2.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://site-b.example/secret", title: "B", tabId: 2, count: 1, problems: 0, text: '[1] textbox "Secret" ="TOPSECRET"' } }));
      }, 60);
    };
    b1.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    b2.send(JSON.stringify({ type: "register", key: KEY_R3B, browser: "chrome", yolo: false }));
    await Bun.sleep(60);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R3A });
      await call("pair", { key: KEY_R3B });
      // ctl.site is null before compare; b1 locks site-a.example, b2 on site-b.example must be refused!
      const cmp = await call("compare", {});
      expect(cmp.ok).toBe(false);
      expect(cmp.text).toContain("locked to site-a.example");
      expect(cmp.text).not.toContain("TOPSECRET");
      // And ctl.site is now propagated to site-a.example for subsequent ops
      const follow = await call("snapshot", { browser: "chrome" });
      expect(follow.ok).toBe(false);
      expect(follow.text).toContain("locked to site-a.example");
    } finally { c.close(); b1.close(); b2.close(); await Bun.sleep(50); }
  });

  test("snapshot:'diff' matches interactiveOnly, passes expectEpoch, and uses single-RT r.snapshot", async () => {
    const seen: { op: string; params: any }[] = [];
    const b = asExtension();
    await waitOpen(b);
    const baseTree = 'main\n  [1] button "Add"\n  [2] button "Help"\n  [4] link "Home"\n  [5] link "Catalog"\n  [6] link "About"\n  [7] link "Contact"';
    const nextTree = `${baseTree}\n  [3] button "Checkout"`;
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push({ op: req.op, params: req.params });
      if (req.op === "snapshot") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://shop.example/", 5), tree: baseTree, epoch: "ep-101" } }));
        return;
      }
      if (req.op === "click") {
        // Single-round-trip: extension returns embedded snapshot!
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: {
            url: "https://shop.example/", tabId: 5,
            settled: { settledMs: 25, urlChanged: false, unloading: false, reacted: true },
            snapshot: { url: "https://shop.example/", tabId: 5, count: 7, tree: nextTree, epoch: "ep-102" },
          },
        }));
        return;
      }
      if (req.op === "select") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://shop.example/", tabId: 5, selected: "Express" } }));
        return;
      }
      if (req.op === "press") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://shop.example/", tabId: 5 } }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://shop.example/", tabId: 5 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R3A });
      // Initial interactiveOnly: true snapshot sets lastSnap mode and epoch
      expect((await call("snapshot", { interactiveOnly: true })).ok).toBe(true);
      seen.length = 0;
      const r = await call("click", { ref: 1, snapshot: "diff" });
      expect(r.ok).toBe(true);
      // Single round-trip: ONLY 1 extension call ("click"), ZERO trailing "snapshot" call!
      expect(seen.map((o) => o.op)).toEqual(["click"]);
      expect(seen[0].params.expectEpoch).toBe("ep-101");
      expect(seen[0].params.snapshotOpts.interactiveOnly).toBe(true);
      expect(r.text).toContain('+ [3] button "Checkout"');

      // Next ref op carries the updated epoch "ep-102" AND press/select forward settleMs
      seen.length = 0;
      await call("select", { ref: 2, value: "Express", settleMs: 400 });
      await call("press", { key: "Enter", ref: 3, settleMs: 250 });
      expect(seen[0].params.expectEpoch).toBe("ep-102");
      expect(seen[0].params.settleMs).toBe(400);
      expect(seen[1].params.expectEpoch).toBe("ep-102");
      expect(seen[1].params.settleMs).toBe(250);
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("navigate records redirected r.url as lastUrl and warns when ready:false", async () => {
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      if (req.op === "navigate") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/final-dest", tabId: 9, ready: false } }));
        return;
      }
      if (req.op === "snapshot") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://a.example/final-dest", 9) }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/final-dest", tabId: 9 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R3A });
      const nav = await call("navigate", { url: "https://a.example/start" });
      expect(nav.ok).toBe(true);
      expect(nav.text).toContain("Navigated to https://a.example/final-dest.");
      expect(nav.text).toContain("⚠ page still loading");
      // Snapshot on final-dest should NOT warn about URL changing from /start -> /final-dest
      const sn = await call("snapshot", {});
      expect(sn.ok).toBe(true);
      expect(sn.text).not.toContain("tab URL changed");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("browser_do finalSnapshot:'none' skips trailing snapshot call", async () => {
    const seen: string[] = [];
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push(req.op);
      if (req.op === "batch") {
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: { url: "https://a.example/f", tabId: 3, results: req.params.steps.map((s: any) => ({ ok: true, op: s.op, summary: "ok" })) },
        }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://a.example/f", 3) }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R3A });
      seen.length = 0;
      const r = await call("do", { steps: [{ fillForm: { "1": "hello" } }], finalSnapshot: "none" });
      expect(r.ok).toBe(true);
      expect(seen).toEqual(["batch"]);
      expect(r.text).not.toContain("Final page");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("duplicate-key WS registration does not hijack an active live browser socket", async () => {
    const b1 = asExtension();
    await waitOpen(b1);
    b1.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      b1.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/", tabId: 1, text: "FROM_ORIGINAL" } }));
    };
    b1.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    await Bun.sleep(60);

    // Second socket attempts to register the same key while b1 is open
    const bDup = asExtension();
    await waitOpen(bDup);
    let dupMsg: any = null;
    const closed = new Promise<number>((res) => {
      bDup.onmessage = (ev) => { dupMsg = JSON.parse(String(ev.data)); };
      bDup.onclose = (ev) => { res(ev.code); };
    });
    bDup.send(JSON.stringify({ type: "register", key: KEY_R3A, browser: "firefox", yolo: false }));
    const closeCode = await closed;
    expect(dupMsg?.type).toBe("denied");
    expect(dupMsg?.reason).toContain("Key already connected");
    expect(closeCode).toBe(4009);

    // Original socket b1 still owns KEY_R3A and serves ops
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R3A });
      const r = await call("read", { ref: 1 });
      expect(r.ok).toBe(true);
      expect(r.text).toBe("FROM_ORIGINAL");
    } finally { c.close(); b1.close(); try { bDup.close(); } catch {} await Bun.sleep(40); }
  });
});

describe("Round 4 correctness, security & token efficiency", () => {
  const KEY_R4A = "bst-r401-aaaa-1111";

  async function openCtl() {
    const c = new WebSocket(wsUrl());
    const waits = new Map<string, (m: any) => void>();
    let n = 0;
    await waitOpen(c);
    c.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && m.type !== "progress") { waits.get(m.id)?.(m); waits.delete(m.id); }
    };
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(50);
    const call = (op: string, params: Record<string, unknown> = {}) =>
      new Promise<{ id: string; ok: boolean; text: string }>((res) => {
        const id = `r4-${++n}`;
        waits.set(id, res);
        c.send(JSON.stringify({ id, op, params }));
      });
    return { c, call };
  }

  test("browser_form & browser_scan update docEpoch so subsequent fill/click sends the new epoch", async () => {
    const seen: { op: string; params: any }[] = [];
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push({ op: req.op, params: req.params });
      if (req.op === "snapshot") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://a.example/p1", 10), epoch: "ep-1" } }));
        return;
      }
      if (req.op === "navigate") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p2", tabId: 10, ready: true } }));
        return;
      }
      if (req.op === "form") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p2", tabId: 10, count: 1, problems: 0, text: '[1] textbox "Email"', epoch: "ep-2" } }));
        return;
      }
      if (req.op === "scan") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p2", tabId: 10, count: 1, area: "viewport", tree: '[2] button "Submit" @10,20', epoch: "ep-3" } }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p2", tabId: 10 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R4A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R4A });
      await call("snapshot", {});
      await call("navigate", { url: "https://a.example/p2" });

      const formRes = await call("form", {});
      expect(formRes.ok).toBe(true);
      expect(formRes.text).toContain("Refs use the same page-lifetime numbering as snapshot.");
      seen.length = 0;
      await call("fill", { ref: 1, value: "user@a.example" });
      expect(seen[0].params.expectEpoch).toBe("ep-2");

      const scanRes = await call("scan", {});
      expect(scanRes.ok).toBe(true);
      expect(scanRes.text).toContain("Refs use the same page-lifetime numbering as snapshot");
      seen.length = 0;
      await call("click", { ref: 2, settle: 0 });
      expect(seen[0].params.expectEpoch).toBe("ep-3");
      expect(seen[0].params.settleMs).toBe(0);
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("browser_memos and browser_*_filter are site-locked when siteLock is active", async () => {
    // Seed DB with memos and a pre-existing filter across two sites directly via sqlite
    const db = new Database(join(DB_DIR, "browsteer.db"));
    const now = Date.now();
    db.prepare(`INSERT OR REPLACE INTO memos (host, target, role, name, hits, created_at, last_hit) VALUES (?, ?, ?, ?, 3, ?, ?)`).run("app.a.example", "checkout", "button", "Checkout", now, now);
    db.prepare(`INSERT OR REPLACE INTO memos (host, target, role, name, hits, created_at, last_hit) VALUES (?, ?, ?, ?, 5, ?, ?)`).run("bank.other.test", "transfer", "button", "Transfer", now, now);
    db.prepare(`INSERT OR REPLACE INTO filters (name, match, filter_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
      "other-site-filter",
      "bank.other.test/*",
      JSON.stringify({ name: "other-site-filter", match: "bank.other.test/*", drop: [".ad"], version: 1 }),
      now,
      now,
    );
    db.close();

    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      b.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://app.a.example/shop", 15) }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R4A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      // Before establishing a session site, site-locked memos & filter ops must refuse cross-site access
      for (const pre of [
        await call("memos", {}),
        await call("list_filters", {}),
        await call("save_filter", { name: "pre-filter", match: "bank.other.test/*", drop: [".ad"] }),
        await call("delete_filter", { name: "other-site-filter" }),
      ]) {
        expect(pre.ok).toBe(false);
        expect(pre.text).toContain("Site lock is active; visit or snapshot a page first");
      }

      await call("pair", { key: KEY_R4A });
      // Lock session to a.example
      expect((await call("snapshot", {})).ok).toBe(true);

      // browser_memos only shows a.example memos, never bank.other.test
      const memos = await call("memos", {});
      expect(memos.ok).toBe(true);
      expect(memos.text).toContain("app.a.example");
      expect(memos.text).not.toContain("bank.other.test");

      // Clearing another host's memos is refused
      const badClear = await call("memos", { clear: "bank.other.test" });
      expect(badClear.ok).toBe(false);
      expect(badClear.text).toContain("locked to a.example");

      // browser_list_filters hides filters from bank.other.test
      const sameSiteSave = await call("save_filter", { name: "a-filter", match: "app.a.example/*", drop: [".banner"] });
      expect(sameSiteSave.ok).toBe(true);
      const listRes = await call("list_filters", {});
      expect(listRes.ok).toBe(true);
      expect(listRes.text).toContain("a-filter");
      expect(listRes.text).not.toContain("other-site-filter");

      // Wildcard and cross-site filters are refused
      expect((await call("save_filter", { name: "wild1", match: "*", drop: [".x"] })).ok).toBe(false);
      expect((await call("save_filter", { name: "wild2", match: "*://*/*", drop: [".x"] })).ok).toBe(false);
      expect((await call("save_filter", { name: "cross", match: "bank.other.test/*", drop: [".x"] })).ok).toBe(false);

      // Deleting another site's filter is refused
      const badDel = await call("delete_filter", { name: "other-site-filter" });
      expect(badDel.ok).toBe(false);
      expect(badDel.text).toContain("locked to a.example");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("single-URL browser_fetch forwards skipBinary:true, caps maxBytes <= 100_000, handles binarySkipped, and html caps maxBytes", async () => {
    const seen: { op: string; params: any }[] = [];
    let fetchMode: "text" | "binary" = "text";
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push({ op: req.op, params: req.params });
      if (req.op === "fetch") {
        if (fetchMode === "binary") {
          b.send(JSON.stringify({ id: req.id, ok: true, result: { status: 200, contentType: "application/pdf", finalUrl: req.params.url, size: 524288, binarySkipped: true } }));
        } else {
          b.send(JSON.stringify({ id: req.id, ok: true, result: { status: 200, contentType: "text/plain", finalUrl: req.params.url, size: 5, bodyBase64: btoa("hello") } }));
        }
        return;
      }
      if (req.op === "html") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/", tabId: 5, offset: 0, returned: 4, total: 4, truncated: false, html: "<p/>" } }));
        return;
      }
      if (req.op === "pick") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/", selector: ".item", matchCount: 3, tag: "li", text: "One" } }));
        return;
      }
      if (req.op === "openTab") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { tabId: 77, url: "https://a.example/redirected", ready: false } }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://a.example/", 5) }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R4A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R4A });
      await call("snapshot", {});

      seen.length = 0;
      const tRes = await call("fetch", { url: "https://a.example/data", maxBytes: 999_999 });
      expect(tRes.ok).toBe(true);
      expect(seen[0].params.skipBinary).toBe(true);
      expect(seen[0].params.maxBytes).toBe(100_000);

      fetchMode = "binary";
      const bRes = await call("fetch", { url: "https://a.example/doc.pdf" });
      expect(bRes.ok).toBe(false);
      expect(bRes.text).toContain("Binary response");
      expect(bRes.text).toContain("pass saveTo to save to disk");

      // browser_html caps maxBytes at 100_000
      seen.length = 0;
      await call("html", { maxBytes: 500_000 });
      expect(seen[0].params.maxBytes).toBe(100_000);

      // browser_pick forwards hint
      seen.length = 0;
      await call("pick", { hint: "Click a product card" });
      expect(seen[0].params.hint).toBe("Click a product card");

      // browser_tab open records redirected URL and ready:false note
      const tabRes = await call("tab", { action: "open", url: "https://a.example/start" });
      expect(tabRes.ok).toBe(true);
      expect(tabRes.text).toContain("https://a.example/redirected");
      expect(tabRes.text).toContain("⚠ page still loading.");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("callExtension timeout sends { type: 'cancel', id } to extension", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "browsteer-timeout-"));
    const port = 8860 + Math.floor(Math.random() * 40);
    const child = Bun.spawn(["bun", "run", "bridge/hub.ts"], {
      cwd: ROOT,
      env: { ...process.env, BRIDGE_PORT: String(port), BROWSTEER_DB_DIR: tmpDir, BROWSTEER_CALL_TIMEOUT_MS: "250" },
      stdout: "ignore",
      stderr: "ignore",
    });
    let b: WebSocket | null = null;
    let c: WebSocket | null = null;
    try {
      for (let i = 0; i < 40; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}`)).ok) break; } catch { await Bun.sleep(50); }
      }
      const cancels: string[] = [];
      let hungId: string | null = null;
      b = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: EXT_ORIGIN } } as any);
      await waitOpen(b);
      b.onmessage = (ev) => {
        const req = JSON.parse(String(ev.data));
        if (req.type === "cancel") { cancels.push(req.id); return; }
        if (req.type) return;
        hungId = req.id;
        // Intentionally hang so hub timeout fires
      };
      b.send(JSON.stringify({ type: "register", key: "bst-timo-0001-aaaa", browser: "firefox", yolo: false }));
      await Bun.sleep(60);

      const tok = readFileSync(join(tmpDir, "token"), "utf8").trim();
      c = new WebSocket(`ws://127.0.0.1:${port}`);
      await waitOpen(c);
      const waits = new Map<string, (m: any) => void>();
      c.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); if (m.id) { waits.get(m.id)?.(m); waits.delete(m.id); } };
      c.send(JSON.stringify({ type: "hello", role: "control", token: tok }));
      await Bun.sleep(60);
      const askT = (id: string, op: string, params: Record<string, unknown> = {}) =>
        new Promise<{ ok: boolean; text: string }>((res) => { waits.set(id, res); c!.send(JSON.stringify({ id, op, params })); });

      expect((await askT("p1", "pair", { key: "bst-timo-0001-aaaa" })).ok).toBe(true);
      const r = await askT("r1", "read", { ref: 1 });
      expect(r.ok).toBe(false);
      expect(r.text).toContain("timed out");
      await Bun.sleep(50);
      expect(hungId).not.toBe(null);
      expect(cancels).toContain(hungId!);
    } finally {
      try { c?.close(); b?.close(); } catch {}
      try { child.kill(); } catch {}
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  test("writeFileSafely rejects symlink targets and writes regular files safely", () => {
    const root = mkdtempSync(join(tmpdir(), "browsteer-wfs-"));
    try {
      const dl = join(root, "dl");
      const outside = join(root, "outside");
      mkdirSync(dl, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const secret = join(outside, "secret.txt");
      writeFileSync(secret, "KEEP_ME");

      const okPath = writeFileSafely("hello.txt", Buffer.from("world"), dl);
      expect(okPath).toBe(join(dl, "hello.txt"));
      expect(readFileSync(okPath, "utf8")).toBe("world");

      let linked = true;
      try { symlinkSync(secret, join(dl, "sym.txt")); } catch { linked = false; }
      if (linked) {
        expect(() => writeFileSafely("sym.txt", Buffer.from("OVERWRITTEN"), dl)).toThrow();
        expect(readFileSync(secret, "utf8")).toBe("KEEP_ME");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("browsteer.db strips ?code= query strings from tab_url and redacts read/select values", async () => {
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      if (req.op === "select") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/cb?code=OAUTH_SECRET_XYZ#frag", tabId: 12, selected: "SecretOption" } }));
        return;
      }
      if (req.op === "read") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/cb?code=OAUTH_SECRET_XYZ", tabId: 12, text: "PRIVATE_SSN_12345" } }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: snapResult("https://a.example/cb?code=OAUTH_SECRET_XYZ#frag", 12) }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R4A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R4A });
      await call("snapshot", {});
      await call("select", { ref: 1, value: "SecretOption" });
      await call("do", { steps: [{ read: 2 }], finalSnapshot: "none" });

      const db = new Database(join(DB_DIR, "browsteer.db"), { readonly: true });
      const rows = db.query<{ tab_url: string | null; tool: string; value: string | null; detail: string | null }, []>(
        `SELECT tab_url, tool, value, detail FROM actions ORDER BY id DESC LIMIT 10`
      ).all();
      db.close();
      const dump = JSON.stringify(rows);
      expect(dump).not.toContain("OAUTH_SECRET_XYZ");
      expect(dump).not.toContain("?code=");
      expect(dump).not.toContain("SecretOption");
      expect(dump).not.toContain("PRIVATE_SSN_12345");
      expect(rows.some((r) => r.tab_url === "https://a.example/cb")).toBe(true);
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("browser_do defaults finalSnapshot to 'diff' on same URL and embeds snapshotOpts on trailing batch (1 RT)", async () => {
    const seen: { op: string; params: any }[] = [];
    const baseTree = 'main\n  [1] textbox "Name"\n  [2] button "Save"\n  [3] link "Home"\n  [4] link "Docs"\n  [5] link "Blog"\n  [6] link "About"';
    const nextTree = `${baseTree}\n  "Saved!"`;
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push({ op: req.op, params: req.params });
      if (req.op === "snapshot") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://a.example/form", 21), tree: baseTree, epoch: "ep-10" } }));
        return;
      }
      if (req.op === "batch") {
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: {
            url: "https://a.example/form", tabId: 21,
            results: req.params.steps.map((s: any) => ({ ok: true, op: s.op, summary: `${s.op} [${s.ref}]` })),
            snapshot: { url: "https://a.example/form", tabId: 21, count: 6, tree: nextTree, epoch: "ep-11" },
          },
        }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/form", tabId: 21 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R4A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R4A });
      // Prime lastSnap on https://a.example/form
      expect((await call("snapshot", { interactiveOnly: true })).ok).toBe(true);
      seen.length = 0;

      // Omit finalSnapshot: should default to "diff", embed snapshotOpts on trailing batch, and do 1 RT!
      const r = await call("do", {
        steps: [{ fillForm: { "1": "Alice" } }],
      });
      expect(r.ok).toBe(true);
      expect(seen.map((o) => o.op)).toEqual(["batch"]);
      expect(seen[0].params.snapshotOpts).toBeDefined();
      expect(seen[0].params.snapshotOpts.interactiveOnly).toBe(true);
      expect(r.text).toContain("Δ");
      expect(r.text).toContain('+ "Saved!"');

      // Epoch was updated from embedded batch snapshot ("ep-11")
      seen.length = 0;
      await call("read", { ref: 1 });
      expect(seen[0].params.expectEpoch).toBe("ep-11");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("register validates key format before TOFU origin binding, hintedRaw prints once, and find(act:'click') skips href", async () => {
    // 1) TOFU: malformed register key must NOT bind extensions in config.json
    const tmpDir = mkdtempSync(join(tmpdir(), "browsteer-tofu-"));
    const port = 8905 + Math.floor(Math.random() * 40);
    const child = Bun.spawn(["bun", "run", "bridge/hub.ts"], {
      cwd: ROOT,
      env: { ...process.env, BRIDGE_PORT: String(port), BROWSTEER_DB_DIR: tmpDir },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      for (let i = 0; i < 40; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}`)).ok) break; } catch { await Bun.sleep(50); }
      }
      const badSock = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } } as any);
      const reply = await knock(badSock, { type: "register", key: "bad-key" });
      expect(reply.type).toBe("denied");
      let cfg: any = {};
      try { cfg = JSON.parse(readFileSync(join(tmpDir, "config.json"), "utf8")); } catch {}
      expect(cfg.extensions ?? []).toEqual([]);
    } finally {
      try { child.kill(); } catch {}
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }

    // 2) hintedRaw prints "pass raw:true" at most once per session, and find(act:'click') skips href
    const seen: string[] = [];
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push(req.op);
      if (req.op === "snapshot") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://a.example/", 31), collapsed: 5, tree: 'region\n  [1] link "Invoices"' } }));
        return;
      }
      if (req.op === "click") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/invoices", tabId: 31, settled: { settledMs: 10, urlChanged: true, unloading: false, reacted: true } } }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/", tabId: 31 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R4A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R4A });
      const s1 = await call("snapshot", {});
      const s2 = await call("snapshot", {});
      expect(s1.text).toContain("pass raw:true");
      expect(s2.text).not.toContain("pass raw:true");

      seen.length = 0;
      const fRes = await call("find", { target: "Invoices", act: "click" });
      expect(fRes.ok).toBe(true);
      expect(seen).not.toContain("href");
      expect(seen).toContain("click");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });
});

describe("Round 5 final polish", () => {
  const KEY_R5A = "bst-r501-aaaa-1111";

  async function openCtl() {
    const c = new WebSocket(wsUrl());
    const waits = new Map<string, (m: any) => void>();
    let n = 0;
    await waitOpen(c);
    c.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && m.type !== "progress") { waits.get(m.id)?.(m); waits.delete(m.id); }
    };
    c.send(JSON.stringify({ type: "hello", role: "control", token: token() }));
    await Bun.sleep(50);
    const call = (op: string, params: Record<string, unknown> = {}, customId?: string) =>
      new Promise<{ id: string; ok: boolean; text: string }>((res) => {
        const id = customId ?? `r5-${++n}`;
        waits.set(id, res);
        c.send(JSON.stringify({ id, op, params }));
      });
    return { c, call };
  }

  test("inlineSnapshot short-circuits on r.snapshotError without a 2nd snapshot RPC", async () => {
    const seen: { op: string; params: any }[] = [];
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push({ op: req.op, params: req.params });
      if (req.op === "click") {
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: {
            url: "https://a.example/next", tabId: 40,
            settled: { settledMs: 12, urlChanged: true, unloading: false, reacted: true },
            snapshotError: "Tab landed on blocked site",
          },
        }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://a.example/", 40), epoch: "ep-500" } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R5A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R5A });
      await call("snapshot", {});
      seen.length = 0;
      const r = await call("click", { ref: 1, snapshot: "interactive" });
      expect(r.ok).toBe(true);
      expect(seen.map((o) => o.op)).toEqual(["click"]);
      expect(r.text).toContain("(Snapshot unavailable: Tab landed on blocked site)");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("find(act:'click') passes confirm:false and turns guard.ts refusal cleanly into refusal; find(act:'fill') redacts sensitive", async () => {
    const seen: { op: string; params: any }[] = [];
    let guardRefuse = false;
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push({ op: req.op, params: req.params });
      if (req.op === "snapshot") {
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: {
            ...snapResult("https://a.example/checkout", 41),
            epoch: "ep-501",
            tree: 'main\n  [1] button "Continue"\n  [2] textbox "Security code"\n  [3] textbox "Password"',
          },
        }));
        return;
      }
      if (req.op === "click") {
        if (guardRefuse && !req.params.confirm) {
          b.send(JSON.stringify({
            id: req.id, ok: false,
            error: '“Continue” submits a payment form, so it was not activated. Ask the user; if they agree, repeat with browser_click({ ref, confirm: true }).',
          }));
          return;
        }
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: { url: "https://a.example/checkout", tabId: 41, settled: { settledMs: 10, urlChanged: false, unloading: false, reacted: true } },
        }));
        return;
      }
      if (req.op === "fill") {
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: { url: "https://a.example/checkout", tabId: 41, sensitive: req.params.ref === 2, value: req.params.ref === 2 ? "[redacted]" : "ok" },
        }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/checkout", tabId: 41 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R5A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R5A });

      // 1) find(act:"click") sends confirm: false by default
      seen.length = 0;
      const okClick = await call("find", { target: "Continue", act: "click" });
      expect(okClick.ok).toBe(true);
      const clickOp = seen.find((o) => o.op === "click");
      expect(clickOp?.params.confirm).toBe(false);

      // 2) When guard.ts refuses (e.g. payment form submit), find turns it cleanly into a refusal
      guardRefuse = true;
      const refused = await call("find", { target: "Continue", act: "click" });
      expect(refused.ok).toBe(true);
      expect(refused.text).toContain("Refusing to click");
      expect(refused.text).toContain("submits a payment form");

      // 3) find(act:"fill") redacts when extension marks sensitive: true OR target/field name is sensitive
      const fillSens = await call("find", { target: "Security code", act: "fill", value: "987654" });
      expect(fillSens.ok).toBe(true);
      expect(fillSens.text).toContain("[redacted]");
      expect(fillSens.text).not.toContain("987654");

      const fillKw = await call("find", { target: "Password", act: "fill", value: "MySecretPass!" });
      expect(fillKw.ok).toBe(true);
      expect(fillKw.text).toContain("[redacted]");
      expect(fillKw.text).not.toContain("MySecretPass!");

      // 4) browser_fill redacts when r.sensitive === true
      const directFill = await call("fill", { ref: 2, value: "CVV_4321" });
      expect(directFill.ok).toBe(true);
      expect(directFill.text).toContain("[redacted]");
      expect(directFill.text).not.toContain("CVV_4321");
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });

  test("links, form, scan, wait_for, and html forward expectEpoch; trailing non-batch do step embeds snapshotOpts (1 RT) and wait cancels fast", async () => {
    const seen: { op: string; params: any }[] = [];
    const baseTree = 'main\n  [1] button "Go"\n  [2] link "Docs"\n  [3] link "Pricing"\n  [4] link "Blog"\n  [5] link "About"';
    const nextTree = `${baseTree}\n  "Updated"`;
    const b = asExtension();
    await waitOpen(b);
    b.onmessage = (ev) => {
      const req = JSON.parse(String(ev.data));
      if (req.type) return;
      seen.push({ op: req.op, params: req.params });
      if (req.op === "snapshot") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { ...snapResult("https://a.example/p", 42), tree: baseTree, epoch: "ep-502" } }));
        return;
      }
      if (req.op === "links") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p", tabId: 42, total: 0, scoped: true, prefix: "", suffix: "", links: [] } }));
        return;
      }
      if (req.op === "form") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p", tabId: 42, count: 0, problems: 0, text: "", epoch: "ep-502" } }));
        return;
      }
      if (req.op === "scan") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p", tabId: 42, count: 0, area: "viewport", tree: "", epoch: "ep-502" } }));
        return;
      }
      if (req.op === "waitFor") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p", tabId: 42, waitedMs: 5 } }));
        return;
      }
      if (req.op === "html") {
        b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p", tabId: 42, offset: 0, returned: 4, total: 4, truncated: false, html: "<p/>" } }));
        return;
      }
      if (req.op === "click") {
        b.send(JSON.stringify({
          id: req.id, ok: true,
          result: {
            url: "https://a.example/p", tabId: 42,
            settled: { settledMs: 8, urlChanged: false, unloading: false, reacted: true },
            snapshot: { url: "https://a.example/p", tabId: 42, count: 5, tree: nextTree, epoch: "ep-503" },
          },
        }));
        return;
      }
      b.send(JSON.stringify({ id: req.id, ok: true, result: { url: "https://a.example/p", tabId: 42 } }));
    };
    b.send(JSON.stringify({ type: "register", key: KEY_R5A, browser: "firefox", yolo: false }));
    await Bun.sleep(50);
    const { c, call } = await openCtl();
    try {
      await call("pair", { key: KEY_R5A });
      expect((await call("snapshot", { interactiveOnly: true })).ok).toBe(true);

      seen.length = 0;
      await call("links", { ref: 1 });
      await call("form", { ref: 1 });
      await call("scan", { ref: 1 });
      await call("wait_for", { enabled: 1 });
      await call("html", { ref: 1 });
      expect(seen.map((o) => o.op)).toEqual(["links", "form", "scan", "waitFor", "html"]);
      for (const entry of seen) {
        expect(entry.params.expectEpoch).toBe("ep-502");
      }

      // Trailing non-batch step (click) embeds snapshotOpts and completes in 1 RT!
      seen.length = 0;
      const doRes = await call("do", { steps: [{ click: 1 }] });
      expect(doRes.ok).toBe(true);
      expect(seen.map((o) => o.op)).toEqual(["click"]);
      expect(seen[0].params.snapshotOpts).toBeDefined();
      expect(doRes.text).toContain('+ "Updated"');

      // browser_do { wait: 4000 } cancels within ~100ms
      const t0 = performance.now();
      const waitP = call("do", { steps: [{ wait: 4000 }], finalSnapshot: "none" }, "r5-cancel-wait");
      await Bun.sleep(60);
      c.send(JSON.stringify({ type: "cancel", id: "r5-cancel-wait" }));
      const waitRes = await waitP;
      const elapsed = performance.now() - t0;
      expect(waitRes.ok).toBe(false);
      expect(waitRes.text).toMatch(/cancel/i);
      expect(elapsed).toBeLessThan(800);
    } finally { c.close(); b.close(); await Bun.sleep(40); }
  });
});
