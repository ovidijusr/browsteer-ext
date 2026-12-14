// Content script — runs in every page. Executes click/fill/read actions on
// behalf of the bridge and returns accessibility snapshots.
//
// The snapshot/serialisation core lives in ./snapshot.ts, which is pure
// DOM-in/string-out so it can be unit-tested without a browser. This file keeps
// the parts that genuinely need the page: actions, the element picker, and the
// extension message plumbing.
//
import { ext } from "./ext";
import {
  snapshot, collectLinks, formReport, getRef, clean, isVisible,
  absoluteHref, accessibleName, roleOf, type Filter,
} from "./snapshot";
import { guardClick, guardPress } from "./guard";
import {
  scan, clickAt, deepElementAt, realClick, typeInto, editableIn, setDialogPolicy, drainDialogs, installDialogHooks, touchDialogs,
} from "./fallback";

installDialogHooks(window);

// ── "Claude is working here" ─────────────────────────────────────────────────
// A bar across the top of the tab while requests are arriving, so it is never a
// surprise that the page is being read or operated. Mounted lazily on the first
// working() call inside a closed shadow root on <html>: zero DOM footprint on
// idle/blocked pages, page styles cannot hide it, page scripts cannot read inside it.
const working = (() => {
  let host: HTMLElement | null = null;
  let bar: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const ensureMounted = () => {
    if (host && host.isConnected && bar) return;
    try {
      host = document.createElement("browsteer-working");
      host.setAttribute("aria-hidden", "true");
      // Inline and !important: a page stylesheet cannot restyle or hide it. (A page
      // script can still remove the element; the toolbar badge does not depend on it.)
      for (const [k, v] of Object.entries({ all: "initial", display: "block", visibility: "visible", opacity: "1", position: "fixed", top: "0", left: "0", right: "0", height: "0", "z-index": "2147483647", "pointer-events": "none" }))
        host.style.setProperty(k, v, "important");
      const root = host.attachShadow({ mode: "closed" });
      bar = document.createElement("div");
      bar.style.cssText = "display:none;height:3px;background:#2447e0;box-shadow:0 0 0 1px rgba(255,255,255,.7)";
      const tag = document.createElement("div");
      tag.textContent = "Claude is working";
      tag.style.cssText = "position:absolute;top:3px;right:12px;padding:3px 9px 4px;border-radius:0 0 7px 7px;background:#2447e0;color:#fff;font:600 11px/1.3 system-ui,sans-serif";
      bar.append(tag);
      root.append(bar);
      document.documentElement.append(host);
    } catch {}
  };
  return () => {
    ensureMounted();
    if (!bar) return;
    if (bar.style.display !== "block") bar.style.display = "block";
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { if (bar) bar.style.display = "none"; }, 4000);
  };
})();

// ── Actions ──────────────────────────────────────────────────────────────────
function resolve(ref: number): Element {
  const el = getRef(ref);
  if (!el || !el.isConnected) {
    throw new Error(`No live element for ref ${ref}. The page changed — call browser_snapshot again.`);
  }
  return el;
}

// Settle detection lives in background.ts (unthrottled) and is driven lazily:
// no 24/7 document-wide MutationObserver runs on idle pages. armSettleObserver
// attaches only during click/pulse windows, emits throttled (30ms) tabMutated
// pings to background.ts, and disconnects automatically (max 3s).
let mutations = 0;
let settleObserver: MutationObserver | null = null;
let settleDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
let settleEmitPing = false;
let lastMutPing = 0;
let pendingMutPing: ReturnType<typeof setTimeout> | null = null;

function sendMutatedPing() {
  lastMutPing = Date.now();
  try { Promise.resolve(ext.runtime.sendMessage({ type: "tabMutated" })).catch(() => {}); } catch {}
}

