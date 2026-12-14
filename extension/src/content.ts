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
  snapshot, collectLinks, formReport, getRef, docEpoch, clean, isVisible,
  absoluteHref, accessibleName, roleOf, isSensitiveField, checkRefIdentity, type Filter,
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

function resolveForAction(ref: number): Element {
  const el = resolve(ref);
  const drift = checkRefIdentity(ref, el);
  if (drift) {
    throw new Error(`${drift}. The page changed — call browser_snapshot again.`);
  }
  return el;
}

// Active cancellable ops in this content script, keyed by request id (_reqId).
const activeCancelables = new Map<string, () => void>();

// Settle detection lives in background.ts (unthrottled) and is driven lazily:
// no 24/7 document-wide MutationObserver runs on idle pages. armSettleObserver
// attaches only during action/pulse windows, emits throttled (30ms) tabMutated
// pings to background.ts, and disconnects automatically (max 30s).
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

function disarmSettleObserver() {
  if (settleDisconnectTimer) { clearTimeout(settleDisconnectTimer); settleDisconnectTimer = null; }
  settleEmitPing = false;
  if (pendingMutPing) { clearTimeout(pendingMutPing); pendingMutPing = null; }
  if (settleObserver) { settleObserver.disconnect(); settleObserver = null; }
}

function armSettleObserver(maxWaitMs = 2000, emitPing = true) {
  const raw = Number(maxWaitMs);
  if (Number.isFinite(raw) && raw <= 0) return;
  const capped = Math.min(Math.max(200, Number.isFinite(raw) ? raw : 2000), 30_000);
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
      settleObserver.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["disabled", "aria-disabled", "aria-expanded", "aria-selected", "aria-checked", "aria-busy", "hidden", "open", "class", "value"],
        characterData: true,
      });
    } catch {}
  }
  if (settleDisconnectTimer) clearTimeout(settleDisconnectTimer);
  settleDisconnectTimer = setTimeout(disarmSettleObserver, capped);
}

function pulse() {
  if (!settleObserver) armSettleObserver(1000, false);
  return { url: location.href, mutations, ready: document.readyState };
}

/** What the control is, for the bridge's activity list: its role and name, never its value. */
function about(el: Element): { role: string; name: string } {
  return { role: roleOf(el), name: accessibleName(el).slice(0, 80) };
}

function isDisabledEl(el: Element): boolean {
  return (el as any).disabled === true || el.getAttribute("aria-disabled") === "true";
}

function isReadOnlyEl(el: Element): boolean {
  return (el as any).readOnly === true || el.getAttribute("aria-readonly") === "true";
}

function checkedStateOf(el: Element): boolean | undefined {
  if (el instanceof HTMLInputElement) return el.checked;
  if (el instanceof HTMLLabelElement && el.control instanceof HTMLInputElement) return el.control.checked;
  return undefined;
}

function doClick(ref: number, confirm = false, watchSettle = false, settleMs?: number) {
  const el = resolveForAction(ref) as HTMLElement;
  if (isDisabledEl(el)) throw new Error("Element is disabled");
  guardClick(el, confirm);
  el.scrollIntoView({ block: "center" });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const target = hitTarget(el, x, y);
  if (target !== el) {
    if (isDisabledEl(target)) throw new Error("Element is disabled");
    guardClick(target, confirm);
  }
  if (settleMs !== 0) armSettleObserver(settleMs ?? 2000, watchSettle);
  const before = mutations;
  const prevActive = document.activeElement;
  const prevElChecked = checkedStateOf(el);
  const prevTargetChecked = target !== el ? checkedStateOf(target) : undefined;
  realClick(target, x, y);
  const idlChanged =
    document.activeElement !== prevActive ||
    (prevElChecked !== undefined && checkedStateOf(el) !== prevElChecked) ||
    (target !== el && prevTargetChecked !== undefined && checkedStateOf(target) !== prevTargetChecked);
  return { url: location.href, mutations: before, pulse: true, ...(idlChanged ? { idlChanged: true } : {}), el: about(el) };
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
  if (settleMs !== 0) armSettleObserver(settleMs ?? 2000, watchSettle);
  const before = mutations;
  const r = clickAt(document, x, y);
  return { url: location.href, mutations: before, pulse: true, hit: r.hit };
}

