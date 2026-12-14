// The extension's access rules:  bun test test/policy.test.ts
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { ARM_MINUTES, DEFAULT_SETTINGS, FOREVER, IDEMPOTENT_CONTENT_OPS, KEY_RE, alwaysOnPatch, armUntil, covers, disconnectDisposition, genKey, hostOf, isArmed, isMetadataHost, isPrivateHost, isWrite, refusal, siteAllowed, type Settings } from "../extension/src/policy";
import { guardClick, guardPress } from "../extension/src/guard";
import { needsGuard } from "../extension/src/risk";

const NOW = 1_800_000_000_000;
const armed = (over: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, armedUntil: NOW + 60_000, ...over });

describe("pairing key", () => {
  test("has the documented shape and does not repeat", () => {
    const keys = new Set(Array.from({ length: 200 }, () => genKey()));
    expect(keys.size).toBe(200);
    for (const k of keys) expect(k).toMatch(KEY_RE);
  });
  test("skips bytes that would bias the alphabet", () => {
    const bytes = [255, 250, 248, ...Array.from({ length: 21 }, (_, i) => i)];
    expect(genKey(() => new Uint8Array(bytes))).toBe("bst-abcd-efgh-jkmn");
  });
});

describe("access window", () => {
  const HOUR = ARM_MINUTES * 60_000;
  test("off by default: allowing opens for an hour", () => {
    expect(DEFAULT_SETTINGS.alwaysOn).toBe(false);
    expect(armUntil(DEFAULT_SETTINGS, NOW)).toBe(NOW + HOUR);
  });
  test("always on: allowing opens until Stop", () => {
    const s = { ...DEFAULT_SETTINGS, alwaysOn: true };
    expect(armUntil(s, NOW)).toBe(FOREVER);
    expect(isArmed({ ...s, armedUntil: FOREVER }, NOW + 10 * 365 * 86_400_000)).toBe(true);
    expect(new Date(FOREVER).getTime()).toBe(FOREVER); // still a valid date
  });
  test("turning it on while locked does not open access", () => {
    expect(alwaysOnPatch(DEFAULT_SETTINGS, true, NOW)).toEqual({ alwaysOn: true });
  });
  test("turning it on while open extends; turning it off caps at an hour", () => {
    expect(alwaysOnPatch(armed(), true, NOW)).toEqual({ alwaysOn: true, armedUntil: FOREVER });
    expect(alwaysOnPatch(armed({ alwaysOn: true, armedUntil: FOREVER }), false, NOW)).toEqual({ alwaysOn: false, armedUntil: NOW + HOUR });
    expect(alwaysOnPatch(armed(), false, NOW)).toEqual({ alwaysOn: false, armedUntil: NOW + 60_000 });
  });
});

describe("sites", () => {
  test("an entry covers its subdomains but not look-alikes", () => {
    expect(covers("example.com", "example.com")).toBe(true);
    expect(covers("example.com", "app.example.com")).toBe(true);
    expect(covers("example.com", "notexample.com")).toBe(false);
    expect(covers("example.com", "example.com.evil.test")).toBe(false);
  });
  test("nothing is allowed until the person allows it", () => {
    expect(siteAllowed(armed(), "example.com")).toBe(false);
    expect(siteAllowed(armed({ allow: ["example.com"] }), "docs.example.com")).toBe(true);
  });
  test("a block wins over an allow, and over 'every site' mode", () => {
    expect(siteAllowed(armed({ allow: ["example.com"], block: ["mail.example.com"] }), "mail.example.com")).toBe(false);
    expect(siteAllowed(armed({ siteMode: "block", block: ["bank.test"] }), "bank.test")).toBe(false);
    expect(siteAllowed(armed({ siteMode: "block", block: ["bank.test"] }), "wiki.test")).toBe(true);
  });
  test("trailing-dot FQDNs cannot bypass block or allow rules", () => {
    expect(hostOf("https://bank.example./")).toBe("bank.example");
    expect(hostOf("https://www.bank.example.../login")).toBe("www.bank.example");
    expect(hostOf("https://./")).toBe(null);
    expect(covers("bank.example", "bank.example.")).toBe(true);
    expect(covers("bank.example.", "www.bank.example.")).toBe(true);
    expect(siteAllowed(armed({ siteMode: "block", block: ["bank.example"] }), "bank.example.")).toBe(false);
    expect(siteAllowed(armed({ siteMode: "block", block: ["bank.example"] }), "www.bank.example.")).toBe(false);
  });
});