function armSettleObserver(durationMs = 2000, emitPing = true) {
  const capped = Math.min(Math.max(200, Number(durationMs) || 2000), 3000);
  if (emitPing) settleEmitPing = true;
  if (!settleObserver) {
    try {
      settleObserver = new MutationObserver(() => {
        mutations++;
        if (!settleEmitPing) return;
        const now = Date.now();
        const elapsed = now - lastMutPing;
        if (elapsed >= 30) {
          if (pendingMutPing) { clearTimeout(pendingMutPing); pendingMutPing = null; }
          sendMutatedPing();
        } else if (!pendingMutPing) {
          pendingMutPing = setTimeout(() => {
            pendingMutPing = null;
            sendMutatedPing();
          }, 30 - elapsed);
        }
      });
      settleObserver.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch {}
  }
  if (settleDisconnectTimer) clearTimeout(settleDisconnectTimer);
  settleDisconnectTimer = setTimeout(() => {
    settleDisconnectTimer = null;
    settleEmitPing = false;
    if (pendingMutPing) { clearTimeout(pendingMutPing); pendingMutPing = null; }
    if (settleObserver) { settleObserver.disconnect(); settleObserver = null; }
  }, capped);
}

function pulse() {
  if (!settleObserver) armSettleObserver(1000, false);
  return { url: location.href, mutations, ready: document.readyState };
}

/** What the control is, for the bridge's activity list: its role and name, never its value. */
function about(el: Element): { role: string; name: string } {
  return { role: roleOf(el), name: accessibleName(el).slice(0, 80) };
}

function doClick(ref: number, confirm = false, watchSettle = false, settleMs?: number) {
  const el = resolve(ref) as HTMLElement;
  guardClick(el, confirm);
  el.scrollIntoView({ block: "center" });
  armSettleObserver(settleMs ?? 2000, watchSettle);
  const before = mutations;
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  realClick(hitTarget(el, x, y), x, y);
  return { url: location.href, mutations: before, pulse: true, el: about(el) };
}

// A real click lands on the innermost element under the pointer and bubbles up.
// Dispatching on the ref itself skips handlers bound to its children: the
// usjticketing.com calendar ref is the outer day box, but Vue's @click sits on
// the inner .dateCell, so the day looked selected and "Add to cart" stayed
// disabled (2026-10). Hit-test the centre and use that element when it lies
// inside the ref; an overlay covering the ref is not what the caller meant.
function hitTarget(el: HTMLElement, x: number, y: number): HTMLElement {
  const hit = document.elementFromPoint(x, y);
  return hit instanceof HTMLElement && el.contains(hit) ? hit : el;
}

function doClickAt(x: number, y: number, confirm = false, watchSettle = false, settleMs?: number) {
  guardClick(deepElementAt(document, x, y), confirm, "browser_click({ x, y, confirm: true })");
  armSettleObserver(settleMs ?? 2000, watchSettle);
  const before = mutations;
  const r = clickAt(document, x, y);
  return { url: location.href, mutations: before, pulse: true, hit: r.hit };
}

function doFill(ref: number, value: string) {
  const ref0 = resolve(ref);
  if (ref0 instanceof HTMLSelectElement) {
    doSelect(ref, value);
    return { url: location.href, el: about(ref0) };
  }
  // A custom-element host (<gds-input>, <my-field>) is not the field; the input inside it is.
  const el = editableIn(ref0) as HTMLElement;
  if (el instanceof HTMLSelectElement) {
    const want = value.trim().toLowerCase();
    const opts = Array.from(el.options);
    const match =
      opts.find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want) ??
      opts.find((o) => o.text.trim().toLowerCase().includes(want) || o.value.toLowerCase().includes(want));
    if (!match) {
      const list = opts.map((o) => o.text.trim()).filter(Boolean).slice(0, 40).join(", ");
      throw new Error(`No option matching "${value}" in select [${ref}]. Options: ${list}`);
    }
    el.focus();
    el.value = match.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { url: location.href, el: about(ref0) };
  }
  if (el.isContentEditable) {
    el.focus();
    el.textContent = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { url: location.href, el: about(ref0) };
  }
  el.focus();
  // Use the native value setter so React/Vue/etc. detect the change.
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) setter.call(el, value);
  else (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { url: location.href, el: about(ref0) };
}

