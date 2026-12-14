// Snapshot core — pure DOM-in / string-out. No `browser.*` here on purpose, so
// `bun test` can drive it under happy-dom (see test/snapshot.test.ts).
//
// THE BIG IDEA: instead of shipping raw HTML, we reduce the page to its
// *accessibility* essence — the same semantic model a screen reader consumes:
//   • role         (button / textbox / link / heading / listitem / row / ...)
//   • accessible name (computed via a pragmatic subset of the ARIA accname algo)
//   • state        (expanded / selected / checked / current / disabled / value)
//
// On top of that, three structural passes cut the tokens that survive the a11y
// reduction but carry no information (see COLLAPSE / DEDUP / CHROME below).
// Every pass is reported in the result so the caller can audit what was hidden,
// and all three are switched off by `raw`.

// ── Ref table ────────────────────────────────────────────────────────────────
// Stable monotonic lifetime refs per Document: within a Document, each Element
// keeps its first-assigned ref across consecutive snapshots/form reports/scans,
// and a ref ID is NEVER reassigned to a different element after DOM mutations.
// refToEl holds WeakRef<Element> so detached SPA subtrees are never pinned in memory.
type RefSlot = WeakRef<Element> | Element;
type DocSlot = WeakRef<Document> | Document;
const HAS_WEAK_REF = typeof WeakRef === "function";

function wrapRef(el: Element): RefSlot {
  return HAS_WEAK_REF ? new WeakRef(el) : el;
}

function unwrapRef(slot: RefSlot | undefined): Element | undefined {
  if (!slot) return undefined;
  return HAS_WEAK_REF ? (slot as WeakRef<Element>).deref() : (slot as Element);
}

function makeEpoch(): string {
  return (Math.random().toString(36) + "000000").slice(2, 8);
}

interface DocRefState {
  epoch: string;
  next: number;
  elToRef: WeakMap<Element, number>;
  refToEl: Map<number, RefSlot>;
}

const docRefs = new WeakMap<Document, DocRefState>();
let activeDocSlot: DocSlot | null = null;

function getActiveDoc(): Document | null {
  if (!activeDocSlot) return null;
  const d = HAS_WEAK_REF ? (activeDocSlot as WeakRef<Document>).deref() : (activeDocSlot as Document);
  if (!d) activeDocSlot = null;
  return d ?? null;
}

function setActiveDoc(doc: Document): void {
  if (getActiveDoc() !== doc) {
    activeDocSlot = HAS_WEAK_REF ? new WeakRef(doc) : doc;
  }
}

function pruneRefs(state: DocRefState): void {
  if (state.refToEl.size > 5000) {
    for (const [id, slot] of state.refToEl) {
      const el = unwrapRef(slot);
      if (!el || !el.isConnected) state.refToEl.delete(id);
    }
  }
}

function ensureDocState(doc: Document): DocRefState {
  let state = docRefs.get(doc);
  if (!state) {
    state = { epoch: makeEpoch(), next: 1, elToRef: new WeakMap(), refToEl: new Map() };
    docRefs.set(doc, state);
  }
  return state;
}

function refStateFor(doc: Document): DocRefState {
  const state = ensureDocState(doc);
  setActiveDoc(doc);
  pruneRefs(state);
  return state;
}

function assignRefIn(state: DocRefState, el: Element): number {
  const existing = state.elToRef.get(el);
  if (existing !== undefined) {
    state.refToEl.set(existing, wrapRef(el));
    return existing;
  }
  const id = state.next++;
  state.elToRef.set(el, id);
  state.refToEl.set(id, wrapRef(el));
  return id;
}

/** Return the stable per-Document epoch identifier (created once per Document). */
export function docEpoch(doc?: Document): string {
  const target = doc ?? getActiveDoc() ?? (typeof document !== "undefined" ? document : null);
  return target ? ensureDocState(target).epoch : "";
}

/** Return the stable lifetime ref for `el`, assigning a new monotonic ID if unseen. */
export function assignRef(el: Element): number {
  const doc = el.ownerDocument;
  return assignRefIn(refStateFor(doc), el);
}

/** Resolve a lifetime ref to a live connected Element, or `null` if stale/detached. */
export function resolveRef(ref: number, doc?: Document): Element | null {
  const targetDoc = doc ?? getActiveDoc();
  if (!targetDoc) return null;
  const state = docRefs.get(targetDoc);
  if (!state) return null;
  const slot = state.refToEl.get(ref);
  if (!slot) return null;
  const el = unwrapRef(slot);
  if (!el || !el.isConnected) {
    state.refToEl.delete(ref);
    return null;
  }
  return el;
}

export function getRef(ref: number, doc?: Document): Element | undefined {
  return resolveRef(ref, doc) ?? undefined;
}

// ── Roles ────────────────────────────────────────────────────────────────────
const IMPLICIT_ROLE: Record<string, string> = {
  A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox",
  NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo",
  ASIDE: "complementary", FORM: "form", SECTION: "region", ARTICLE: "article",
  H1: "heading", H2: "heading", H3: "heading", H4: "heading", H5: "heading", H6: "heading",
  UL: "list", OL: "list", LI: "listitem",
  TABLE: "table", TR: "row", TD: "cell", TH: "columnheader", IMG: "img",
};

export function roleOf(el: Element): string {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit.trim().split(/\s+/)[0];
  if (el.tagName === "INPUT") {
    const t = (el as HTMLInputElement).type;
    if (t === "checkbox") return "checkbox";
    if (t === "radio") return "radio";
    if (t === "button" || t === "submit" || t === "reset") return "button";
    if (t === "search") return "searchbox";
    if (t === "range") return "slider";
    if (t === "hidden") return "";
    return "textbox";
  }
  return IMPLICIT_ROLE[el.tagName] ?? "";
}

const INTERACTIVE_ROLES = new Set([
  "link", "button", "textbox", "searchbox", "combobox", "checkbox", "radio",
  "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "slider",
  "switch", "spinbutton",
]);
const STRUCTURAL_ROLES = new Set([
  "heading", "listitem", "row", "cell", "columnheader", "rowheader",
  "article", "region", "main", "navigation", "search", "form", "list",
  "table", "dialog", "alert", "status",
]);

// Roles whose accessible name already captures their text content, so we don't
// descend into their children.
const NAME_IS_CONTENT = new Set([
  "button", "link", "heading", "tab", "option", "menuitem", "checkbox", "radio", "switch",
]);

const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "PATH", "HEAD", "META", "LINK",
]);

// ── CHROME: universal, site-agnostic noise ───────────────────────────────────
// Only structurally unambiguous things go here — landmark footers, the Google
// Maps widget (a dozen refs of zoom/Pegman/"Kartendaten" on every listing page),
// and consent-manager containers addressed by their own well-known ids. No fuzzy
// class matching: a false positive here silently hides real content, which is the
// one failure mode that costs an agent a wrong answer rather than a few tokens.
const CHROME_SELECTORS = [
  "footer", "[role=contentinfo]",
  ".gm-style", ".gmnoprint", ".gm-svpc",
  "#onetrust-consent-sdk", "#usercentrics-root", ".cc-window",
  '[id^="sp_message_container"]', "#CybotCookiebotDialog",
];
const CHROME_SEL = CHROME_SELECTORS.join(",");

const COLLAPSE_MIN = 5;      // shortest run of look-alike siblings worth collapsing
const DEDUP_MIN_LINES = 3;   // smallest repeated subtree worth replacing with a marker

// A collapsed range is only honest if the reader can still tell what each member
// is from the summary line — true for "Weiter 1…Weiter 31", false for a run of
// search-result cards whose names differ in price and mileage. Digit-normalising
// alone is not enough: every listing digit-normalises to the same skeleton, so
// cap the name length (index-labelled controls are short, result cards are not)
// and never fold links, whose href carries information the summary would drop.
const COLLAPSE_MAX_NAME = 30;