describe("the gate", () => {
  const ok = armed({ allow: ["example.com"] });
  test("locked: nothing passes", () => {
    expect(refusal({ ...ok, armedUntil: 0 }, "snapshot", {}, "example.com", NOW)).toContain("locked");
    expect(refusal({ ...ok, armedUntil: NOW - 1 }, "snapshot", {}, "example.com", NOW)).toContain("locked");
  });
  test("armed on an allowed site: passes", () => {
    expect(refusal(ok, "click", { ref: 1 }, "example.com", NOW)).toBe(null);
  });
  test("a site that was never allowed is refused by name", () => {
    expect(refusal(ok, "snapshot", {}, "mail.test", NOW)).toContain("mail.test is not on the user's allowed list");
  });
  test("browser pages are refused", () => {
    expect(refusal(ok, "snapshot", {}, null, NOW)).toContain("not a web page");
  });
  test("read-only lets reads through and stops everything else", () => {
    const ro = { ...ok, readOnly: true };
    for (const op of ["snapshot", "read", "links", "form", "html", "scan", "waitFor"]) expect(refusal(ro, op, {}, "example.com", NOW)).toBe(null);
    for (const op of ["click", "fill", "select", "press", "type", "navigate", "dialogs", "batch"]) expect(refusal(ro, op, {}, "example.com", NOW)).toContain("read-only");
    expect(refusal(ro, "fetch", { method: "GET" }, "example.com", NOW)).toBe(null);
    expect(refusal(ro, "fetch", { method: "POST" }, "example.com", NOW)).toContain("read-only");
    expect(refusal(ro, "fetchBatch", { items: [{ url: "https://example.com/a" }, { url: "https://example.com/b", method: "GET" }, { url: "https://example.com/c", method: "HEAD" }] }, null, NOW)).toBe(null);
    for (const method of ["POST", "PUT", "PATCH"]) {
      expect(refusal(ro, "fetchBatch", { items: [{ url: "https://example.com/a", method: "GET" }, { url: "https://example.com/b", method }] }, null, NOW)).toContain("read-only");
    }
    expect(refusal(ro, "batch", { steps: [{ op: "read", selector: "h1" }, { op: "read", selector: "p" }] }, "example.com", NOW)).toBe(null);
    expect(refusal(ro, "batch", { steps: [{ op: "read", selector: "h1" }, { op: "fill", ref: 1, value: "x" }] }, "example.com", NOW)).toContain("read-only");
    expect(refusal(ro, "batch", { steps: [{ op: "click", ref: 1 }] }, "example.com", NOW)).toContain("read-only");
  });
  test("fetchBatch defers per-item host checks when host is null, but still gates lock and explicit hosts", () => {
    const items = [{ url: "https://example.com/a" }];
    expect(refusal(ok, "fetchBatch", { items }, null, NOW)).toBe(null);
    expect(refusal(ok, "fetchBatch", { items }, "mail.test", NOW)).toContain("mail.test is not on the user's allowed list");
    expect(refusal({ ...ok, block: ["blocked.test"] }, "fetchBatch", { items }, "blocked.test", NOW)).toContain("blocked list");
    expect(refusal({ ...ok, armedUntil: 0 }, "fetchBatch", { items }, null, NOW)).toContain("locked");
    expect(refusal({ ...ok, armedUntil: NOW - 1 }, "fetchBatch", { items }, null, NOW)).toContain("locked");
  });
  test("an op this file has never heard of counts as a write", () => {
    expect(isWrite("something_new", {})).toBe(true);
  });
});

describe("commitment-sounding controls", () => {
  test("strong words are guarded on any control", () => {
    expect(needsGuard({ role: "button", name: "Delete account" })).toBe(true);
    expect(needsGuard({ role: "link", name: "Sign out" })).toBe(true);
    for (const name of ["Authorize app", "Revoke token", "Deactivate account", "Terminate instance"]) {
      expect(needsGuard({ role: "button", name })).toBe(true);
      expect(needsGuard({ role: "link", name })).toBe(true);
    }
  });
  test("weak words only on buttons; plain navigation is free", () => {
    expect(needsGuard({ role: "button", name: "Share" })).toBe(true);
    expect(needsGuard({ role: "link", name: "Orders" })).toBe(false);
    expect(needsGuard({ role: "button", name: "Next page" })).toBe(false);
  });
});