// ── Upload ───────────────────────────────────────────────────────────────────
// The bridge sends the bytes (from its upload folder only); this puts them in the
// page's file field, or drops them on a drop area, as if the person had chosen them.
function doUpload(ref: number, files: { name: string; type: string; b64: string }[]) {
  const el = resolve(ref) as Element;
  const dt = new DataTransfer();
  for (const f of files) {
    const bin = atob(f.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.type, lastModified: Date.now() }));
  }
  const input = fileInputFor(el);
  if (input) {
    if (files.length > 1 && !input.multiple) throw new Error(`[${ref}] takes one file; pass one.`);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { url: location.href, how: input === el ? "file field" : "the file field behind it" };
  }
  // No file field: treat the element as a drop area.
  const r = el.getBoundingClientRect();
  const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  for (const type of ["dragenter", "dragover", "drop"]) {
    el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, ...at }));
  }
  return { url: location.href, how: "dropped on it" };
}

/** The <input type=file> an element stands for: itself, its label's, one inside it, or one in its form row. */
function fileInputFor(el: Element): HTMLInputElement | null {
  const isFile = (n: Element | null | undefined): n is HTMLInputElement => n instanceof HTMLInputElement && n.type === "file";
  if (isFile(el)) return el;
  if (el instanceof HTMLLabelElement && isFile(el.control)) return el.control;
  const label = el.closest("label");
  if (label && isFile(label.control)) return label.control;
  const inside = el.querySelector("input[type=file]") ?? el.shadowRoot?.querySelector("input[type=file]");
  if (isFile(inside)) return inside;
  // A styled button next to a hidden field: look one and two levels up, if exactly one field is there.
  for (let up = el.parentElement, i = 0; up && i < 2; up = up.parentElement, i++) {
    const near = up.querySelectorAll("input[type=file]");
    if (near.length === 1) return near[0] as HTMLInputElement;
    if (near.length > 1) break;
  }
  return null;
}

function doSelect(ref: number, value: string) {
  const el = resolve(ref);
  if (!(el instanceof HTMLSelectElement)) {
    throw new Error(`ref ${ref} is not a <select> (it's ${el.tagName.toLowerCase()}). Use browser_fill for text inputs or browser_click for custom dropdowns.`);
  }
  const want = value.trim().toLowerCase();
  const opts = Array.from(el.options);
  // match by visible label or by value: exact first, then contains
  const match =
    opts.find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want) ??
    opts.find((o) => o.text.trim().toLowerCase().includes(want) || o.value.toLowerCase().includes(want));
  if (!match) {
    const list = opts.map((o) => o.text.trim()).filter(Boolean).slice(0, 40).join(", ");
    throw new Error(`No option matching "${value}" in select [${ref}]. Options: ${list}`);
  }
  el.focus();
  el.value = match.value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { url: location.href, selected: match.text.trim(), el: about(el) };
}

function doOptions(ref: number) {
  const el = resolve(ref);
  if (!(el instanceof HTMLSelectElement)) throw new Error(`ref ${ref} is not a <select>.`);
  return { options: Array.from(el.options).map((o) => o.text.trim()).filter(Boolean) };
}

function doRead(ref: number) {
  const el = resolve(ref);
  let text = "";
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    // `value` is "on" either way — the state is what the caller is asking about.
    text = `${el.checked ? "checked" : "unchecked"}${el.value && el.value !== "on" ? ` (value ${el.value})` : ""}`;
  } else if (el instanceof HTMLSelectElement) {
    const opt = el.options[el.selectedIndex];
    text = opt ? `${clean(opt.text)}${opt.value ? ` (value ${opt.value})` : " (no value — placeholder)"}` : "";
  } else if (el instanceof HTMLInputElement && el.type === "password") {
    // Never hand a password to the bridge; whether it is filled in is enough to work with.
    text = el.value ? `(password field, ${el.value.length} characters, hidden)` : "(password field, empty)";
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    text = el.value;
  } else {
    text = clean(el.textContent);
  }
  return { url: location.href, text };
}

