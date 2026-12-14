// The rules the person sets in the popup, and the checks the background applies
// to every request from the bridge before it reaches a page. Pure functions over
// plain data so they can be tested without a browser.

// ── Pairing key ──────────────────────────────────────────────────────────────
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no look-alikes
export const KEY_RE = /^bst(-[a-z0-9]{4}){3}$/;

/** bst-xxxx-xxxx-xxxx from the browser's CSPRNG: 31^12 ≈ 7.9 × 10^17 possibilities. */
export function genKey(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  const out: string[] = [];
  // Rejection sampling: 248 is the largest multiple of 31 below 256, so no letter is favoured.
  while (out.length < 12) for (const b of random(24)) if (b < 248 && out.length < 12) out.push(ALPHABET[b % 31]);
  return `bst-${out.slice(0, 4).join("")}-${out.slice(4, 8).join("")}-${out.slice(8).join("")}`;
}

// ── Settings ─────────────────────────────────────────────────────────────────
export interface Settings {
  /** Epoch ms until which Claude may work in this browser. 0 = locked. */
  armedUntil: number;
  /** Allow means "until Stop" instead of an hour. Off by default; the Settings page marks it dangerous. */
  alwaysOn: boolean;
  /** Look, don't touch: reads only. */
  readOnly: boolean;
  /** "allow": only the listed sites. "block": every site except the listed ones (marked dangerous). */
  siteMode: "allow" | "block";
  allow: string[];
  block: string[];
  /**
   * YOLO mode: no pairing key, no lock, no clock, no allowed list, no one-site-per-session,
   * and Claude may open, close and switch tabs. Turned on only from the Settings page,
   * after typing YOLO; the toolbar icon turns red while it is on.
   */
  yolo: boolean;
  /** When YOLO mode was turned on (epoch ms), 0 when off. */
  yoloSince: number;
}
export const DEFAULT_SETTINGS: Settings = { armedUntil: 0, alwaysOn: false, readOnly: false, siteMode: "allow", allow: [], block: [], yolo: false, yoloSince: 0 };
export const ARM_MINUTES = 60;
/** armedUntil for "always on": the largest time a Date can hold. */
export const FOREVER = 8_640_000_000_000_000;

/** When access chosen now should close: in an hour, or never in "always on". */
export function armUntil(s: Settings, now = Date.now()): number {
  return s.alwaysOn ? FOREVER : now + ARM_MINUTES * 60_000;
}
/** Switching "always on" keeps the current open/locked state; turning it off caps what is left at an hour. */
export function alwaysOnPatch(s: Settings, on: boolean, now = Date.now()): Partial<Settings> {
  if (!isArmed(s, now)) return { alwaysOn: on };
  return { alwaysOn: on, armedUntil: on ? FOREVER : Math.min(s.armedUntil, now + ARM_MINUTES * 60_000) };
}

export function isArmed(s: Settings, now = Date.now()): boolean {
  return s.yolo || s.armedUntil > now;
}