function doFill(ref: number, value: string) {
  const ref0 = resolveForAction(ref);
  if (ref0 instanceof HTMLSelectElement) {
    if (isDisabledEl(ref0) || isReadOnlyEl(ref0)) throw new Error("Element is disabled or read-only");
    const r = doSelect(ref, value);
    const sensitive = isSensitiveField(ref0);
    return { url: location.href, el: about(ref0), sensitive, value: sensitive ? "[redacted]" : r.selected };
  }
  // A custom-element host (<gds-input>, <my-field>) is not the field; the input inside it is.
  const el = editableIn(ref0) as HTMLElement;
  if (isDisabledEl(ref0) || isDisabledEl(el) || isReadOnlyEl(ref0) || isReadOnlyEl(el)) {
    throw new Error("Element is disabled or read-only");
  }
  const sensitive = isSensitiveField(ref0) || isSensitiveField(el);
  if (el.isContentEditable) {
    el.focus();
    el.textContent = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { url: location.href, el: about(ref0), sensitive, value: sensitive ? "[redacted]" : value };
  }
  el.focus();
  // Use the native value setter so React/Vue/etc. detect the change.
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) setter.call(el, value);
  else (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { url: location.href, el: about(ref0), sensitive, value: sensitive ? "[redacted]" : value };
}

// ── Upload ───────────────────────────────────────────────────────────────────
// The bridge sends the bytes (from its upload folder only); this puts them in the
// page's file field, or drops them on a drop area, as if the person had chosen them.
function doUpload(ref: number, files: { name: string; type: string; b64: string }[]) {
  const el = resolveForAction(ref) as Element;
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

function doSelect(ref: number, value: string, watchSettle = false, settleMs?: number) {
  const el = resolveForAction(ref);
  if (!(el instanceof HTMLSelectElement)) {
    throw new Error(`ref ${ref} is not a <select> (it's ${el.tagName.toLowerCase()}). Use browser_fill for text inputs or browser_click for custom dropdowns.`);
  }
  if (isDisabledEl(el)) throw new Error("Element is disabled");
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
  if (watchSettle && settleMs !== 0) armSettleObserver(settleMs ?? 2000, true);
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
  if (isSensitiveField(el)) {
    // Never hand passwords, card numbers, CSCs or OTPs to the bridge.
    text = "[redacted]";
  } else if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    // `value` is "on" either way — the state is what the caller is asking about.
    text = `${el.checked ? "checked" : "unchecked"}${el.value && el.value !== "on" ? ` (value ${el.value})` : ""}`;
  } else if (el instanceof HTMLSelectElement) {
    const opt = el.options[el.selectedIndex];
    text = opt ? `${clean(opt.text)}${opt.value ? ` (value ${opt.value})` : " (no value — placeholder)"}` : "";
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    text = el.value;
  } else {
    text = clean(el.textContent);
  }
  return { url: location.href, text };
}

const MAX_FETCH_BYTES = 10 * 1024 * 1024;
const TEXT_MIME_RE = /^(text\/|application\/(json|xml|javascript|xhtml\+xml|x-www-form-urlencoded)|image\/svg\+xml|.*\+(json|xml))/i;

async function readStreamCapped(res: Response, cap: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (signal?.aborted) {
    try { await res.body?.cancel(); } catch {}
    throw new Error("Cancelled");
  }
  const reader = res.body?.getReader?.();
  if (!reader) {
    const full = new Uint8Array(await res.arrayBuffer());
    if (signal?.aborted) throw new Error("Cancelled");
    if (full.length > cap) return { bytes: full.subarray(0, cap), truncated: true };
    return { bytes: full, truncated: false };
  }
  const onAbort = () => { try { reader.cancel(); } catch {} };
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch {}
        throw new Error("Cancelled");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = cap - total;
        if (value.byteLength > remaining) {
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          total = cap + 1;
          truncated = true;
          try { await reader.cancel(); } catch {}
          break;
        }
        chunks.push(value);
        total += value.byteLength;
        if (total >= cap + 1) {
          truncated = true;
          try { await reader.cancel(); } catch {}
          break;
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch {}
  }
  if (signal?.aborted) throw new Error("Cancelled");
  const outLen = truncated ? cap : total;
  const out = new Uint8Array(outLen);
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, outLen - off);
    if (take <= 0) break;
    out.set(take === c.byteLength ? c : c.subarray(0, take), off);
    off += take;
  }
  return { bytes: out, truncated };
}