// fetch AS THE PAGE: the request carries the page's Origin/Referer, so same-origin
// APIs that reject extension-origin requests (a site's own /graphql → 403) answer
// normally. Firefox needs `content.fetch` for that; in Chrome a content script's
// plain `fetch` already goes out as the page. The background `fetch` op stays the
// default for cross-origin reads.
async function pageFetch(p: any) {
  const w: any = globalThis as any;
  const method = String(p.method ?? "GET").toUpperCase();
  // Never follow redirects natively: background.ts validates every hop with followSafely.
  const init = { method, credentials: "include", headers: p.headers ?? {}, body: method === "GET" || method === "HEAD" ? undefined : p.body, redirect: "error" };
  // Objects handed to the page's fetch must live in the page compartment (cloneInto), else
  // "Permission denied to access property 'constructor'". Read the body as text — a page-side
  // ArrayBuffer is just as unreachable. (Text-only is fine: this op exists for page APIs.)
  const res = w.content?.fetch && w.cloneInto ? await w.content.fetch(String(p.url), w.cloneInto(init, window)) : await fetch(String(p.url), init as RequestInit);
  const txt: string = await res.text();
  const bytes = new TextEncoder().encode(txt);
  const MAX_FETCH_BYTES = 10 * 1024 * 1024;
  if (bytes.length > MAX_FETCH_BYTES) {
    throw new Error(`Response body is ${(bytes.length / (1024 * 1024)).toFixed(1)} MB (limit 10 MB)`);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  return { status: res.status, contentType: String(res.headers.get("content-type") ?? ""), finalUrl: String(res.url), size: bytes.length, bodyBase64: btoa(bin) };
}

// Escape hatch: raw HTML when the a11y snapshot flattens away needed detail.
// Scope to a `ref` (just that element's subtree) to keep it cheap.
function doHtml(ref: number | undefined, stripNoise = true, up = 0, offset = 0, maxBytes = 50_000) {
  let el = (ref != null ? resolve(ref) : document.documentElement) as HTMLElement;
  for (let i = 0; i < up && el.parentElement; i++) el = el.parentElement; // climb to a container
  // Always a clone: a password a server pre-filled into the markup is blanked first.
  const clone = el.cloneNode(true) as HTMLElement;
  if (stripNoise) clone.querySelectorAll("script,style,noscript,svg,link,template,iframe").forEach((n) => n.remove());
  const pw = clone.matches?.("input[type=password]") ? [clone] : Array.from(clone.querySelectorAll("input[type=password][value]"));
  for (const n of pw) if (n.hasAttribute("value")) n.setAttribute("value", "••••");
  const html = clone.outerHTML;
  const total = html.length;
  const slice = html.slice(offset, offset + maxBytes);
  return {
    url: location.href,
    total,
    offset,
    returned: slice.length,
    truncated: offset + slice.length < total,
    html: slice,
  };
}

// Dispatch a key to a ref (or the focused element) — e.g. Enter to commit an
// autocomplete, ArrowDown to move a highlight.
const KEYS: Record<string, string> = {
  Enter: "Enter", Tab: "Tab", Escape: "Escape", Backspace: "Backspace",
  ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight",
};
function keyCodeFor(key: string): string {
  if (key === " ") return "Space";
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`;
  return KEYS[key] ?? key;
}
function doPress(key: string, ref?: number, confirm = false) {
  const el = ((ref != null ? resolve(ref) : document.activeElement) as HTMLElement) ?? document.body;
  // Enter and Space activate things: the focused control, or the form the field is in.
  guardPress(el, key, confirm);
  el.focus?.();
  const code = keyCodeFor(key);
  const keyCode =
    key === "Enter" ? 13 : key === "Tab" ? 9 : key === "Escape" ? 27 :
    key === "ArrowUp" ? 38 : key === "ArrowDown" ? 40 : key === "ArrowLeft" ? 37 : key === "ArrowRight" ? 39 :
    key === "Backspace" ? 8 : key === " " ? 32 : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
  const init: KeyboardEventInit = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true } as any;
  const downEv = new KeyboardEvent("keydown", init);
  el.dispatchEvent(downEv);
  if (key.length === 1) el.dispatchEvent(new KeyboardEvent("keypress", init));
  if (key === "Enter" && el instanceof HTMLInputElement && el.form && !downEv.defaultPrevented) {
    (el.form as any).requestSubmit?.();
  }
  el.dispatchEvent(new KeyboardEvent("keyup", init));
  return { url: location.href, pressed: key };
}

// ── Element picker ────────────────────────────────────────────────────────────
// User clicks the toolbar / AI calls browser_pick → hover highlights elements,
// a click captures one and we compute a CSS selector + how many it matches
// (matchCount 1 ≈ a container/root; >1 ≈ a repeating item). No guessing selectors.
function stableClasses(el: Element): string[] {
  return Array.from(el.classList).filter(
    (c) => c.length > 2 && !/^(is-|js-|has-|active$|selected$|open$|hover)/.test(c) && !/\d{3,}/.test(c)
  );
}

function selectorFor(el: Element): string {
  if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`;
  const cls = stableClasses(el);
  if (cls.length) {
    const s = el.tagName.toLowerCase() + cls.map((c) => `.${CSS.escape(c)}`).join("");
    if (document.querySelectorAll(s).length > 0) return s;
  }
  // fallback: short nth-of-type path
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur !== document.body && parts.length < 4) {
    let p = cur.tagName.toLowerCase();
    const sc = stableClasses(cur);
    if (sc.length) p += "." + sc.map((c) => CSS.escape(c)).join(".");
    else {
      const sibs = Array.from(cur.parentElement?.children ?? []).filter((c) => c.tagName === cur!.tagName);
      if (sibs.length > 1) p += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
    }
    parts.unshift(p);
    if (document.querySelectorAll(parts.join(" > ")).length === 1) break;
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

let pickerActive = false;
function startPicker(): Promise<any> {
  return new Promise((resolve) => {
    if (pickerActive) return resolve({ cancelled: true, error: "picker already active" });
    pickerActive = true;
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;z-index:2147483647;border:2px solid #2447e0;background:rgba(36,71,224,.12);pointer-events:none;border-radius:2px";
    const tip = document.createElement("div");
    tip.style.cssText = "position:fixed;z-index:2147483647;top:0;left:0;background:#0e1b2c;color:#fff;font:12px/1.4 ui-monospace,monospace;padding:4px 7px;border-radius:5px;pointer-events:none;max-width:92vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
    tip.textContent = "Browsteer: click an element to pick it, Esc to cancel";
    document.body.append(box, tip);
    let current: Element | null = null;

    const onMove = (e: MouseEvent) => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el === box || el === tip) return;
      current = el;
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px` });
      const sel = selectorFor(el);
      tip.textContent = `${sel}  ·  ${document.querySelectorAll(sel).length}×`;
      const tr = Math.max(0, r.top - 22);
      Object.assign(tip.style, { top: `${tr}px`, left: `${Math.max(0, r.left)}px` });
    };
    const finish = (result: any) => {
      document.removeEventListener("mousemove", onMove, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
      box.remove(); tip.remove();
      pickerActive = false;
      if (result && result.selector) {
        try { ext.storage.local.set({ lastPick: result }); } catch {}
        toast(`Picked ${result.selector} (${result.matchCount} on the page)`);
      }
      resolve(result);
    };
    const onClick = (e: MouseEvent) => {
      e.preventDefault(); e.stopPropagation(); (e as any).stopImmediatePropagation?.();
      if (!current) return;
      const sel = selectorFor(current);
      finish({
        selector: sel,
        matchCount: document.querySelectorAll(sel).length,
        tag: current.tagName.toLowerCase(),
        text: clean(current.textContent).slice(0, 80),
        url: location.href,
      });
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") finish({ cancelled: true }); };
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
  });
}

function toast(msg: string) {
  const t = document.createElement("div");
  t.textContent = msg;
  t.style.cssText = "position:fixed;z-index:2147483647;bottom:16px;left:50%;transform:translateX(-50%);background:#0e1b2c;color:#fff;font:13px/1.4 system-ui;padding:8px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.3)";
  document.body.append(t);
  setTimeout(() => t.remove(), 2500);
}

// ── Event-driven waitFor ─────────────────────────────────────────────────────
// Uses MutationObserver (which is NOT throttled in background tabs) plus
// popstate/hashchange instead of polling from the hub.
interface WaitForParams {
  text?: string;
  textGone?: string;
  selector?: string;
  selectorGone?: string;
  enabled?: string | number;
  urlIncludes?: string;
  timeoutMs?: number;
}

function doWaitFor(params: WaitForParams = {}) {
  const rawTimeout = Number(params?.timeoutMs ?? 10_000);
  const timeoutMs = Math.min(Math.max(Number.isFinite(rawTimeout) ? rawTimeout : 10_000, 100), 30_000);

  const hasText = typeof params?.text === "string" && params.text.length > 0;
  const hasTextGone = typeof params?.textGone === "string" && params.textGone.length > 0;
  const hasSelector = typeof params?.selector === "string" && params.selector.length > 0;
  const hasSelectorGone = typeof params?.selectorGone === "string" && params.selectorGone.length > 0;
  const hasEnabled = params?.enabled != null && params.enabled !== "";
  const hasUrlIncludes = typeof params?.urlIncludes === "string" && params.urlIncludes.length > 0;

  if (!hasText && !hasTextGone && !hasSelector && !hasSelectorGone && !hasEnabled && !hasUrlIncludes) {
    return { matched: true, waitedMs: 0, url: location.href, title: document.title };
  }

  const unmet = (): string[] => {
    const pending: string[] = [];
    // Pre-check zero-layout textContent before touching innerText so style/class
    // mutations when the target text is absent never force layout reflow.
    let rawText: string | null = null;
    let innerText: string | null = null;
    const getRaw = () => (rawText ??= document.body?.textContent ?? "");
    const getInner = () => (innerText ??= document.body?.innerText ?? "");
    if (hasText) {
      if (!getRaw().includes(params.text!) || !getInner().includes(params.text!)) {
        pending.push(`text "${params.text}"`);
      }
    }
    if (hasTextGone) {
      if (getRaw().includes(params.textGone!) && getInner().includes(params.textGone!)) {
        pending.push(`textGone "${params.textGone}"`);
      }
    }
    if (hasSelector && !document.querySelector(params.selector!)) pending.push(`selector "${params.selector}"`);
    if (hasSelectorGone && document.querySelector(params.selectorGone!)) pending.push(`selectorGone "${params.selectorGone}"`);
    if (hasEnabled) {
      const el = typeof params.enabled === "number"
        ? getRef(params.enabled)
        : document.querySelector(String(params.enabled));
      if (!el || !el.isConnected || (el as any).disabled === true || el.getAttribute("aria-disabled") === "true") {
        pending.push(`enabled ${typeof params.enabled === "number" ? `[${params.enabled}]` : `"${params.enabled}"`}`);
      }
    }
    if (hasUrlIncludes && !location.href.includes(params.urlIncludes!)) pending.push(`urlIncludes "${params.urlIncludes}"`);
    return pending;
  };

  if (unmet().length === 0) {
    return { matched: true, waitedMs: 0, url: location.href, title: document.title };
  }

  const started = Date.now();
  return new Promise((resolvePromise, rejectPromise) => {
    let done = false;
    let observer: MutationObserver | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastCheck = 0;

    const cleanup = () => {
      if (observer) { observer.disconnect(); observer = null; }
      window.removeEventListener("popstate", check);
      window.removeEventListener("hashchange", check);
      if (debounceTimer != null) { clearTimeout(debounceTimer); debounceTimer = null; }
      if (timer != null) { clearTimeout(timer); timer = null; }
    };

    const check = () => {
      if (done) return;
      lastCheck = Date.now();
      if (debounceTimer != null) { clearTimeout(debounceTimer); debounceTimer = null; }
      try {
        if (unmet().length === 0) {
          done = true;
          cleanup();
          resolvePromise({ matched: true, waitedMs: Date.now() - started, url: location.href, title: document.title });
        }
      } catch (e) {
        done = true;
        cleanup();
        rejectPromise(e);
      }
    };

    const scheduleCheck = () => {
      if (done) return;
      const elapsed = Date.now() - lastCheck;
      if (elapsed >= 40) {
        check();
      } else if (debounceTimer == null) {
        debounceTimer = setTimeout(check, 40 - elapsed);
      }
    };

    observer = new MutationObserver(scheduleCheck);
    observer.observe(document.documentElement ?? document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["disabled", "aria-disabled", "class", "style", "hidden"],
    });
    window.addEventListener("popstate", check);
    window.addEventListener("hashchange", check);

    timer = setTimeout(() => {
      if (done) return;
      let pending: string[];
      try {
        pending = unmet();
      } catch (e) {
        done = true;
        cleanup();
        rejectPromise(e);
        return;
      }
      done = true;
      cleanup();
      if (pending.length === 0) {
        resolvePromise({ matched: true, waitedMs: Date.now() - started, url: location.href, title: document.title });
        return;
      }
      rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for ${pending.join(", ")} on ${location.href}`));
    }, timeoutMs);
  });
}