describe("YOLO mode", () => {
  const yolo = { ...DEFAULT_SETTINGS, yolo: true };
  test("off by default, and tab ops are refused without it", () => {
    expect(DEFAULT_SETTINGS.yolo).toBe(false);
    const open = { ...DEFAULT_SETTINGS, armedUntil: Date.now() + 60_000, allow: ["a.com"] };
    expect(refusal(open, "openTab", {}, "a.com")).toMatch(/YOLO/);
    expect(refusal(open, "closeTab", {}, "a.com")).toMatch(/YOLO/);
  });
  test("no lock, no clock, any site, tabs allowed", () => {
    expect(isArmed(yolo)).toBe(true);
    expect(siteAllowed(yolo, "mail.google.com")).toBe(true);
    expect(refusal(yolo, "click", {}, "bank.example")).toBeNull();
    expect(refusal(yolo, "openTab", { url: "https://x.com" }, null)).toBeNull();
    expect(refusal({ ...yolo, readOnly: true }, "fill", {}, "a.com")).toBeNull();
  });
  test("the blocked list still wins", () => {
    const s = { ...yolo, block: ["bank.example"] };
    expect(siteAllowed(s, "www.bank.example")).toBe(false);
    expect(refusal(s, "snapshot", {}, "www.bank.example")).toMatch(/blocked list/);
    expect(refusal(s, "snapshot", {}, hostOf("https://bank.example./"))).toMatch(/blocked list/);
    expect(refusal(s, "snapshot", {}, "bank.example.")).toMatch(/blocked list/);
    expect(refusal(s, "openTab", { url: "https://bank.example./" }, null)).toMatch(/blocked list/);
  });
  test("non-http(s) URL schemes are refused even in YOLO mode", () => {
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,<h1>hi</h1>", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html", "chrome://settings", "about:blank"]) {
      expect(refusal(yolo, "navigate", { url }, hostOf(url))).toMatch(/not a web page/i);
      expect(refusal(yolo, "fetch", { url }, hostOf(url))).toMatch(/not a web page/i);
      expect(refusal(yolo, "closeTab", { tabId: 1 }, hostOf(url))).toMatch(/not a web page/i);
      expect(refusal(yolo, "focusTab", { tabId: 1 }, hostOf(url))).toMatch(/not a web page/i);
      if (url !== "about:blank") {
        expect(refusal(yolo, "openTab", { url }, hostOf(url))).toMatch(/not a web page/i);
        expect(refusal(yolo, "openTab", { url }, null)).toMatch(/not a web page/i);
      }
    }
    expect(refusal(yolo, "closeTab", { tabId: 1 }, "example.com")).toBeNull();
    expect(refusal(yolo, "focusTab", { tabId: 1 }, "example.com")).toBeNull();
    expect(refusal(yolo, "tabs", {}, null)).toBeNull();
    expect(refusal(yolo, "requests", {}, null)).toBeNull();
    expect(refusal(yolo, "fetchBatch", { items: [] }, null)).toBeNull();
    expect(refusal(yolo, "openTab", { url: "about:blank" }, null)).toBeNull();
    expect(refusal(yolo, "openTab", {}, null)).toBeNull();
  });
  test("cloud metadata hosts are refused even in YOLO mode unless explicitly allowlisted", () => {
    for (const host of ["169.254.169.254", "169.254.170.2", "100.100.100.200", "metadata.google.internal", "metadata.goog", "fd00:ec2::254", "[fd00:ec2::254]"]) {
      expect(isMetadataHost(host)).toBe(true);
      expect(siteAllowed(yolo, host)).toBe(false);
      expect(refusal(yolo, "fetch", {}, host)).toMatch(/metadata/i);
      expect(refusal(yolo, "navigate", {}, host)).toMatch(/metadata/i);
      expect(refusal(yolo, "requests", {}, host)).toMatch(/metadata/i);
      expect(refusal(armed({ siteMode: "block" }), "fetch", {}, host, NOW)).toMatch(/metadata/i);
    }
    expect(refusal(yolo, "openTab", { url: "http://169.254.169.254/latest/meta-data/" }, null)).toMatch(/metadata/i);
    expect(refusal(yolo, "openTab", { url: "http://metadata.google.internal/computeMetadata/v1/" }, null)).toMatch(/metadata/i);
    expect(refusal(yolo, "openTab", { url: "http://metadata.goog/computeMetadata/v1/" }, null)).toMatch(/metadata/i);
    expect(refusal(yolo, "openTab", { url: "http://100.100.100.200/latest/meta-data/" }, null)).toMatch(/metadata/i);
    expect(refusal(yolo, "fetch", {}, hostOf("http://[::ffff:169.254.169.254]/"))).toMatch(/metadata/i);
    expect(refusal(yolo, "fetch", {}, hostOf("http://[::ffff:100.100.100.200]/"))).toMatch(/metadata/i);
    // Explicitly allowlisting a metadata host permits it.
    const explicitYolo = { ...yolo, allow: ["169.254.169.254", "metadata.google.internal", "metadata.goog", "100.100.100.200"] };
    expect(siteAllowed(explicitYolo, "169.254.169.254")).toBe(true);
    expect(refusal(explicitYolo, "fetch", {}, "169.254.169.254")).toBeNull();
    expect(refusal(explicitYolo, "fetch", {}, "metadata.google.internal")).toBeNull();
    expect(refusal(explicitYolo, "fetch", {}, "metadata.goog")).toBeNull();
    expect(refusal(explicitYolo, "fetch", {}, "100.100.100.200")).toBeNull();
    // Private/loopback detection for SSRF redirect checks.
    for (const h of [
      "localhost", "sub.localhost", "127.0.0.1", "127.1.2.3", "[::1]",
      "10.0.0.1", "100.64.1.2", "100.127.255.254", "[::ffff:100.64.1.2]",
      "172.16.0.1", "172.31.255.254", "192.168.1.1", "169.254.169.254",
      "0.0.0.0", "[::ffff:7f00:1]",
      "nas.local", "svc.internal", "router.lan", "box.home.arpa", "intranet",
    ]) {
      expect(isPrivateHost(h)).toBe(true);
    }
    for (const h of ["example.com", "8.8.8.8", "100.63.255.254", "100.128.0.1", "172.32.0.1", "192.169.0.1", "[2606:4700:4700::1111]"]) {
      expect(isPrivateHost(h)).toBe(false);
    }
  });
});