// ── Accessible name (pragmatic ARIA accname subset, à la axe-core/Playwright) ──
export function clean(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

function buildLabelMap(scope: ParentNode): Map<string, HTMLLabelElement> {
  const map = new Map<string, HTMLLabelElement>();
  for (const lbl of Array.from(scope.querySelectorAll("label[for]"))) {
    const f = lbl.getAttribute("for");
    if (f && !map.has(f)) map.set(f, lbl as HTMLLabelElement);
  }
  return map;
}

export function accessibleName(el: Element, labelMap?: Map<string, HTMLLabelElement>): string {
  // Ids and label[for] resolve inside the element's own tree — a shadow root
  // when the control lives in a web component.
  const root = el.getRootNode() as Document;
  const doc = typeof root.getElementById === "function" ? root : el.ownerDocument;
  // 1. aria-labelledby → concatenated text of referenced nodes
  const labelledby = el.getAttribute("aria-labelledby");
  if (labelledby) {
    const txt = labelledby
      .split(/\s+/)
      .map((id) => clean(doc.getElementById(id)?.textContent))
      .filter(Boolean)
      .join(" ");
    if (txt) return txt;
  }
  // 2. aria-label
  const label = clean(el.getAttribute("aria-label"));
  if (label) return label;
  // 3. form controls: associated <label>, then placeholder
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    const ctl = el as HTMLInputElement;
    if (tag === "INPUT" && /^(submit|button|reset)$/.test(ctl.type) && ctl.value) return ctl.value;
    if (ctl.id) {
      const forLabel = labelMap
        ? labelMap.get(ctl.id)
        : doc.querySelector(`label[for="${cssEscape(ctl.id)}"]`);
      const t = clean(forLabel?.textContent);
      if (t) return t;
    }
    const wrap = clean(el.closest("label")?.textContent);
    if (wrap) return wrap;
    const ph = clean(ctl.placeholder);
    if (ph) return ph;
    // Last resort for unlabelled controls: name/id. Sites like autoplius use
    // descriptive names (make_date_from, price_to) that tell the agent exactly
    // what the control is — essential for driving forms.
    const attr = clean(el.getAttribute("name") || ctl.id);
    if (attr) return attr;
  }
  // 4. images
  if (tag === "IMG") {
    const alt = clean((el as HTMLImageElement).alt);
    if (alt) return alt;
  }
  // 5. title attribute
  const title = clean(el.getAttribute("title"));
  if (title) return title;
  // 6. buttons/links/headings: their own visible text (capped)
  const role = roleOf(el);
  if (role === "button" || role === "link" || role === "heading" || role === "option" || role === "tab") {
    const text = clean(el.textContent).slice(0, 120);
    if (text) return text;
    // Image-only controls have NO text, so the walk above yields "" and every
    // icon button / figure link on the page prints as an indistinguishable
    // `[18] link`. The real accname algorithm recurses into children, where an
    // <img> contributes its alt and an inline <svg> its <title>; do the same.
    return descendantLabel(el);
  }
  return "";
}

// The label an image-only control borrows from its contents, in accname order.
function descendantLabel(el: Element): string {
  for (const child of el.querySelectorAll("img, svg, [aria-label]")) {
    let n = "";
    if (child.tagName === "IMG") {
      n = clean((child as HTMLImageElement).alt) || clean(child.getAttribute("title"));
    } else if (child.tagName.toLowerCase() === "svg") {
      n = clean(child.getAttribute("aria-label")) || clean(child.querySelector("title")?.textContent);
    } else {
      n = clean(child.getAttribute("aria-label"));
    }
    if (n) return n.slice(0, 120);
  }
  return "";
}

function cssEscape(s: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

// ── State (compact) ──────────────────────────────────────────────────────────
const SENSITIVE_AUTOCOMPLETE = /(?:^|\s)(?:cc-number|cc-csc|cc-exp(?:-(?:month|year))?|one-time-code|current-password|new-password)(?:\s|$)/i;

function isSensitiveField(el: Element): boolean {
  if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "password") return true;
  const ac = el.getAttribute("autocomplete");
  return !!ac && SENSITIVE_AUTOCOMPLETE.test(ac);
}

export function stateOf(el: Element): string {
  const parts: string[] = [];
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    const ctl = el as HTMLInputElement;
    const isBtn = tag === "INPUT" && /^(submit|button|reset)$/.test(ctl.type);
    const isCheck = tag === "INPUT" && (ctl.type === "checkbox" || ctl.type === "radio");
    const v = clean(ctl.value);
    // A checkbox's value is "on" whether or not it is ticked — printing it reads
    // like a state (ANA signup, 2026-10). Only the live `checked` property counts.
    // Passwords and sensitive autocomplete fields (card numbers, CSC, OTP) are
    // never emitted verbatim; that they are filled is all a caller needs.
    if (isSensitiveField(el)) { if (ctl.value) parts.push(`="••••" (${ctl.value.length} chars, hidden)`); }
    else if (v && !isBtn && !(isCheck && v === "on")) parts.push(`=${JSON.stringify(v.slice(0, 80))}`);
    if (isCheck && ctl.checked) parts.push("*checked");
    if (ctl.disabled) parts.push("*disabled");
  }
  for (const a of ["aria-expanded", "aria-selected", "aria-checked", "aria-current"]) {
    const v = el.getAttribute(a);
    if (a === "aria-checked" && parts.includes("*checked")) continue;
    if (v && v !== "false") parts.push(`*${a.replace("aria-", "")}${v === "true" ? "" : "=" + v}`);
  }
  return parts.length ? " " + parts.join(" ") : "";
}

// ── Pointer-only controls ────────────────────────────────────────────────────
// Framework widgets often make a bare <img>, <td> or <div> clickable with an
// addEventListener the content script cannot see (usjticketing.com's Element
// Plus calendar, 2026-10: month arrows are <img>, day cells are <td>; neither
// had a role, so the date picker had no refs at all). The one signal the page
// does expose is `cursor: pointer`. Only the element where the pointer *starts*
// counts (cursor is inherited, so its children say pointer too), and a wrapper
// that already contains real controls stays a wrapper — a clickable card must
// not swallow the links inside it.
export const REAL_CONTROL_SEL =
  "a[href], button, input, select, textarea, [role=button], [role=link], [role=checkbox], [role=radio], [role=tab], [role=option], [role=menuitem]";

const REAL_CONTROL_ATTR_ROLES = new Set([
  "button", "link", "checkbox", "radio", "tab", "option", "menuitem",
]);

function isRealControl(el: Element): boolean {
  const tag = el.tagName;
  if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true;
  if (tag === "A" && el.hasAttribute("href")) return true;
  const r = el.getAttribute("role");
  return !!r && REAL_CONTROL_ATTR_ROLES.has(r);
}

export function cursorOf(el: Element | null): string {
  const win = el?.ownerDocument?.defaultView;
  if (!el || !win) return "";
  try { return win.getComputedStyle(el).cursor; } catch { return ""; }
}

// Many kits only set the pointer on hover (Element Plus: `.el-calendar-day:hover
// { cursor: pointer }`), so at snapshot time the computed cursor is "auto" for
// every day except the one under the mouse. Read the stylesheets once per
// Document (re-parsed whenever `doc.styleSheets.length` OR total `cssRules.length`
// changes) for `:hover` rules that set a pointer and test the selector without `:hover`.
// Cross-origin sheets refuse cssRules and are skipped.
let hoverPointerSels: string[] = [];
const hoverRulesCache = new WeakMap<
  Document,
  { sheetCount: number; ruleCount: number; selectors: string[]; combined: string }
>();

function countSheetRules(doc: Document): { sheetCount: number; ruleCount: number } {
  const sheets = doc.styleSheets;
  const sheetCount = sheets?.length ?? 0;
  let ruleCount = 0;
  for (let i = 0; i < sheetCount; i++) {
    try {
      ruleCount += (sheets[i] as CSSStyleSheet).cssRules?.length ?? 0;
    } catch {
      /* cross-origin SecurityError */
    }
  }
  return { sheetCount, ruleCount };
}