// ── Single-message DOM transaction batch ─────────────────────────────────────
interface BatchStep {
  op: "fill" | "type" | "select" | "click" | "press" | "read";
  ref?: number;
  x?: number;
  y?: number;
  value?: string;
  key?: string;
  commit?: boolean;
  confirm?: boolean;
}

interface BatchStepResult {
  ok: boolean;
  op: string;
  summary?: string;
  value?: string;
  el?: { role: string; name: string };
  error?: string;
}

function runBatchStep(step: BatchStep, op: string): BatchStepResult {
  switch (op) {
    case "fill": {
      const r = doFill(step.ref!, String(step.value ?? ""));
      return { ok: true, op, summary: `filled [${step.ref}]`, el: r.el };
    }
    case "type": {
      const el = resolve(step.ref!);
      const r = typeInto(el, String(step.value ?? ""), { commit: !!step.commit });
      return {
        ok: true,
        op,
        summary: `typed into [${step.ref}] (${r.how}${r.stuck ? "" : ", did not stick"})`,
        value: r.value,
        el: about(el),
      };
    }
    case "select": {
      const r = doSelect(step.ref!, String(step.value ?? ""));
      return { ok: true, op, summary: `selected "${r.selected}" in [${step.ref}]`, value: r.selected, el: r.el };
    }
    case "click": {
      if (step.ref == null && step.x != null) {
        if (step.y == null) throw new Error("click step with x also requires y.");
        const r = doClickAt(step.x, step.y, step.confirm === true);
        return { ok: true, op, summary: `clicked (${step.x}, ${step.y}) -> ${r.hit}` };
      }
      const r = doClick(step.ref!, step.confirm === true);
      return {
        ok: true,
        op,
        summary: `clicked [${step.ref}]${r.el.name ? ` "${r.el.name}"` : ""}`,
        el: r.el,
      };
    }
    case "press": {
      if (typeof step.key !== "string" || !step.key) throw new Error("press step requires key.");
      const r = doPress(step.key, step.ref, step.confirm === true);
      return {
        ok: true,
        op,
        summary: `pressed ${r.pressed}${step.ref != null ? ` on [${step.ref}]` : ""}`,
      };
    }
    case "read": {
      const r = doRead(step.ref!);
      return { ok: true, op, summary: `read [${step.ref}]`, value: r.text };
    }
    default:
      throw new Error(`Unsupported batch step op '${op}'`);
  }
}