describe("guardPress external and payment form submit checks", () => {
  const page = (html: string): Document => {
    const win = new Window({ url: "https://shop.example/" });
    win.document.write(`<body>${html}</body>`);
    return win.document as unknown as Document;
  };
  test("Enter in a field catches external [form=id] submit buttons", () => {
    const doc = page(`
      <form id="danger-form"><input id="confirm-text" type="text"></form>
      <button form="danger-form" type="submit">Delete account</button>
    `);
    const input = doc.querySelector("#confirm-text")!;
    expect(() => guardPress(input, "Enter", false)).toThrow(/Delete account/);
    expect(() => guardPress(input, "Enter", true)).not.toThrow();
  });
  test("submit button in a form with cc-* payment input is guarded even when labeled Continue", () => {
    const doc = page(`
      <form id="checkout">
        <input id="card" autocomplete="cc-number">
        <input id="zip" type="text">
        <button id="go" type="submit">Continue</button>
      </form>
    `);
    expect(() => guardPress(doc.querySelector("#zip")!, "Enter", false)).toThrow(/payment form/i);
    expect(() => guardPress(doc.querySelector("#zip")!, "Enter", true)).not.toThrow();
    expect(() => guardClick(doc.querySelector("#go")!, false)).toThrow(/payment form/i);
    expect(() => guardClick(doc.querySelector("#go")!, true)).not.toThrow();
  });
  test("external [form=id] submit button linked to a payment form is also guarded", () => {
    const doc = page(`
      <form id="pay-form">
        <input id="csc" autocomplete="cc-csc">
      </form>
      <button id="ext-submit" form="pay-form" type="submit">Continue</button>
    `);
    expect(() => guardPress(doc.querySelector("#csc")!, "Enter", false)).toThrow(/payment form/i);
    expect(() => guardClick(doc.querySelector("#ext-submit")!, false)).toThrow(/payment form/i);
  });
});

describe("disconnect replay safety", () => {
  test("only read-only idempotent content ops may be retried on disconnect", () => {
    for (const op of ["snapshot", "links", "form", "scan", "read", "html", "options", "href", "pulse", "waitFor", "armSettle", "disarmSettle"]) {
      expect(IDEMPOTENT_CONTENT_OPS.has(op)).toBe(true);
      expect(disconnectDisposition(op)).toBe("retry");
    }
  });
  test("navigation-triggering actions settle instead of replaying", () => {
    for (const op of ["click", "press", "select"]) {
      expect(IDEMPOTENT_CONTENT_OPS.has(op)).toBe(false);
      expect(disconnectDisposition(op)).toBe("settle_nav");
    }
  });
  test("non-idempotent write ops are never replayed on disconnect", () => {
    for (const op of ["fill", "fillForm", "batch", "upload", "pageFetch", "pick", "type", "dialogs"]) {
      expect(IDEMPOTENT_CONTENT_OPS.has(op)).toBe(false);
      expect(disconnectDisposition(op)).toBe("fail");
    }
  });
});