function getHoverPointerRules(doc: Document): { selectors: string[]; combined: string } {
  const { sheetCount, ruleCount } = countSheetRules(doc);
  const cached = hoverRulesCache.get(doc);
  if (cached && cached.sheetCount === sheetCount && cached.ruleCount === ruleCount) return cached;
  const selectors = collectHoverPointer(doc);
  const entry = { sheetCount, ruleCount, selectors, combined: selectors.join(",") };
  hoverRulesCache.set(doc, entry);
  return entry;
}

/** Re-read the `:hover { cursor: pointer }` rules (snapshot and scan both call it). */
export function refreshPointerRules(doc: Document): void {
  hoverPointerSels = getHoverPointerRules(doc).selectors;
}

function collectHoverPointer(doc: Document): string[] {
  const out: string[] = [];
  const visit = (rules: CSSRuleList | undefined) => {
    for (const rule of Array.from(rules ?? [])) {
      const r = rule as CSSStyleRule & { cssRules?: CSSRuleList };
      if (r.selectorText && r.style?.cursor === "pointer" && r.selectorText.includes(":hover")) {
        for (const part of r.selectorText.split(",")) {
          if (!part.includes(":hover")) continue;
          const sel = part.replace(/:hover/g, "").trim();
          if (sel && !/[>+~]$/.test(sel)) out.push(sel);
        }
      } else if (r.cssRules) visit(r.cssRules);              // @media / @supports / @layer
    }
  };
  for (const sheet of Array.from(doc.styleSheets ?? [])) {
    try { visit((sheet as CSSStyleSheet).cssRules); } catch { /* cross-origin */ }
  }
  return out;
}

export function hasPointer(el: Element | null): boolean {
  if (!el) return false;
  return cursorOf(el) === "pointer" || hoverPointerSels.some((sel) => safeMatches(el, sel));
}

export function isPointerClickable(el: Element): boolean {
  if (el.tagName === "BODY" || el.tagName === "HTML") return false;
  // A <label> normally just names its control, which already has a ref. Date
  // pickers often hide the radio and style the label as the day (teamLab Planets'
  // calendar, 2026-10: `<input type=radio hidden><label for>17</label>`), and then
  // the label is the only thing on screen to click.
  if (el.tagName === "LABEL") {
    const ctl = (el as HTMLLabelElement).control;
    if (!ctl || isVisible(ctl)) return false;
  }
  if (INTERACTIVE_ROLES.has(roleOf(el))) return false;
  if (!hasPointer(el) || hasPointer(el.parentElement)) return false;
  if (el.closest(REAL_CONTROL_SEL)) return false;      // inside a control we already ref
  return !el.querySelector(REAL_CONTROL_SEL);           // a wrapper around real controls
}