function doBatch(params: { steps?: BatchStep[]; continueOnError?: boolean } = {}) {
  const steps = params?.steps;
  if (!Array.isArray(steps)) throw new Error("batch requires a steps array.");
  if (steps.length > 50) throw new Error(`batch accepts at most 50 steps (got ${steps.length}).`);
  const continueOnError = params?.continueOnError === true;
  const startHref = location.href;

  const results: BatchStepResult[] = [];
  let stoppedAt: number | undefined;
  let navigated = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const op = String(step?.op ?? "");
    try {
      results.push(runBatchStep(step, op));
    } catch (e: any) {
      results.push({ ok: false, op, error: String(e?.message ?? e) });
      if (!continueOnError) {
        stoppedAt = i + 1;
        break;
      }
    }
    if (location.href !== startHref && i + 1 < steps.length) {
      navigated = true;
      stoppedAt = i + 2;
      results.push({
        ok: false,
        op: String(steps[i + 1]?.op ?? ""),
        error: `Page URL changed to ${location.href} after step ${i + 1}; stopped remaining ${steps.length - i - 1} step(s).`,
      });
      break;
    }
  }

  return {
    results,
    url: location.href,
    title: document.title,
    ...(stoppedAt != null ? { stoppedAt } : {}),
    ...(navigated ? { navigated: true } : {}),
  };
}