// ── Sites ────────────────────────────────────────────────────────────────────
function normHost(host: string | undefined | null): string | null {
  if (!host) return null;
  const h = host.toLowerCase().replace(/\.+$/, "");
  return h || null;
}
function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}
function parseMappedIPv4(bare: string): [number, number, number, number] | null {
  const dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (dotted) {
    const nums = dotted.slice(1).map(Number);
    if (nums.every((n) => n >= 0 && n <= 255)) return nums as [number, number, number, number];
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
  if (hex) {
    const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.every((n) => n >= 0 && n <= 255)) return nums as [number, number, number, number];
  }
  return null;
}
const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
]);
/** Cloud instance metadata hosts — refused even in YOLO mode unless explicitly allowlisted. */
export function isMetadataHost(host: string | undefined | null): boolean {
  const h = normHost(host);
  if (!h) return false;
  const bare = stripBrackets(h);
  if (METADATA_HOSTS.has(bare)) return true;
  const v4 = parseMappedIPv4(bare);
  if (v4) {
    const ip = v4.join(".");
    if (METADATA_HOSTS.has(ip)) return true;
  }
  return false;
}
/** Private, loopback, link-local, or unspecified IP/host (used to block public→local SSRF redirects). */
export function isPrivateHost(host: string | undefined | null): boolean {
  const h = normHost(host);
  if (!h) return false;
  const bare = stripBrackets(h);
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (
    bare.endsWith(".local") ||
    bare.endsWith(".internal") ||
    bare.endsWith(".lan") ||
    bare === "home.arpa" ||
    bare.endsWith(".home.arpa")
  ) return true;
  if (bare === "::1" || bare === "0:0:0:0:0:0:0:1" || bare === "::") return true;
  if (/^(?:fc|fd)[0-9a-f]{0,2}:/i.test(bare) || /^fe[89ab][0-9a-f]:/i.test(bare)) return true;
  const v4 = parseMappedIPv4(bare);
  if (v4) {
    const [a, b] = v4;
    return (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (!bare.includes(".") && !bare.includes(":")) return true;
  return false;
}
export function isExplicitlyAllowlisted(s: Settings, host: string | undefined | null): boolean {
  const h = normHost(host);
  if (!h) return false;
  const bare = stripBrackets(h);
  return s.allow.some((e) => {
    const ne = normHost(e);
    if (!ne) return false;
    return stripBrackets(ne) === bare || covers(e, h);
  });
}
/** Host of a web address, or null for anything that is not http(s). */
export function hostOf(url: string | undefined | null): string | null {
  try {
    const u = new URL(String(url));
    if (!/^https?:$/.test(u.protocol)) return null;
    return normHost(u.hostname);
  } catch { return null; }
}
/** An entry covers its own host and every subdomain of it. */
export function covers(entry: string, host: string): boolean {
  const e = entry.toLowerCase().replace(/^\*?\./, "").replace(/\.+$/, "");
  const h = host.toLowerCase().replace(/\.+$/, "");
  return !!e && !!h && (h === e || h.endsWith(`.${e}`));
}
export function siteAllowed(s: Settings, host: string | null): boolean {
  const h = normHost(host);
  if (!h) return false;
  if (s.block.some((e) => covers(e, h))) return false; // a block always wins, even in YOLO
  if (isMetadataHost(h) && !isExplicitlyAllowlisted(s, h)) return false;
  return s.yolo || s.siteMode === "block" || s.allow.some((e) => covers(e, h));
}

// ── Read-only ────────────────────────────────────────────────────────────────
const READS = new Set(["snapshot", "links", "form", "href", "scan", "read", "html", "options", "pulse", "tabs", "requests", "pageFetch", "fetch", "waitFor", "fetchBatch", "batch"]);
/** Does this op change the page, or anything on the site? */
export function isWrite(op: string, params: any): boolean {
  if (!READS.has(op)) return true;
  if (op === "fetch" || op === "pageFetch") { const m = String(params?.method ?? "GET").toUpperCase(); return m !== "GET" && m !== "HEAD"; }
  if (op === "fetchBatch") return Array.isArray(params?.items) && params.items.some((it: any) => { const m = String(it?.method ?? "GET").toUpperCase(); return m !== "GET" && m !== "HEAD"; });
  if (op === "batch") return !Array.isArray(params?.steps) || params.steps.some((s: any) => s?.op !== "read");
  return false;
}

// ── Tabs ─────────────────────────────────────────────────────────────────────
/** Opening, closing and switching tabs: only in YOLO mode. */
export const TAB_OPS = new Set(["openTab", "closeTab", "focusTab"]);

// ── Disconnect retry classification ──────────────────────────────────────────
/** Content-script ops that are safe to retry once if the tab reloads mid-call. */
export const IDEMPOTENT_CONTENT_OPS = new Set([
  "snapshot", "links", "form", "scan", "read", "html", "options", "href",
  "pulse", "waitFor", "armSettle", "disarmSettle",
]);
/** Content-script ops that may trigger navigation; settle instead of replaying on disconnect. */
export const NAV_TRIGGER_CONTENT_OPS = new Set(["click", "press", "select"]);

export function disconnectDisposition(op: string): "retry" | "settle_nav" | "fail" {
  if (IDEMPOTENT_CONTENT_OPS.has(op)) return "retry";
  if (NAV_TRIGGER_CONTENT_OPS.has(op)) return "settle_nav";
  return "fail";
}

// ── YOLO ─────────────────────────────────────────────────────────────────────
const WEB_HOST_OPS = new Set([
  "navigate", "fetch", "pageFetch", "snapshot", "click", "fill", "type", "select",
  "press", "upload", "batch", "waitFor", "read", "html", "links", "form", "scan",
  "options", "href", "pick", "dialogs", "closeTab", "focusTab",
]);
/**
 * The few things YOLO mode still refuses. Everything else is allowed: any site,
 * any time, any tab. Return a refusal for Claude to relay, or null to allow.
 */
export function yoloRefusal(s: Settings, op: string, params: any, host: string | null): string | null {
  const effectiveHost = normHost(
    op === "openTab"
      ? (host ?? (params?.url && params.url !== "about:blank" ? hostOf(params.url) : null))
      : host,
  );
  if (effectiveHost && s.block.some((e) => covers(e, effectiveHost))) return `${effectiveHost} is on the user's blocked list. Even in YOLO mode Browsteer will not read or operate it.`;
  if (effectiveHost && isMetadataHost(effectiveHost) && !isExplicitlyAllowlisted(s, effectiveHost)) {
    return `${effectiveHost} is a cloud metadata address and is refused even in YOLO mode unless explicitly allowlisted.`;
  }
  const needsWebHost = WEB_HOST_OPS.has(op) || (op === "openTab" && Boolean(params?.url) && params.url !== "about:blank");
  if (needsWebHost && !effectiveHost) return "This address is not a web page Browsteer can work on. Even in YOLO mode only http(s) web pages are allowed.";
  return null;
}

// ── The gate ─────────────────────────────────────────────────────────────────
// Every refusal is phrased for Claude to relay: what is blocked, and what the
// person (not Claude) can do about it. None of it can be changed from a page or
// through the bridge — only from the popup.
export function refusal(s: Settings, op: string, params: any, host: string | null, now = Date.now()): string | null {
  if (s.yolo) return yoloRefusal(s, op, params, host);
  if (TAB_OPS.has(op))
    return "Opening, closing and switching tabs needs YOLO mode, which only the user can turn on (Browsteer Settings). Use browser_navigate in the current tab instead.";
  if (!isArmed(s, now))
    return "Browsteer is locked in this browser. Ask the user to open the page, click the Browsteer button and choose “Allow Claude on …” for that site.";
  if (s.readOnly && isWrite(op, params))
    return `This browser is in read-only mode, so '${op}' is refused. Reading (snapshot, read, links, form) still works. The user can turn off “Read only” in the Browsteer popup.`;
  const h = normHost(host);
  if (h && s.block.some((e) => covers(e, h))) {
    return `${h} is on the user's blocked list. Browsteer will not read or operate it.`;
  }
  if (h && isMetadataHost(h) && !isExplicitlyAllowlisted(s, h)) {
    return `${h} is a cloud metadata address and is refused unless explicitly allowlisted.`;
  }
  if (op === "tabs" || op === "requests" || (op === "fetchBatch" && h === null)) return null; // filtered per entry instead
  if (!siteAllowed(s, h)) {
    if (!h) return "This address is not a web page Browsteer can work on.";
    return s.block.some((e) => covers(e, h))
      ? `${h} is on the user's blocked list. Browsteer will not read or operate it.`
      : `${h} is not on the user's allowed list. Ask the user to open that page, then choose “Allow Claude on ${h}” in the Browsteer popup.`;
  }
  return null;
}