// A pointer-only control has no accessible name by definition; borrow its text,
// then an image's alt/title, then the image file's basename ("right_arrows").
export function pointerName(el: Element): string {
  // Text nodes joined with spaces: textContent glues block children together,
  // so a calendar day <p>15</p><p>9,400</p> would read "159,400".
  const parts: string[] = [];
  const tw = el.ownerDocument.createTreeWalker(el, 4 /* SHOW_TEXT */);
  for (let t = tw.nextNode(); t; t = tw.nextNode()) parts.push(t.textContent ?? "");
  const text = clean(parts.join(" ")).slice(0, 120);
  if (text) return text;
  const fromChildren = descendantLabel(el);
  if (fromChildren) return fromChildren;
  const img = el.tagName === "IMG" ? el : el.querySelector("img");
  const src = img?.getAttribute("src") ?? "";
  return src.split(/[?#]/)[0].split("/").pop()?.replace(/\.[a-z0-9]+$/i, "") ?? "";
}

// ── Visibility ───────────────────────────────────────────────────────────────
// A zero-size box means "invisible" only where a layout engine actually ran.
// Headless DOMs report 0×0 for every node, so probing <body> tells us whether
// the rect check is evidence or noise. Only cache `true` — never permanently
// cache `false`, so an initial 0×0 SPA mount doesn't poison later snapshots.
const layoutCache = new WeakMap<Document, boolean>();
function hasLayout(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  if (layoutCache.get(doc)) return true;
  const r = doc.body?.getBoundingClientRect?.();
  const has = !!r && (r.width > 0 || r.height > 0);
  if (has) layoutCache.set(doc, true);
  return has;
}

function parentOrHost(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  return root && "host" in root ? ((root as ShadowRoot).host ?? null) : null;
}

export function isVisible(el: Element): boolean {
  if (el.tagName === "SLOT") return true; // no box of its own; its assigned nodes are judged one by one
  // Cheap attribute walk catches aria-hidden="true" and [hidden] on self or any
  // ancestor (including headless DOMs where [hidden] lacks a UA display:none rule).
  for (let cur: Element | null = el; cur; cur = parentOrHost(cur)) {
    if (cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("hidden")) return false;
  }
  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  let checkedViaApi = false;
  if (typeof (el as any).checkVisibility === "function") {
    try {
      const vis = (el as any).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      if (typeof vis === "boolean") {
        checkedViaApi = true;
        if (!vis) return false;
      }
    } catch {
      // Fall through to ancestor computed-style walk.
    }
  }
  if (!checkedViaApi && win) {
    const selfStyle = win.getComputedStyle(el);
    if (
      selfStyle.display === "none" ||
      selfStyle.visibility === "hidden" ||
      selfStyle.visibility === "collapse" ||
      selfStyle.opacity === "0"
    ) {
      return false;
    }
    for (let cur = parentOrHost(el); cur; cur = parentOrHost(cur)) {
      const style = win.getComputedStyle(cur);
      if (style.display === "none" || style.opacity === "0") return false;
      if ((style.visibility === "hidden" || style.visibility === "collapse") && selfStyle.visibility !== "visible") {
        return false;
      }
    }
  }
  if (el.childElementCount === 0 && !el.shadowRoot && hasLayout(doc)) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
  }
  return true;
}

// ── Pruning filters ──────────────────────────────────────────────────────────
export interface Filter {
  name: string;
  match: string;        // URL glob, e.g. "godaddy.com/*/domainsearch/*"
  root?: string;        // CSS selector to start the walk at (keep only this subtree)
  drop?: string[];      // CSS selectors whose subtrees are removed
  dropText?: string[];  // regex/substring; matching text nodes are removed
  extract?: { item: string; fields: { name: string; sel?: string }[] };
}

function safeMatches(el: Element, sel: string): boolean {
  try { return el.matches(sel); } catch { return false; }
}

export function globToRegex(glob: string): RegExp {
  const norm = glob.replace(/^[a-z]+:\/\//i, "");
  let prefix: string;
  let body: string;
  if (norm.startsWith("*.")) {
    prefix = "^[^/]*\\.";
    body = norm.slice(2);
  } else if (norm.startsWith("*")) {
    prefix = "^";
    body = norm;
  } else {
    prefix = "^(?:[^/]+\\.)?";
    body = norm;
  }
  const esc = body.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  const suffix = !norm.includes("/") && !norm.endsWith("*") ? "(?=$|[/?#:])" : "";
  return new RegExp(prefix + esc + suffix);
}

/** Pick the filter whose URL glob matches; longest `match` wins. */
export function pickFilter(filters: Filter[], href: string): Filter | null {
  const u = href.replace(/^[a-z]+:\/\//i, "");
  let best: Filter | null = null;
  for (const f of filters) {
    if (f.match && globToRegex(f.match).test(u) && (!best || f.match.length > best.match.length)) best = f;
  }
  return best;
}

function textMatcher(pat: string): (t: string) => boolean {
  try { const re = new RegExp(pat, "i"); return (t) => re.test(t); }
  catch { const low = pat.toLowerCase(); return (t) => t.toLowerCase().includes(low); }
}

// ── URL factoring ────────────────────────────────────────────────────────────
// List pages produce hrefs that are near-identical apart from an id, e.g.
// /details.html?id=459621723&con=USED&…&refId=<same-for-the-whole-search>.
// Printing all of them costs hundreds of tokens for a handful of differing
// characters, so we hoist the shared head and tail into the legend once.
export function factorUrls(urls: string[]): { prefix: string; suffix: string; mids: string[] } {
  const real = urls.filter(Boolean);
  if (real.length < 2) return { prefix: "", suffix: "", mids: urls.slice() };

  let prefix = real[0];
  for (const u of real.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < u.length && prefix[i] === u[i]) i++;
    prefix = prefix.slice(0, i);
  }
  const rest = real.map((u) => u.slice(prefix.length));
  let suffix = rest[0];
  for (const r of rest.slice(1)) {
    let i = 0;
    while (i < suffix.length && i < r.length && suffix[suffix.length - 1 - i] === r[r.length - 1 - i]) i++;
    suffix = suffix.slice(suffix.length - i);
  }
  // Never let the head and tail overlap on the shortest member.
  const shortest = Math.min(...rest.map((r) => r.length));
  if (suffix.length > shortest) suffix = suffix.slice(suffix.length - shortest);
  // Not worth the legend line if it saves nothing.
  if (prefix.length + suffix.length < 12) return { prefix: "", suffix: "", mids: urls.slice() };

  const mids = urls.map((u) =>
    u ? u.slice(prefix.length, suffix.length ? u.length - suffix.length : undefined) : ""
  );
  return { prefix, suffix, mids };
}

export function absoluteHref(el: Element, baseHref: string): string {
  const a = el.tagName === "A" && el.hasAttribute("href") ? el : el.querySelector("a[href]");
  const raw = a?.getAttribute("href");
  if (!raw || raw.startsWith("#") || /^(javascript|mailto|tel):/i.test(raw)) return "";
  try { return new URL(raw, baseHref).href; } catch { return raw; }
}

// ── The tree ─────────────────────────────────────────────────────────────────
// The walk builds nodes rather than strings so the collapse/dedup passes can
// reason about structure, and so refs are numbered LAST — only visible lines get
// one, which keeps numbering dense after things are hidden.
interface TNode {
  kind: "el" | "text" | "collapsed" | "omitted";
  role?: string;
  name?: string;
  state?: string;
  text?: string;
  el?: Element;
  els?: Element[];      // collapsed run members, in document order
  interactive?: boolean;
  leafByName?: boolean; // name already encodes the content
  count?: number;       // collapsed run length / omitted line count
  firstName?: string;
  lastName?: string;
  children: TNode[];
}

export interface SnapshotResult {
  url: string;
  count: number;
  refs: number;
  epoch: string;
  tree: string;
  applied: string | null;
  rootApplied?: string | null;
  dropped: { subtrees: number; textLines: number };
  chrome: number;         // universal-chrome subtrees removed
  collapsed: number;      // lines saved by run collapsing
  deduped: number;        // lines saved by subtree dedup
  rootMissing?: boolean;
  extracted?: boolean;
  truncated?: boolean;
  totalChars?: number;
}

export interface SnapshotOpts {
  interactiveOnly?: boolean;
  filters?: Filter[];
  /** Universal chrome removal (footer/maps/consent). Default true. */
  chrome?: boolean;
  /** Collapse runs of look-alike siblings. Default true. */
  collapse?: boolean;
  /** Replace repeated identical subtrees with a marker. Default true. */
  dedup?: boolean;
  /** Maximum characters in rendered tree before truncating. Default 40_000. */
  maxChars?: number;
  /** When layout is live, skip leaf elements completely outside [0, innerHeight]. Default false. */
  viewportOnly?: boolean;
  /** Optional element to scope the snapshot to (overrides filter.root). */
  root?: Element;
}

/** Names that differ only by their numbers are "the same shape". */
function normName(name: string | undefined): string {
  return (name ?? "").replace(/\d+/g, "#");
}

// COLLAPSE — `[13-43] button "Weiter 1…31" ×31 collapsed`.
// Only childless siblings of the same role and same digit-normalised name, and
// only when their refs will end up contiguous, so a single range stays honest.
function collapseRuns(children: TNode[], stats: { collapsed: number }): TNode[] {
  const out: TNode[] = [];
  let i = 0;
  while (i < children.length) {
    const head = children[i];
    if (head.kind !== "el" || head.children.length || !head.interactive) { out.push(head); i++; continue; }
    let j = i + 1;
    if ((head.name ?? "").length > COLLAPSE_MAX_NAME || head.el!.hasAttribute("href")) {
      out.push(head); i++; continue;
    }
    while (
      j < children.length &&
      children[j].kind === "el" &&
      children[j].children.length === 0 &&
      children[j].interactive &&
      children[j].role === head.role &&
      (children[j].name ?? "").length <= COLLAPSE_MAX_NAME &&
      !children[j].el!.hasAttribute("href") &&
      normName(children[j].name) === normName(head.name)
    ) j++;
    const run = j - i;
    if (run >= COLLAPSE_MIN) {
      const members = children.slice(i, j);
      out.push({
        kind: "collapsed",
        role: head.role,
        els: members.map((m) => m.el!),
        count: run,
        firstName: head.name,
        lastName: members[run - 1].name,
        children: [],
      });
      stats.collapsed += run - 1; // one line stands in for the whole run
    } else {
      for (const m of children.slice(i, j)) out.push(m);
    }
    i = j;
  }
  for (const n of out) if (n.children.length) n.children = collapseRuns(n.children, stats);
  return out;
}

/** Interactive elements inside a subtree, document order — so an elided block
 *  keeps its refs and stays clickable instead of becoming a dead end. */
function interactiveEls(n: TNode, into: Element[] = []): Element[] {
  if (n.kind === "collapsed") into.push(...(n.els ?? []));
  else if (n.kind === "el" && n.interactive && n.el) into.push(n.el);
  for (const c of n.children) interactiveEls(c, into);
  return into;
}

// DEDUP — sites render the same block twice (autoplius ships its entire
// financing calculator top and bottom, verbatim). The second copy is paid for in
// full but adds nothing, so replace it with a one-line marker.
// Memoizes line counts and subtree shapes so dedup runs in O(N).
function dedupTree(root: TNode, stats: { deduped: number }): void {
  const shapeCache = new WeakMap<TNode, string>();
  const linesCache = new WeakMap<TNode, number>();

  const getLines = (n: TNode): number => {
    const cached = linesCache.get(n);
    if (cached !== undefined) return cached;
    let total = 1;
    for (const c of n.children) total += getLines(c);
    linesCache.set(n, total);
    return total;
  };

  const getShape = (n: TNode): string => {
    const cached = shapeCache.get(n);
    if (cached !== undefined) return cached;
    let s: string;
    if (n.kind === "text") s = `t:${n.text}`;
    else if (n.kind === "collapsed") s = `c:${n.role}:${normName(n.firstName)}:${n.count}`;
    else if (n.kind === "omitted") s = `o:${n.count}`;
    else {
      const self = `${n.role}|${n.name ?? ""}|${n.state ?? ""}`;
      s = n.children.length ? `${self}(${n.children.map(getShape).join(",")})` : self;
    }
    shapeCache.set(n, s);
    return s;
  };

  const seen = new Set<string>();
  const visit = (node: TNode) => {
    const kept: TNode[] = [];
    for (const child of node.children) {
      const lines = getLines(child);
      if (child.kind === "el" && lines >= DEDUP_MIN_LINES) {
        const shape = getShape(child);
        if (seen.has(shape)) {
          // Keep the refs: the copy is redundant to *read*, but its controls are
          // still real and may be the ones on screen. This also means a repeated
          // table stays reachable rather than vanishing behind the marker.
          kept.push({ kind: "omitted", count: lines, els: interactiveEls(child), children: [] });
          stats.deduped += lines - 1;
          continue;
        }
        seen.add(shape);
      }
      visit(child);
      kept.push(child);
    }
    node.children = kept;
  };
  visit(root);
}

// ── Serialisation + ref numbering ────────────────────────────────────────────
function escapeName(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatRefRanges(ids: number[]): string {
  const ranges: string[] = [];
  let start = ids[0], prev = ids[0];
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] === prev + 1) {
      prev = ids[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = ids[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(",");
}

function previewRefIds(state: DocRefState, els: Element[]): number[] {
  let next = state.next;
  const seen = new Map<Element, number>();
  return els.map((el) => {
    const existing = state.elToRef.get(el) ?? seen.get(el);
    if (existing !== undefined) return existing;
    const id = next++;
    seen.set(el, id);
    return id;
  });
}

function render(
  doc: Document,
  root: TNode,
  maxChars: number,
): { tree: string; count: number; truncated: boolean; state: DocRefState } {
  const state = refStateFor(doc);
  const limit = maxChars > 0 ? maxChars : Infinity;
  let count = 0;
  let charLen = 0;
  let truncated = false;
  const lines: string[] = [];

  const fits = (line: string): number => (lines.length === 0 ? line.length : charLen + 1 + line.length);

  const emit = (n: TNode, depth: number): boolean => {
    if (truncated) return false;
    const pad = "  ".repeat(depth);
    if (n.kind === "text") {
      const line = `${pad}${JSON.stringify(n.text)}`;
      const nextLen = fits(line);
      if (nextLen > limit) {
        if (lines.length === 0) {
          lines.push(line.slice(0, limit));
          charLen = limit;
        }
        truncated = true;
        return false;
      }
      lines.push(line);
      charLen = nextLen;
      return true;
    }
    if (n.kind === "omitted") {
      const els = n.els ?? [];
      let span = "";
      if (els.length) {
        const ids = previewRefIds(state, els);
        span = ids.length === 1
          ? `, ref [${ids[0]}]`
          : `, refs [${formatRefRanges(ids)}] still clickable`;
      }
      const line = `${pad}↩ identical to an earlier block (${n.count} lines omitted${span})`;
      const nextLen = fits(line);
      if (nextLen > limit) {
        if (lines.length === 0) {
          lines.push(line.slice(0, limit));
          charLen = limit;
        }
        truncated = true;
        return false;
      }
      if (els.length) {
        for (const el of els) assignRefIn(state, el);
        count += els.length;
      }
      lines.push(line);
      charLen = nextLen;
      return true;
    }
    if (n.kind === "collapsed") {
      const els = n.els!;
      const ids = previewRefIds(state, els);
      const range = formatRefRanges(ids);
      const span = n.firstName && n.lastName && n.firstName !== n.lastName
        ? ` "${escapeName(n.firstName)}…${escapeName(n.lastName)}"`
        : n.firstName ? ` "${escapeName(n.firstName)}"` : "";
      const line = `${pad}[${range}] ${n.role}${span} ×${n.count} collapsed`;
      const nextLen = fits(line);
      if (nextLen > limit) {
        if (lines.length === 0) {
          lines.push(line.slice(0, limit));
          charLen = limit;
        }
        truncated = true;
        return false;
      }
      for (const el of els) assignRefIn(state, el);
      count += els.length;
      lines.push(line);
      charLen = nextLen;
      return true;
    }
    let line = pad;
    let previewId: number | null = null;
    if (n.interactive) {
      previewId = state.elToRef.get(n.el!) ?? state.next;
      line += `[${previewId}] `;
    }
    line += (n.role || n.el!.tagName.toLowerCase()) + (n.name ? ` "${escapeName(n.name)}"` : "") + (n.state ?? "");
    const nextLen = fits(line);
    if (nextLen > limit) {
      if (lines.length === 0) {
        const sliced = line.slice(0, limit);
        lines.push(sliced);
        charLen = sliced.length;
        if (n.interactive && previewId !== null && sliced.includes(`[${previewId}] `)) {
          assignRefIn(state, n.el!);
          count++;
        }
      }
      truncated = true;
      return false;
    }
    if (n.interactive) {
      assignRefIn(state, n.el!);
      count++;
    }
    lines.push(line);
    charLen = nextLen;
    for (const c of n.children) {
      if (!emit(c, depth + 1)) return false;
    }
    return true;
  };

  for (const c of root.children) {
    if (!emit(c, 0)) break;
  }
  return { tree: lines.join("\n"), count, truncated, state };
}

const DEFAULT_MAX_CHARS = 40_000;

function withTruncationNotice(body: string): string {
  return `${body}\n⚠ truncated at ${body.length} chars — scope with ref, pass viewportOnly:true, or save a filter`;
}

// ── Extraction mode ──────────────────────────────────────────────────────────
// One positional row per item, fields read from DOM nodes: `[id] v1;v2;…` with a
// leading legend. Items keep refs so click still works, and each row carries its
// href (factored) so following a result needs no extra round-trip.
function extractRows(
  doc: Document,
  filter: Filter,
  root: ParentNode,
  baseHref: string,
  maxChars: number,
): { tree: string; count: number; truncated: boolean; state: DocRefState } {
  const ex = filter.extract!;
  const items = Array.from(root.querySelectorAll(ex.item)).filter((el) => isVisible(el));
  const state = refStateFor(doc);
  if (items.length === 0) return { tree: "", count: 0, truncated: false, state };

  const hrefs = items.map((el) => absoluteHref(el, baseHref));
  const anyHref = hrefs.some(Boolean);
  const { prefix, suffix, mids } = anyHref ? factorUrls(hrefs) : { prefix: "", suffix: "", mids: hrefs };

  const names = ex.fields.map((f) => f.name);
  if (anyHref) names.push("url");
  let legend = `# ${filter.name} | ${items.length} items | id;${names.join(";")}`;
  if (anyHref && (prefix || suffix)) {
    legend += `\n# url = ${JSON.stringify(prefix)} + <url> + ${JSON.stringify(suffix)}`;
  }

  const limit = maxChars > 0 ? maxChars : Infinity;
  const lines = [legend];
  let charLen = legend.length;
  let count = 0;
  let truncated = false;

  if (charLen > limit) {
    return { tree: withTruncationNotice(legend.slice(0, limit)), count: 0, truncated: true, state };
  }

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const previewId = state.elToRef.get(item) ?? state.next;
    const vals = ex.fields.map((f) => {
      const el = f.sel ? item.querySelector(f.sel) : item;
      return clean(el?.textContent).replace(/;/g, ","); // guard the delimiter
    });
    const all = anyHref ? [...vals, mids[idx] ?? ""] : vals;
    const rowLine = `[${previewId}] ${all.join(";")}`;
    const nextLen = charLen + 1 + rowLine.length;
    if (nextLen > limit) {
      truncated = true;
      break;
    }
    assignRefIn(state, item);
    lines.push(rowLine);
    charLen = nextLen;
    count++;
  }
  const body = lines.join("\n");
  return { tree: truncated ? withTruncationNotice(body) : body, count, truncated, state };
}

// ── Shadow DOM ───────────────────────────────────────────────────────────────
// What is on screen for a host with an open shadow root is its shadow tree, with
// the light children shown only where a <slot> places them. Walking childNodes
// alone made every web-component control (<gds-input>, <sl-button>…) invisible.
// Closed roots stay closed — no API reaches them.
function renderedChildren(node: Node): ArrayLike<Node> {
  const el = node as Element;
  if (el.shadowRoot) return el.shadowRoot.childNodes;
  if (el.tagName === "SLOT") {
    const assigned = (el as HTMLSlotElement).assignedNodes?.({ flatten: true });
    if (assigned && assigned.length) return assigned;
  }
  return node.childNodes;
}

function addQueryMatches(scope: ParentNode, selectors: string[], combined: string, into: Set<Element>): void {
  if (!selectors.length) return;
  try {
    for (const el of scope.querySelectorAll(combined)) into.add(el);
    return;
  } catch {
    for (const s of selectors) {
      try {
        for (const el of scope.querySelectorAll(s)) into.add(el);
      } catch { /* ignore invalid selector */ }
    }
  }
}

// ── Entry point ──────────────────────────────────────────────────────────────
export function snapshot(doc: Document, opts: SnapshotOpts = {}): SnapshotResult {
  const interactiveOnly = !!opts.interactiveOnly;
  const useChrome = opts.chrome !== false;
  const useCollapse = opts.collapse !== false;
  const useDedup = opts.dedup !== false;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const win = doc.defaultView;
  const baseHref = win?.location?.href ?? doc.baseURI ?? "";
  const { selectors: hoverSels, combined: hoverCombined } = getHoverPointerRules(doc);
  hoverPointerSels = hoverSels;

  const filter = pickFilter(opts.filters ?? [], baseHref);
  const dropSel = filter?.drop ?? [];
  const dropCombined = dropSel.join(",");
  const dropText = (filter?.dropText ?? []).map(textMatcher);
  let droppedSubtrees = 0;
  let droppedText = 0;
  let chromeDropped = 0;

  let rootNode: Element = opts.root ?? doc.body;
  let rootMissing = false;
  if (!opts.root && filter?.root) {
    const r = doc.querySelector(filter.root);
    if (r) rootNode = r; else rootMissing = true;
  }

  // Extraction mode. Falls through to the normal walk if it finds zero items
  // (selector stale / wrong page variant).
  if (filter?.extract && rootNode) {
    const res = extractRows(doc, filter, rootNode, baseHref, maxChars);
    if (res.count > 0 || res.truncated) {
      return {
        url: baseHref, count: res.count, refs: res.count, epoch: res.state.epoch, tree: res.tree,
        applied: filter.name, rootApplied: filter.root ?? null,
        dropped: { subtrees: 0, textLines: 0 },
        chrome: 0, collapsed: 0, deduped: 0,
        rootMissing, extracted: true,
        ...(res.truncated ? { truncated: true } : {}),
      };
    }
  }

  const tree: TNode = { kind: "el", children: [] };
  if (!rootNode) {
    const state = refStateFor(doc);
    return {
      url: baseHref, count: 0, refs: 0, epoch: state.epoch, tree: "",
      applied: filter?.name ?? null,
      rootApplied: filter?.root && !rootMissing ? filter.root : null,
      dropped: { subtrees: 0, textLines: 0 },
      chrome: 0, collapsed: 0, deduped: 0, rootMissing,
    };
  }

  // Pre-compile selector sets once per snapshot (and lazily per open shadowRoot)
  // so the DOM walk checks chrome/drop/hover in O(1).
  const chromeSet = new Set<Element>();
  const dropSet = dropSel.length ? new Set<Element>() : null;
  const hoverSet = new Set<Element>();

  const indexScope = (scope: ParentNode) => {
    if (useChrome) addQueryMatches(scope, CHROME_SELECTORS, CHROME_SEL, chromeSet);
    if (dropSet) addQueryMatches(scope, dropSel, dropCombined, dropSet);
    if (hoverSels.length) addQueryMatches(scope, hoverSels, hoverCombined, hoverSet);
  };
  indexScope(rootNode);

  // Pre-index label[for] lazily once per tree root (Document or open ShadowRoot)
  // so form inputs resolve their <label> in O(1) instead of O(N*F) querySelector calls.
  const labelMaps = new WeakMap<Node, Map<string, HTMLLabelElement>>();
  const getLabelMapFor = (el: Element): Map<string, HTMLLabelElement> => {
    const root = el.getRootNode();
    const scope = (typeof (root as Document).getElementById === "function" ? root : el.ownerDocument) as ParentNode;
    let map = labelMaps.get(scope);
    if (!map) {
      map = buildLabelMap(scope);
      labelMaps.set(scope, map);
    }
    return map;
  };

  const hasRealCtrlCache = new WeakMap<Element, boolean>();
  const hasRealControlDescendant = (el: Element): boolean => {
    const cached = hasRealCtrlCache.get(el);
    if (cached !== undefined) return cached;
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (isRealControl(c) || hasRealControlDescendant(c)) {
        hasRealCtrlCache.set(el, true);
        return true;
      }
    }
    if (el.shadowRoot) {
      for (let c = el.shadowRoot.firstElementChild; c; c = c.nextElementSibling) {
        if (isRealControl(c) || hasRealControlDescendant(c)) {
          hasRealCtrlCache.set(el, true);
          return true;
        }
      }
    }
    hasRealCtrlCache.set(el, false);
    return false;
  };

  const layoutLive = hasLayout(doc);
  const vh = win?.innerHeight ?? 0;
  const vw = win?.innerWidth ?? 0;
  const checkViewport = !!opts.viewportOnly && layoutLive && vh > 0;
  const outsideViewport = (r: DOMRect) =>
    r.bottom <= 0 || r.top >= vh || (vw > 0 && (r.right <= 0 || r.left >= vw));

  const rootHasPointer =
    rootNode !== doc.body &&
    (cursorOf(rootNode) === "pointer" || hoverSels.some((s) => safeMatches(rootNode, s)));
  const rootInsideRealControl =
    rootNode !== doc.body && !!rootNode.closest(REAL_CONTROL_SEL);

  // Conservative early-exit walk budget so huge DOMs stop walking once output
  // clearly exceeds maxChars (giving collapse/dedup headroom when enabled).
  const walkBudget = maxChars > 0 ? ((useCollapse || useDedup) ? maxChars * 3 + 256 : maxChars + 256) : Infinity;
  let walkEstChars = 0;
  let walkTruncated = false;

  const walk = (
    node: Node,
    into: TNode,
    parentHasPointer: boolean,
    insideRealControl: boolean,
    parentVisHidden: boolean,
  ) => {
    const children = renderedChildren(node);
    for (let i = 0; i < children.length; i++) {
      if (walkTruncated) return;
      const child = children[i];
      if (child.nodeType === 3 /* TEXT_NODE */) {
        if (interactiveOnly || parentVisHidden) continue;
        const t = clean(child.textContent);
        if (!t) continue;
        if (dropText.some((m) => m(t))) { droppedText++; continue; }
        const slice = t.slice(0, 200);
        into.children.push({ kind: "text", text: slice, children: [] });
        walkEstChars += slice.length + 2;
        if (walkEstChars > walkBudget) { walkTruncated = true; return; }
        continue;
      }
      if (child.nodeType !== 1 /* ELEMENT_NODE */) continue;
      const el = child as Element;
      const tag = el.tagName;
      if (SKIP_TAGS.has(tag)) continue;
      if (el.getAttribute("aria-hidden") === "true") continue;

      // Prune chrome/filter-dropped subtrees BEFORE paying for getComputedStyle
      // or getBoundingClientRect.
      if (useChrome && chromeSet.has(el)) { chromeDropped++; continue; }
      if (dropSet && dropSet.has(el)) { droppedSubtrees++; continue; }

      const isSlot = tag === "SLOT";
      let style: CSSStyleDeclaration | null = null;
      if (!isSlot && win) {
        style = win.getComputedStyle(el);
        if (style.display === "none" || style.opacity === "0") continue;
      }

      const elHasPointer = isSlot
        ? parentHasPointer
        : (style !== null && style.cursor === "pointer") || hoverSet.has(el);
      const isReal = isRealControl(el);
      const childInsideRealControl = insideRealControl || isReal;

      if (style?.visibility === "hidden") {
        // CSS visibility is inherited but descendants may override `visibility: visible`.
        if (el.childElementCount > 0 || el.shadowRoot) {
          if (el.shadowRoot) indexScope(el.shadowRoot);
          walk(el, into, elHasPointer, childInsideRealControl, true);
        }
        continue;
      }

      const isDomLeaf = !isSlot && el.childElementCount === 0 && !el.shadowRoot;
      const role = roleOf(el);
      const isPresentation = role === "presentation" || role === "none";
      const isInteractiveRole = !isPresentation && INTERACTIVE_ROLES.has(role);
      const hasHandlerOrTab = !isPresentation && (el.hasAttribute("onclick") || el.getAttribute("tabindex") === "0");
      let pointerClickable = false;
      if (
        !isPresentation &&
        !isInteractiveRole &&
        elHasPointer &&
        !parentHasPointer &&
        tag !== "BODY" &&
        tag !== "HTML" &&
        !childInsideRealControl &&
        !hasRealControlDescendant(el)
      ) {
        if (tag === "LABEL") {
          const ctl = (el as HTMLLabelElement).control;
          pointerClickable = !!ctl && !isVisible(ctl);
        } else {
          pointerClickable = true;
        }
      }

      const interactive = isInteractiveRole || hasHandlerOrTab || pointerClickable;

      // Under interactiveOnly, a non-interactive DOM leaf has no element children
      // and its text nodes are skipped anyway — skip getBoundingClientRect().
      if (interactiveOnly && isDomLeaf && !interactive) continue;

      let rect: DOMRect | null = null;
      if (isDomLeaf && layoutLive) {
        rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (checkViewport && outsideViewport(rect)) continue;
      }

      if (el.shadowRoot) indexScope(el.shadowRoot);

      if (isPresentation) {
        walk(el, into, elHasPointer, childInsideRealControl, false);
        continue;
      }

      const shouldEmit = interactive || STRUCTURAL_ROLES.has(role);
      if (!shouldEmit) {
        walk(el, into, elHasPointer, childInsideRealControl, false);
        continue;
      }
      if (interactiveOnly && !interactive) {
        walk(el, into, elHasPointer, childInsideRealControl, false);
        continue;
      }

      const labelMap = (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA")
        ? getLabelMapFor(el)
        : undefined;
      const name = accessibleName(el, labelMap) || (pointerClickable ? pointerName(el) : "");
      const leafByName = (NAME_IS_CONTENT.has(role) || pointerClickable) && !!name;
      if (checkViewport && leafByName && !isDomLeaf) {
        rect = rect ?? el.getBoundingClientRect();
        if (outsideViewport(rect)) continue;
      }

      const stateStr = stateOf(el);
      const emittedRole = pointerClickable && (!role || role === "img" || role === "cell") ? "clickable" : role;
      const n: TNode = {
        kind: "el",
        role: emittedRole,
        name,
        state: stateStr,
        el,
        interactive,
        leafByName,
        children: [],
      };
      const nodeEstChars = (emittedRole.length || 3) + (name ? name.length + 3 : 0) + stateStr.length + 1;

      if (checkViewport && !leafByName) {
        walk(el, n, elHasPointer, childInsideRealControl, false);
        if (n.children.length > 0) {
          into.children.push(n);
          walkEstChars += nodeEstChars;
          if (walkEstChars > walkBudget) { walkTruncated = true; return; }
        } else if (n.interactive || n.name) {
          const r = rect ?? el.getBoundingClientRect();
          if (!outsideViewport(r)) {
            into.children.push(n);
            walkEstChars += nodeEstChars;
            if (walkEstChars > walkBudget) { walkTruncated = true; return; }
          }
        }
      } else {
        into.children.push(n);
        walkEstChars += nodeEstChars;
        if (walkEstChars > walkBudget) { walkTruncated = true; return; }
        if (!leafByName) walk(el, n, elHasPointer, childInsideRealControl, false);
      }
    }
  };

  walk(rootNode, tree, rootHasPointer, rootInsideRealControl, false);

  const stats = { collapsed: 0, deduped: 0 };
  if (useCollapse) tree.children = collapseRuns(tree.children, stats);
  if (useDedup) dedupTree(tree, stats);

  const rendered = render(doc, tree, maxChars);
  const truncated = rendered.truncated || walkTruncated;
  const outTree = truncated ? withTruncationNotice(rendered.tree) : rendered.tree;
  return {
    url: baseHref,
    count: rendered.count,
    refs: rendered.count,
    epoch: rendered.state.epoch,
    tree: outTree,
    applied: filter?.name ?? null,
    rootApplied: filter?.root && !rootMissing ? filter.root : null,
    dropped: { subtrees: droppedSubtrees, textLines: droppedText },
    chrome: chromeDropped,
    collapsed: stats.collapsed,
    deduped: stats.deduped,
    rootMissing,
    ...(truncated ? { truncated: true } : {}),
  };
}

// ── browser_links ────────────────────────────────────────────────────────────
// The cheap answer to "what can I navigate to from here". A snapshot costs
// thousands of tokens and still doesn't contain a single URL; this returns just
// label → href, with the shared head/tail hoisted out once.
export interface LinksResult {
  url: string;
  total: number;
  prefix: string;
  suffix: string;
  links: { text: string; url: string }[];
}

export function collectLinks(
  doc: Document,
  opts: { root?: Element; limit?: number } = {}
): LinksResult {
  const baseHref = doc.defaultView?.location?.href ?? doc.baseURI ?? "";
  const scope: ParentNode = opts.root ?? doc.body;
  const limit = opts.limit ?? 200;

  const seen = new Set<string>();
  const found: { text: string; href: string }[] = [];
  for (const a of Array.from(scope.querySelectorAll("a[href]"))) {
    if (!isVisible(a)) continue;
    const href = absoluteHref(a, baseHref);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    found.push({ text: clean(a.textContent).slice(0, 100) || clean(a.getAttribute("title")) || "—", href });
  }
  const total = found.length;
  const kept = found.slice(0, limit);
  const { prefix, suffix, mids } = factorUrls(kept.map((l) => l.href));
  return {
    url: baseHref,
    total,
    prefix,
    suffix,
    links: kept.map((l, i) => ({ text: l.text, url: mids[i] ?? l.href })),
  };
}

// ── browser_form ─────────────────────────────────────────────────────────────
// "Why is the submit button disabled?" in one call. The a11y snapshot is the
// wrong tool for that: it hides invisible controls (the real <select> behind a
// custom dropdown), shows a checkbox's value instead of its state, and carries
// every paragraph of the terms text. This lists only the controls, with the
// live state a validator reads — value, checked, chosen option, required — and
// the error text the page put next to each one. Refs are reassigned (like a
// snapshot), so a field can be filled straight from this output.
export interface FormResult {
  url: string;
  count: number;
  epoch: string;
  text: string;
  problems: number;
}

const FIELD_SEL = "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), select, textarea";
const SUBMIT_SEL = "button:not([type]), button[type=submit], input[type=submit], input[type=image]";
const ERROR_SEL = "[role=alert], [aria-live], [class*=error], [class*=Error], [class*=invalid], [class*=Invalid]";

function isEmptyField(el: Element): boolean {
  if (el.tagName === "SELECT") {
    const s = el as HTMLSelectElement;
    const opt = s.options[s.selectedIndex];
    return !opt || opt.value === "" || opt.disabled;
  }
  const i = el as HTMLInputElement;
  if (i.type === "checkbox") return !i.checked;
  if (i.type === "radio") {
    const form = i.form ?? i.ownerDocument;
    return !Array.from(form.querySelectorAll(`input[type=radio][name="${cssEscape(i.name)}"]`))
      .some((r) => (r as HTMLInputElement).checked);
  }
  return clean(i.value) === "";
}

/** Error text the page rendered for this control: aria-errormessage/describedby,
 *  native validationMessage, and alert/error nodes in the control's own field
 *  container — walking up only while the ancestor holds no OTHER control, so a
 *  neighbour's error is never borrowed. */
function fieldErrors(el: Element): string[] {
  const doc = el.ownerDocument;
  const out = new Set<string>();
  for (const attr of ["aria-errormessage", "aria-describedby"]) {
    for (const id of (el.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean)) {
      const t = clean(doc.getElementById(id)?.textContent);
      if (t && (attr === "aria-errormessage" || el.getAttribute("aria-invalid") === "true")) out.add(t);
    }
  }
  const ctl = el as HTMLInputElement;
  // valueMissing is already reported as "required but empty".
  if (ctl.validity && !ctl.validity.valid && !ctl.validity.valueMissing && ctl.validationMessage) out.add(clean(ctl.validationMessage));
  const name = el.getAttribute("name");
  let box: Element | null = el.parentElement;
  for (let up = 0; box && up < 4; up++, box = box.parentElement) {
    const others = Array.from(box.querySelectorAll(FIELD_SEL)).filter(
      (c) => c !== el && !(name && c.getAttribute("name") === name),
    );
    if (others.length) break;
    for (const e of Array.from(box.querySelectorAll(ERROR_SEL))) {
      if (e.querySelector(FIELD_SEL) || !isVisible(e)) continue;
      const t = clean(e.textContent);
      if (t) out.add(t.slice(0, 160));
    }
  }
  return [...out];
}

function describeField(
  el: Element,
  ref: number,
  proxyRef: (el: Element) => number | null,
  labelMap?: Map<string, HTMLLabelElement>,
): { line: string; problem: boolean } {
  const doc = el.ownerDocument;
  const role = roleOf(el) || el.tagName.toLowerCase();
  const ctl = el as HTMLInputElement;
  const name = accessibleName(el, labelMap) || clean(el.getAttribute("name") || ctl.id);
  const parts: string[] = [`[${ref}] ${role} "${escapeName(name)}"`];
  const id = el.getAttribute("name") || ctl.id;
  if (id && !name.includes(id)) parts.push(`(${id})`);

  if (el.tagName === "SELECT") {
    const s = el as unknown as HTMLSelectElement;
    const opt = s.options[s.selectedIndex];
    if (isEmptyField(el)) parts.push(`= nothing chosen${opt ? ` (placeholder ${JSON.stringify(clean(opt.text))})` : ""}`);
    else parts.push(`= ${JSON.stringify(clean(opt!.text))}${opt!.value !== clean(opt!.text) ? ` [${opt!.value}]` : ""}`);
  } else if (ctl.type === "checkbox" || ctl.type === "radio") {
    parts.push(ctl.checked ? "*checked" : "unchecked");
  } else if (isSensitiveField(el)) {
    parts.push(ctl.value ? `= •••• (${ctl.value.length} chars)` : "= empty");
  } else {
    parts.push(ctl.value ? `= ${JSON.stringify(ctl.value.slice(0, 80))}` : "= empty");
  }

  const required = ctl.required || el.getAttribute("aria-required") === "true";
  if (required) parts.push("*required");
  if (ctl.disabled) parts.push("*disabled");
  if (ctl.readOnly) parts.push("*readonly");
  for (const a of ["maxlength", "minlength", "pattern", "min", "max"]) {
    const v = el.getAttribute(a);
    if (v) parts.push(`${a}=${v.length > 40 ? v.slice(0, 40) + "…" : v}`);
  }
  if (el.tagName === "INPUT" && !/^(text|checkbox|radio|password)$/.test(ctl.type)) parts.push(`type=${ctl.type}`);

  if (!isVisible(el)) {
    // The real control is hidden behind a custom widget. Point at what the user
    // actually clicks: a visible <label for=id> or an element that aria-controls it.
    const proxy = (ctl.id && (labelMap ? labelMap.get(ctl.id) : doc.querySelector(`label[for="${cssEscape(ctl.id)}"]`))) || null;
    const pr = proxy && isVisible(proxy) ? proxyRef(proxy) : null;
    parts.push(pr != null ? `(hidden — page shows a custom widget, open it via [${pr}]; browser_select/fill [${ref}] sets the real control)` : "(hidden)");
  }

  const errs = fieldErrors(el);
  const invalid = el.getAttribute("aria-invalid") === "true" || (ctl.validity && !ctl.validity.valid && !ctl.validity.valueMissing);
  const emptyRequired = required && isEmptyField(el);
  if (emptyRequired) parts.push("⚠ required but empty");
  if (invalid && !errs.length) parts.push("⚠ invalid");
  for (const e of errs) parts.push(`⚠ ${JSON.stringify(e)}`);
  return { line: parts.join(" "), problem: emptyRequired || !!invalid || errs.length > 0 };
}

export function formReport(doc: Document, opts: { root?: Element } = {}): FormResult {
  const baseHref = doc.defaultView?.location?.href ?? doc.baseURI ?? "";
  const scope: ParentNode = opts.root ?? doc.body;
  const state = refStateFor(doc);
  const give = (el: Element) => assignRefIn(state, el);
  const labelMap = buildLabelMap(doc);

  // Group controls by their form so a page with a search box and a signup form
  // reads as two blocks, not one interleaved list.
  const groups = new Map<Element | null, Element[]>();
  for (const el of Array.from(scope.querySelectorAll(FIELD_SEL))) {
    const f = (el as HTMLInputElement).form ?? null;
    if (!groups.has(f)) groups.set(f, []);
    groups.get(f)!.push(el);
  }
  // Radio groups appear once per name: one line per radio would be noise, but the
  // *checked one must be visible, so the line lists every option.
  const lines: string[] = [];
  let problems = 0;
  let count = 0;
  for (const [form, els] of groups) {
    const label = form ? `form${form.id ? "#" + form.id : ""}${form.getAttribute("name") ? ` name=${form.getAttribute("name")}` : ""}` : "(controls outside any <form>)";
    lines.push(label);
    const before = problems;
    const seenRadio = new Set<string>();
    for (const el of els) {
      const ctl = el as HTMLInputElement;
      if (ctl.type === "radio" && ctl.name) {
        if (seenRadio.has(ctl.name)) continue;
        seenRadio.add(ctl.name);
        const radios = els.filter((r) => (r as HTMLInputElement).type === "radio" && (r as HTMLInputElement).name === ctl.name) as HTMLInputElement[];
        const opts = radios.map((r) => `[${give(r)}] ${accessibleName(r, labelMap) || r.value}${r.checked ? " *checked" : ""}`);
        const required = radios.some((r) => r.required || r.getAttribute("aria-required") === "true");
        const none = !radios.some((r) => r.checked);
        let line = `  radio group (${ctl.name}): ${opts.join(" | ")}`;
        if (none) line += required ? " ⚠ required but none chosen" : " — none chosen";
        if (none && required) problems++;
        lines.push(line);
        count += radios.length;
        continue;
      }
      const r = give(el);
      const d = describeField(el, r, give, labelMap);
      if (d.problem) problems++;
      lines.push("  " + d.line);
      count++;
    }
    const submitScope: ParentNode = form ?? scope;
    for (const b of Array.from(submitScope.querySelectorAll(SUBMIT_SEL))) {
      if (!form && (b as HTMLButtonElement).form) continue;
      const btn = b as HTMLButtonElement;
      lines.push(`  → submit [${give(b)}] "${escapeName(accessibleName(b, labelMap) || clean(b.textContent))}"${btn.disabled ? " *disabled" : ""}${isVisible(b) ? "" : " (hidden)"}`);
      if (btn.disabled && problems === before) {
        lines.push("    ⚠ submit is disabled but no field is flagged: the page validates in JS. Compare each value with its on-page hint (allowed characters, length), or find the validator in the page's scripts.");
      }
    }
  }
  return { url: baseHref, count, epoch: state.epoch, problems, text: lines.join("\n") || "no form controls found" };
}