// fetch AS THE PAGE: the request carries the page's Origin/Referer, so same-origin
// APIs that reject extension-origin requests (a site's own /graphql → 403) answer
// normally. Firefox needs `content.fetch` for that; in Chrome a content script's
// plain `fetch` already goes out as the page. The background `fetch` op stays the
// default for cross-origin reads.
async function pageFetch(p: any) {
  const w: any = globalThis as any;
  const reqId = typeof p?._reqId === "string" && p._reqId ? p._reqId : null;
  const ac = new AbortController();
  if (reqId) activeCancelables.set(reqId, () => ac.abort());
  try {
    const method = String(p.method ?? "GET").toUpperCase();
    const rawCap = Number(p.maxBytes ?? p.maxItemBytes ?? MAX_FETCH_BYTES);
    const cap = Math.min(Number.isFinite(rawCap) && rawCap > 0 ? rawCap : MAX_FETCH_BYTES, MAX_FETCH_BYTES);
    // Never follow redirects natively: background.ts validates every hop with followSafely.
    const baseInit = { method, credentials: "include", headers: p.headers ?? {}, body: method === "GET" || method === "HEAD" ? undefined : p.body, redirect: "error" };
    // Objects handed to the page's fetch must live in the page compartment (cloneInto), else
    // "Permission denied to access property 'constructor'".
    const usePageFetch = Boolean(w.content?.fetch && w.cloneInto);
    let res: Response;
    if (usePageFetch) {
      const clonedInit = w.cloneInto(baseInit, window);
      const PageAC = w.content?.AbortController ?? w.wrappedJSObject?.AbortController;
      if (typeof PageAC === "function") {
        try {
          const pageAc = new PageAC();
          ac.signal.addEventListener("abort", () => { try { pageAc.abort(); } catch {} }, { once: true });
          clonedInit.signal = pageAc.signal;
        } catch {}
      } else {
        try { clonedInit.signal = ac.signal; } catch {}
      }
      res = await w.content.fetch(String(p.url), clonedInit);
    } else {
      res = await fetch(String(p.url), { ...baseInit, signal: ac.signal } as RequestInit);
    }
    if (ac.signal.aborted) {
      try { await res.body?.cancel(); } catch {}
      throw new Error("Cancelled");
    }
    const contentType = String(res.headers.get("content-type") ?? "");
    const cl = Number(res.headers.get("content-length"));
    if (p.skipBinary === true && !TEXT_MIME_RE.test(contentType)) {
      try { await res.body?.cancel(); } catch {}
      const bytes = Number.isFinite(cl) && cl >= 0 ? cl : 0;
      return { status: res.status, contentType, finalUrl: String(res.url), bytes, size: bytes, binarySkipped: true, text: "" };
    }
    let bytes: Uint8Array;
    let truncated = false;
    if (usePageFetch) {
      // Page-compartment ReadableStream may fail across Firefox compartments; fall back to
      // arrayBuffer() to keep binary bytes intact (never decode binary responses with res.text()).
      try {
        const r = await readStreamCapped(res, cap, ac.signal);
        bytes = r.bytes;
        truncated = r.truncated;
      } catch (e: any) {
        if (ac.signal.aborted) throw new Error("Cancelled");
        try {
          const ab = await res.arrayBuffer();
          if (ac.signal.aborted) throw new Error("Cancelled");
          const full = new Uint8Array(ab);
          if (full.length > cap) {
            bytes = full.subarray(0, cap);
            truncated = true;
          } else {
            bytes = full;
          }
        } catch (abErr: any) {
          if (ac.signal.aborted) throw new Error("Cancelled");
          if (!TEXT_MIME_RE.test(contentType)) throw abErr;
          const txt: string = await res.text();
          if (ac.signal.aborted) throw new Error("Cancelled");
          const enc = new TextEncoder().encode(txt);
          if (enc.length > cap) {
            bytes = enc.subarray(0, cap);
            truncated = true;
          } else {
            bytes = enc;
          }
        }
      }
    } else {
      const r = await readStreamCapped(res, cap, ac.signal);
      bytes = r.bytes;
      truncated = r.truncated;
    }
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
    return {
      status: res.status,
      contentType,
      finalUrl: String(res.url),
      size: bytes.length,
      ...(truncated ? { truncated: true } : {}),
      bodyBase64: btoa(bin),
    };
  } catch (e: any) {
    if (ac.signal.aborted) throw new Error("Cancelled");
    throw e;
  } finally {
    if (reqId) activeCancelables.delete(reqId);
  }
}