// ── Bridge message handler (relayed by the background service worker) ─────────
function handleOp(op: string, params: any): unknown {
  switch (op) {
    case "snapshot":
      return snapshot(document, {
        interactiveOnly: params?.interactiveOnly,
        filters: params?.filters as Filter[] | undefined,
        // `raw` turns off every reduction pass, not just the saved filters.
        chrome: params?.chrome,
        collapse: params?.collapse,
        dedup: params?.dedup,
        maxChars: params?.maxChars,
        viewportOnly: params?.viewportOnly === true,
      });
    case "links": {
      const root = params?.ref != null ? (resolve(params.ref) as Element) : undefined;
      const r = collectLinks(document, { root, limit: params?.limit });
      // Report whether the scoped element is still the one we were given.
      return { ...r, scoped: params?.ref != null };
    }
    case "form": {
      const root = params?.ref != null ? (resolve(params.ref) as Element) : undefined;
      // The title rides along so browser_compare can tell two pages apart without another call.
      return { ...formReport(document, { root }), title: document.title };
    }
    case "href": { const el = resolve(params.ref) as Element; return { url: location.href, href: absoluteHref(el, location.href) }; }
    case "click": return params?.ref == null && params?.x != null
      ? doClickAt(params.x, params.y, params.confirm === true, params?.watchSettle === true, params?.settleMs)
      : doClick(params.ref, params.confirm === true, params?.watchSettle === true, params?.settleMs);
    case "scan": {
      const root = params?.ref != null ? (resolve(params.ref) as Element) : undefined;
      return scan(document, { root, step: params?.step, limit: params?.limit });
    }
    case "type": { const el = resolve(params.ref); return { url: location.href, el: about(el), ...typeInto(el, String(params.value ?? ""), { commit: !!params.commit }) }; }
    case "dialogs": return { url: location.href, policy: setDialogPolicy({ confirm: params?.confirm, prompt: params?.prompt }), seen: drainDialogs() };
    case "pulse": return pulse();
    case "fill": return doFill(params.ref, params.value);
    case "select": return doSelect(params.ref, params.value);
    case "upload": return doUpload(params.ref, params.files);
    case "options": return doOptions(params.ref);
    case "read": return doRead(params.ref);
    case "html": return doHtml(params.ref, params.clean ?? true, params.up ?? 0, params.offset ?? 0, params.maxBytes ?? 50_000);
    case "press": return doPress(params.key, params.ref, params.confirm === true);
    case "waitFor": return doWaitFor(params);
    case "batch": return doBatch(params);
    case "pick": return startPicker(); // returns a Promise (waits for the user)
    case "pageFetch": return pageFetch(params);
    default: throw new Error(`Unknown op '${op}'`);
  }
}

