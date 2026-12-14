// The extension's access rules:  bun test test/policy.test.ts
import { describe, expect, test } from "bun:test";
import { ARM_MINUTES, DEFAULT_SETTINGS, FOREVER, IDEMPOTENT_CONTENT_OPS, KEY_RE, alwaysOnPatch, armUntil, covers, disconnectDisposition, genKey, hostOf, isArmed, isWrite, refusal, siteAllowed, type Settings } from "../extension/src/policy";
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