// Escape hatch: raw HTML when the a11y snapshot flattens away needed detail.
// Scope to a `ref` (just that element's subtree) to keep it cheap.
function doHtml(ref: number | undefined, stripNoise = true, up = 0, offset = 0, maxBytes = 50_000) {
  let el = (ref != null ? resolve(ref) : document.documentElement) as HTMLElement;
  for (let i = 0; i < up && el.parentElement; i++) el = el.parentElement; // climb to a container
  // Always a clone: sensitive fields (passwords, card numbers, CSC, OTP) are redacted first.
  const clone = el.cloneNode(true) as HTMLElement;
  if (stripNoise) clone.querySelectorAll("script,style,noscript,svg,link,template,iframe").forEach((n) => n.remove());
  const redactSensitive = (n: Element) => {
    if (!isSensitiveField(n)) return;
    if (n.hasAttribute("value")) n.setAttribute("value", "[redacted]");
    if (n instanceof HTMLInputElement || n instanceof HTMLTextAreaElement) {
      if (n.value) {
        n.value = "[redacted]";
        if (n instanceof HTMLInputElement && n.hasAttribute("value")) n.setAttribute("value", "[redacted]");
      }
    }
    if (n.tagName !== "SELECT" && n.textContent) {
      n.textContent = "[redacted]";
    }
  };
  redactSensitive(clone);
  for (const n of Array.from(clone.querySelectorAll("input, textarea, select, [autocomplete]"))) {
    redactSensitive(n);
  }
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
function doPress(key: string, ref?: number, confirm = false, watchSettle = false, settleMs?: number) {
  const el = ((ref != null ? resolveForAction(ref) : document.activeElement) as HTMLElement) ?? document.body;
  // Enter and Space activate things: the focused control, or the form the field is in.
  guardPress(el, key, confirm);
  if (watchSettle && settleMs !== 0) armSettleObserver(settleMs ?? 2000, true);
  el.focus?.();
  const code = keyCodeFor(key);
  const keyCode =
    key === "Enter" ? 13 : key === "Tab" ? 9 : key === "Escape" ? 27 :
    key === "ArrowUp" ? 38 : key === "ArrowDown" ? 40 : key === "ArrowLeft" ? 37 : key === "ArrowRight" ? 39 :
    key === "Backspace" ? 8 : (key === " " || key === "Space") ? 32 : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
  const init: KeyboardEventInit = { key: key === "Space" ? " " : key, code, keyCode, which: keyCode, bubbles: true, cancelable: true } as any;
  const downEv = new KeyboardEvent("keydown", init);
  el.dispatchEvent(downEv);
  let pressPrevented = false;
  if (key.length === 1 || key === "Space") {
    const pressEv = new KeyboardEvent("keypress", init);
    el.dispatchEvent(pressEv);
    pressPrevented = pressEv.defaultPrevented;
  }
  const prevented = downEv.defaultPrevented || pressPrevented;
  if (key === "Enter" && el instanceof HTMLInputElement && el.form && !prevented) {
    (el.form as any).requestSubmit?.();
  } else if (
    (key === "Enter" || key === " " || key === "Space") &&
    !prevented &&
    !isDisabledEl(el) &&
    el.matches('button, a[href], [role="button"]')
  ) {
    guardClick(el, confirm, "browser_press({ key, ref, confirm: true })");
    el.click();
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
function startPicker(reqId?: string): Promise<any> {
  return new Promise((resolve, reject) => {
    if (pickerActive) return resolve({ cancelled: true, error: "picker already active" });
    pickerActive = true;
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;z-index:2147483647;border:2px solid #2447e0;background:rgba(36,71,224,.12);pointer-events:none;border-radius:2px";
    const tip = document.createElement("div");
    tip.style.cssText = "position:fixed;z-index:2147483647;top:0;left:0;background:#0e1b2c;color:#fff;font:12px/1.4 ui-monospace,monospace;padding:4px 7px;border-radius:5px;pointer-events:none;max-width:92vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
    tip.textContent = "Browsteer: click an element to pick it, Esc to cancel";
    document.body.append(box, tip);
    let current: Element | null = null;
    let done = false;

    const teardown = () => {
      document.removeEventListener("mousemove", onMove, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
      box.remove(); tip.remove();
      pickerActive = false;
      if (reqId) activeCancelables.delete(reqId);
    };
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
      if (done) return;
      done = true;
      teardown();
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
    if (reqId) {
      activeCancelables.set(reqId, () => {
        if (done) return;
        done = true;
        teardown();
        reject(new Error("Cancelled"));
      });
    }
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
  _reqId?: string;
}

const NON_VISUAL_TEXT_PARENTS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

function collectShadowRootsFrom(node: Node, out: Set<ShadowRoot>, onNew?: (sr: ShadowRoot) => void): void {
  if (node.nodeType === Node.ELEMENT_NODE) {
    const sr = (node as Element).shadowRoot;
    if (sr && !out.has(sr)) {
      out.add(sr);
      onNew?.(sr);
      collectShadowRootsFrom(sr, out, onNew);
    }
  }
  if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
    return;
  }
  if (node.nodeType === Node.ELEMENT_NODE && (node as Element).childElementCount === 0) return;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
  let cur: Node | null = walker.nextNode();
  while (cur) {
    const sr = (cur as Element).shadowRoot;
    if (sr && !out.has(sr)) {
      out.add(sr);
      onNew?.(sr);
      collectShadowRootsFrom(sr, out, onNew);
    }
    cur = walker.nextNode();
  }
}

function queryInKnownShadows(selector: string, shadows: Set<ShadowRoot>): Element | null {
  const direct = document.querySelector(selector);
  if (direct) return direct;
  for (const sr of shadows) {
    if (!sr.host.isConnected) {
      shadows.delete(sr);
      continue;
    }
    const found = sr.querySelector(selector);
    if (found) return found;
  }
  return null;
}

function normSpace(s: string): string {
  return s.replace(/\s+/g, " ");
}

function hasVisibleTextInRoot(root: Node, needle: string, normNeedle: string): boolean {
  const raw = root.textContent ?? "";
  if (!raw.includes(needle) && !normSpace(raw).includes(normNeedle)) return false;

  // Fast path: match inside a single text node and check isVisible() on its parent element only.
  const textWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let tNode: Node | null = textWalker.nextNode();
  while (tNode) {
    const val = tNode.nodeValue;
    if (val) {
      const parent = tNode.parentElement;
      if (!parent || !NON_VISUAL_TEXT_PARENTS.has(parent.tagName)) {
        if (val.includes(needle) || normSpace(val).includes(normNeedle)) {
          if (!parent || isVisible(parent)) return true;
        }
      }
    }
    tNode = textWalker.nextNode();
  }

  // Fallback for text split across adjacent inline elements (e.g. <span>Order </span><b>done</b>):
  // traverse visible subtrees without triggering a full-document innerText layout flush.
  let acc = "";
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(n: Node): number {
        if (n.nodeType === Node.ELEMENT_NODE) {
          const el = n as Element;
          if (NON_VISUAL_TEXT_PARENTS.has(el.tagName) || !isVisible(el)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  let cur: Node | null = walker.nextNode();
  while (cur) {
    const val = cur.nodeValue;
    if (val) {
      acc += val;
      if (acc.includes(needle) || normSpace(acc).includes(normNeedle)) return true;
    }
    cur = walker.nextNode();
  }
  return false;
}

function doWaitFor(params: WaitForParams = {}) {
  const rawTimeout = Number(params?.timeoutMs ?? 10_000);
  const timeoutMs = Math.min(Math.max(Number.isFinite(rawTimeout) ? rawTimeout : 10_000, 100), 30_000);
  const reqId = typeof params?._reqId === "string" && params._reqId ? params._reqId : null;

  const hasText = typeof params?.text === "string" && params.text.length > 0;
  const hasTextGone = typeof params?.textGone === "string" && params.textGone.length > 0;
  const hasSelector = typeof params?.selector === "string" && params.selector.length > 0;
  const hasSelectorGone = typeof params?.selectorGone === "string" && params.selectorGone.length > 0;
  const hasEnabled = params?.enabled != null && params.enabled !== "";
  const hasUrlIncludes = typeof params?.urlIncludes === "string" && params.urlIncludes.length > 0;

  if (!hasText && !hasTextGone && !hasSelector && !hasSelectorGone && !hasEnabled && !hasUrlIncludes) {
    return { matched: true, waitedMs: 0, url: location.href, title: document.title };
  }

  const textNeedle = hasText ? params.text! : "";
  const textNorm = hasText ? normSpace(textNeedle) : "";
  const textGoneNeedle = hasTextGone ? params.textGone! : "";
  const textGoneNorm = hasTextGone ? normSpace(textGoneNeedle) : "";

  // Scan Shadow DOM roots ONCE at start; newly added roots are tracked incrementally from mutations.
  const knownShadows = new Set<ShadowRoot>();
  collectShadowRootsFrom(document, knownShadows);

  const hasVisibleInDoc = (needle: string, normNeedle: string): boolean => {
    const body = document.body;
    if (body && hasVisibleTextInRoot(body, needle, normNeedle)) return true;
    for (const sr of knownShadows) {
      if (!sr.host.isConnected) {
        knownShadows.delete(sr);
        continue;
      }
      if (isVisible(sr.host) && hasVisibleTextInRoot(sr, needle, normNeedle)) return true;
    }
    return false;
  };

  const unmet = (): string[] => {
    const pending: string[] = [];
    if (hasText && !hasVisibleInDoc(textNeedle, textNorm)) {
      pending.push(`text "${params.text}"`);
    }
    if (hasTextGone && hasVisibleInDoc(textGoneNeedle, textGoneNorm)) {
      pending.push(`textGone "${params.textGone}"`);
    }
    if (hasSelector && !queryInKnownShadows(params.selector!, knownShadows)) pending.push(`selector "${params.selector}"`);
    if (hasSelectorGone && queryInKnownShadows(params.selectorGone!, knownShadows)) pending.push(`selectorGone "${params.selectorGone}"`);
    if (hasEnabled) {
      const el = typeof params.enabled === "number"
        ? getRef(params.enabled)
        : queryInKnownShadows(String(params.enabled), knownShadows);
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

    const obsOpts: MutationObserverInit = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      ...(hasSelector || hasSelectorGone || typeof params.enabled === "string"
        ? {}
        : { attributeFilter: ["disabled", "aria-disabled", "class", "style", "hidden"] }),
    };

    const observeShadow = (sr: ShadowRoot) => {
      if (!observer) return;
      try { observer.observe(sr, obsOpts); } catch {}
    };

    const cleanup = () => {
      if (observer) { observer.disconnect(); observer = null; }
      window.removeEventListener("popstate", check);
      window.removeEventListener("hashchange", check);
      if (debounceTimer != null) { clearTimeout(debounceTimer); debounceTimer = null; }
      if (timer != null) { clearTimeout(timer); timer = null; }
      if (reqId) activeCancelables.delete(reqId);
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

    const scheduleCheck = (records: MutationRecord[]) => {
      if (done) return;
      for (const rec of records) {
        if (rec.type === "childList") {
          for (const added of Array.from(rec.addedNodes)) {
            collectShadowRootsFrom(added, knownShadows, observeShadow);
          }
          if (rec.removedNodes.length > 0 && knownShadows.size > 0) {
            for (const sr of knownShadows) {
              if (!sr.host.isConnected) knownShadows.delete(sr);
            }
          }
        }
      }
      const elapsed = Date.now() - lastCheck;
      if (elapsed >= 40) {
        check();
      } else if (debounceTimer == null) {
        debounceTimer = setTimeout(check, 40 - elapsed);
      }
    };

    if (reqId) {
      activeCancelables.set(reqId, () => {
        if (done) return;
        done = true;
        cleanup();
        rejectPromise(new Error("Cancelled"));
      });
    }

    observer = new MutationObserver(scheduleCheck);
    observer.observe(document.documentElement ?? document, obsOpts);
    for (const sr of knownShadows) observeShadow(sr);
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
      const el = resolveForAction(step.ref!);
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

async function doBatch(params: { steps?: BatchStep[]; continueOnError?: boolean } = {}) {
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
    // Yield a microtask between steps so React/Vue state flushes before subsequent read/click steps.
    if (i + 1 < steps.length) await Promise.resolve();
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
    case "type": { const el = resolveForAction(params.ref); return { url: location.href, el: about(el), ...typeInto(el, String(params.value ?? ""), { commit: !!params.commit }) }; }
    case "dialogs": return { url: location.href, policy: setDialogPolicy({ confirm: params?.confirm, prompt: params?.prompt }), seen: drainDialogs() };
    case "pulse": return pulse();
    case "armSettle": armSettleObserver(params?.maxWaitMs ?? params?.settleMs ?? 2000, params?.emitPing !== false); return { armed: true };
    case "disarmSettle": disarmSettleObserver(); return { armed: false };
    case "fill": return doFill(params.ref, params.value);
    case "select": return doSelect(params.ref, params.value, params?.watchSettle === true, params?.settleMs);
    case "upload": return doUpload(params.ref, params.files);
    case "options": return doOptions(params.ref);
    case "read": return doRead(params.ref);
    case "html": return doHtml(params.ref, params.clean ?? true, params.up ?? 0, params.offset ?? 0, params.maxBytes ?? 50_000);
    case "press": return doPress(params.key, params.ref, params.confirm === true, params?.watchSettle === true, params?.settleMs);
    case "waitFor": return doWaitFor(params);
    case "batch": return doBatch(params);
    case "pick": return startPicker(typeof params?._reqId === "string" ? params._reqId : undefined); // returns a Promise (waits for the user)
    case "pageFetch": return pageFetch(params);
    default: throw new Error(`Unknown op '${op}'`);
  }
}

// Re-exported so the bundle keeps the symbol even if a future op needs it.
void isVisible;

const REF_EPOCH_OPS = new Set([
  "click", "fill", "type", "select", "read", "options", "upload", "batch",
  "press", "href", "links", "form", "scan", "html", "waitFor",
]);

function targetsRef(params: any): boolean {
  if (!params || typeof params !== "object") return false;
  if (params.ref != null || params.scope != null || typeof params.enabled === "number") return true;
  if (Array.isArray(params.steps) && params.steps.some((s: any) => s?.ref != null || s?.fillForm)) return true;
  return false;
}

ext.runtime.onMessage.addListener(
  (msg: any, _sender: unknown, sendResponse: (r: unknown) => void) => {
    if (!msg || typeof msg.op !== "string") return false; // not for us (e.g. popup msgs)
    // Only the background relays ops; a message from anywhere else is not one.
    if ((_sender as any)?.id !== ext.runtime.id || (_sender as any)?.tab) return false;
    if (msg.op === "cancel") {
      const cancelId = String(msg.cancelId ?? msg.params?.cancelId ?? "");
      const fn = activeCancelables.get(cancelId);
      if (fn) {
        activeCancelables.delete(cancelId);
        try { fn(); } catch {}
      }
      sendResponse({ ok: true, result: { cancelled: Boolean(fn) } });
      return false;
    }
    // The background checked this tab's site a moment ago; if the page has since
    // moved to another host, that check no longer describes it.
    const expect = msg.params?.expectHost;
    const normExpect = typeof expect === "string" ? expect.toLowerCase().replace(/\.+$/, "") : null;
    const normLoc = location.hostname.toLowerCase().replace(/\.+$/, "");
    if (normExpect !== null && normExpect !== normLoc) {
      sendResponse({ ok: false, error: `The tab moved to ${location.hostname} while this request was on its way, so nothing was done. Take a new browser_snapshot.` });
      return false;
    }
    // Reject stale refs from a previous document epoch before touching the DOM.
    if (
      REF_EPOCH_OPS.has(msg.op) &&
      typeof msg.params?.expectEpoch === "string" &&
      msg.params.expectEpoch.length > 0 &&
      targetsRef(msg.params)
    ) {
      if (docEpoch(document) !== msg.params.expectEpoch) {
        sendResponse({ ok: false, error: "Stale ref from previous page (document changed). Re-snapshot first." });
        return false;
      }
    }
    if (msg.op !== "pick" && msg.op !== "pulse" && msg.op !== "armSettle" && msg.op !== "disarmSettle") { working(); touchDialogs(); }
    // handleOp may return a value or a Promise (pick waits for a click) — await both.
    Promise.resolve()
      .then(() => handleOp(msg.op, msg.params))
      .then((result) => {
        // alert() text raised by this op (or since the last one) rides back with any reply.
        const seen = msg.op === "dialogs" ? [] : drainDialogs();
        if (seen.length && result && typeof result === "object") (result as any)._dialogs = seen;
        sendResponse({ ok: true, result });
      })
      .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e), ...(e?.name === "TypeError" ? { errorName: "TypeError" } : {}) }));
    return true; // async response
  }
);

try { Promise.resolve(ext.runtime.sendMessage({ type: "contentReady", url: location.href })).catch(() => {}); } catch {}