// Re-exported so the bundle keeps the symbol even if a future op needs it.
void isVisible;

ext.runtime.onMessage.addListener(
  (msg: any, _sender: unknown, sendResponse: (r: unknown) => void) => {
    if (!msg || typeof msg.op !== "string") return false; // not for us (e.g. popup msgs)
    // Only the background relays ops; a message from anywhere else is not one.
    if ((_sender as any)?.id !== ext.runtime.id || (_sender as any)?.tab) return false;
    // The background checked this tab's site a moment ago; if the page has since
    // moved to another host, that check no longer describes it.
    const expect = msg.params?.expectHost;
    if (typeof expect === "string" && expect !== location.hostname.toLowerCase()) {
      sendResponse({ ok: false, error: `The tab moved to ${location.hostname} while this request was on its way, so nothing was done. Take a new browser_snapshot.` });
      return false;
    }
    if (msg.op !== "pick" && msg.op !== "pulse") { working(); touchDialogs(); }
    // handleOp may return a value or a Promise (pick waits for a click) — await both.
    Promise.resolve()
      .then(() => handleOp(msg.op, msg.params))
      .then((result) => {
        // alert() text raised by this op (or since the last one) rides back with any reply.
        const seen = msg.op === "dialogs" ? [] : drainDialogs();
        if (seen.length && result && typeof result === "object") (result as any)._dialogs = seen;
        sendResponse({ ok: true, result });
      })
      .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true; // async response
  }
);

try { Promise.resolve(ext.runtime.sendMessage({ type: "contentReady", url: location.href })).catch(() => {}); } catch {}
