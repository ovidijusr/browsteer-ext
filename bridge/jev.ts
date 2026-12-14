// Jev (TypeSafe System One) — semantic targeting for the hub.
//
// Given a snapshot tree (the same text Claude would read) and a plain-language
// target, ask Jev which `[N]` element is meant. Follows the docs' semantic_find
// recipe: every candidate already carries an id in the tree, so one Choice over
// the ids ranks them and one Noul says whether anything matches at all.
//
// EVERYTHING a human should review lives in this file: the questions, the
// thresholds, and the state trimming. Nothing here touches the browser; hub.ts
// owns snapshot/click and calls into these functions.
import { choice, noul } from "@typesafe-ai/sdk";
import { loadConfig } from "./security";
import { TYPESAFE_ENV_FILE, activeKeyPresent, buildProvider, loadTypesafeKey, targetingConfig, targetingInfo, writeEnvLine, type Provider, type TargetingInfo } from "./targeting";
export { TYPESAFE_ENV_FILE } from "./targeting";

// ── Thresholds (tune against ~/.browsteer/browsteer.db actions.detail) ───────
export const THRESHOLDS = {
  exists: 0.5,        // below: "nothing on this page matches" — never click
  actConfidence: 0.7, // find({act:"click"}) clicks only above this Choice confidence
  guard: 0.3,         // noul "irreversible action" at/above this → refuse to click
  reached: 0.8,       // pursue: goal already visible on the page → stop
  blocked: 0.5,       // pursue: login/captcha/consent wall → stop, needs a human
  stuck: 0.2,         // pursue: Choice confidence below this → stop and hand back. Low on purpose: a wrong hop is cheap and bounded (guard + step limit), a stop costs a Claude turn
  stuckUncalibrated: 0.5, // the same, for self-reported probabilities: a guess that says 20% may mean anything
  willReach: 0.6,     // pursue: "the click itself lands on the goal" → skip the confirming round trip. Correct final hops scored 69–85% across 8 walks; 0.7 missed a 69% one and paid ~500 ms for a confirming snapshot+Jev
} as const;

// Guard is only asked when the candidate's name smells like a commitment. Links
// only navigate; unlabelled or neutral buttons on a click path are not worth a
// 250 ms round trip. The word lists live in extension/src/risk.ts, shared with
// the content script; matched names are visible in actions.detail.
export { RISK_RE, RISK_WEAK_RE, needsGuard } from "../extension/src/risk";
import { needsGuard } from "../extension/src/risk";

// ── Memos: skip Jev when this host already taught us the answer ─────────────
// A memo is written only after a confident Jev verdict (see MEMO below) and is
// matched against the FRESH snapshot, so a renamed or removed control falls
// back to Jev instead of clicking a ghost. Trailing digits are ignored in the
// name comparison because apps append live counts ("Playlists42" → 43 tomorrow).
export const MEMO = {
  minExists: 0.7,      // write a memo only when Jev was sure the target exists…
  minConfidence: 0.85, // …and sure which element it is…
  minP: 0.8,           // …with the winner clearly ahead of the runner-up
  ttlDays: 30,         // memos not hit for this long are pruned at hub start
} as const;
export function normName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").replace(/\s*\(?\d+\)?\s*$/, "").trim();
}
/** The one candidate the memo names, or null when none / several distinct elements match (→ ask Jev). */
export function memoMatch(memo: { role: string; name: string }, cands: Candidate[]): Candidate | null {
  const want = normName(memo.name);
  const hits = cands.filter((c) => c.role === memo.role && normName(c.name) === want);
  if (!hits.length) return null;
  // Exact duplicates (same role + raw name, e.g. a header and a footer "New playlist") are one element for our purposes.
  const distinct = new Set(hits.map((c) => `${c.role}\u0000${c.name}`));
  return distinct.size === 1 ? hits[0] : null;
}

// ── Lexical fast path: local matching when target names/describes a control ──
// Zero latency, zero tokens, zero dependencies. Handles exact names, diacritic
// folding (e.g. Lithuanian ąčęėįšųūž ↔ ASCII), role synonyms, token overlap,
// prefix/substring/edit-distance-1 typo tolerance, and *state hints while
// staying conservative on relational targets and ambiguous ties.
export const LEX_MIN_CHARS = 4;
export const LEX_CONFIDENCE = {
  exact: 0.95,
  fuzzyMax: 0.80,
  typoMax: 0.78,
} as const;

export const RELATIONAL_RE = new RegExp(
  [
    // Positional references ("first search result", "last item", "second button", "top link", …)
    // Excludes common literal field/label collocations like "First name (field)", "Last name (input)", "Last updated".
    String.raw`\b(?:first|second|third|fourth|fifth|last|next|prev(?:ious)?|top|bottom|left|right)\s+(?!name\b|updated\b)(?:[\p{L}\p{N}-]+\s+)?(?:item|row|result|card|link|button|option|entry|match|one|tab|field|input|product|listing|comment|post|message|article|image|photo|video|email|track|song)s?\b`,
    // Ordinals ("#2", "2nd", "3rd", "nth")
    String.raw`(?:^|\s)#\d+\b`,
    String.raw`\b(?:\d+(?:st|nd|rd|th)|nth)\b`,
    // Spatial / comparative (EN + folded LT)
    String.raw`\b(?:above|below|under|over|beside|next to|inside|within|nearest|closest|cheapest|most expensive|highest|lowest|largest|smallest|newest|oldest|topmost|bottommost|salia|virs)\b`,
    // Negated selector intent (allows literal labels like "Not now", "Not interested", "Do not track")
    String.raw`\bnot\s+(?:the|checked|selected|disabled|enabled|empty|active|open|expanded)\b`,
    String.raw`\b(?:without|other than|except)\b`,
  ].join("|"),
  "iu",
);

const STOP_WORDS = new Set([
  "the", "a", "an", "to", "for", "of", "in", "on", "at", "by", "my", "this", "that",
  "it", "its", "is", "are", "me", "i", "you", "your", "with", "from", "into", "about",
  "open", "click", "press", "tap", "hit", "push", "go", "show", "find", "use", "pick",
  "choose", "enter", "type", "fill", "section", "area", "bar", "icon", "control",
  "element", "widget", "thing", "stuff", "one", "where", "what", "which",
  "paspausti", "spausti", "atidaryti", "irasyk", "irasyti", "rasti",
]);

const ROLE_SYNONYMS: Record<string, readonly string[]> = {
  button: ["button", "btn", "submit", "mygtukas"],
  textbox: ["textbox", "input", "field", "box", "textarea", "search", "searchbox", "laukas", "paieska"],
  searchbox: ["searchbox", "search", "textbox", "input", "field", "box", "paieska"],
  combobox: ["combobox", "dropdown", "select", "picker", "sarasas"],
  listbox: ["listbox", "dropdown", "select", "list", "sarasas"],
  link: ["link", "anchor", "url", "href", "nuoroda"],
  checkbox: ["checkbox", "check", "toggle", "switch", "tick", "varnele"],
  switch: ["switch", "toggle", "checkbox"],
  radio: ["radio", "option", "choice"],
  tab: ["tab", "skirtukas"],
  option: ["option", "choice", "item"],
  menuitem: ["menuitem", "menu"],
  spinbutton: ["spinbutton", "number", "input", "field"],
  slider: ["slider", "range"],
};

// Pure structural role words: excluded from content tokens so "search box"
// treats "box" as a role hint for textbox/searchbox and "search" as content.
const PURE_ROLE_WORDS = new Set([
  "button", "btn", "textbox", "input", "field", "box", "textarea", "searchbox",
  "combobox", "dropdown", "picker", "listbox", "link", "anchor", "url", "href",
  "checkbox", "toggle", "switch", "radio", "tab", "menuitem", "spinbutton", "slider",
  "mygtukas", "laukas", "nuoroda", "varnele", "skirtukas", "sarasas",
]);

const WORD_TO_ROLES = new Map<string, Set<string>>();
for (const [role, words] of Object.entries(ROLE_SYNONYMS)) {
  for (const w of words) {
    let s = WORD_TO_ROLES.get(w);
    if (!s) { s = new Set(); WORD_TO_ROLES.set(w, s); }
    s.add(role);
  }
}

const STATE_HINTS: Readonly<Record<string, { state: string; want: boolean }>> = {
  checked: { state: "checked", want: true },
  ticked: { state: "checked", want: true },
  unchecked: { state: "checked", want: false },
  unticked: { state: "checked", want: false },
  disabled: { state: "disabled", want: true },
  inactive: { state: "disabled", want: true },
  enabled: { state: "disabled", want: false },
  active: { state: "disabled", want: false },
  expanded: { state: "expanded", want: true },
  collapsed: { state: "expanded", want: false },
  selected: { state: "selected", want: true },
  focused: { state: "focused", want: true },
  required: { state: "required", want: true },
  readonly: { state: "readonly", want: true },
  invalid: { state: "invalid", want: true },
};

const TOKEN_SPLIT_RE = /[^\p{L}\p{N}]+/u;
const HAS_LETTER_RE = /\p{L}/u;

export function foldText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[łŁ]/g, "l")
    .replace(/[đĐ]/g, "d")
    .replace(/[øØ]/g, "o")
    .replace(/ß/g, "ss")
    .toLowerCase();
}

function tokenizeFolded(folded: string): string[] {
  return folded.split(TOKEN_SPLIT_RE).filter(Boolean);
}

function isWordChar(s: string, i: number): boolean {
  if (i < 0 || i >= s.length) return false;
  const c = s.charCodeAt(i);
  if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) return true;
  if (c < 128) return false;
  return /[\p{L}\p{N}]/u.test(s[i]);
}

function containsWholePhrase(haystack: string, needle: string): boolean {
  if (!needle) return false;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    if (!isWordChar(haystack, pos - 1) && !isWordChar(haystack, pos + needle.length)) return true;
    pos += 1;
  }
  return false;
}

/** True iff Damerau-Levenshtein edit distance between two ≥4-char words is exactly 1. */
function isEditDist1(a: string, b: string): boolean {
  const la = a.length, lb = b.length;
  if (la < 4 || lb < 4) return false;
  const diff = la - lb;
  if (diff < -1 || diff > 1) return false;
  if (diff === 0) {
    let i = 0;
    while (i < la && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    if (i === la) return false; // identical
    // Adjacent transposition (e.g. "serach" ↔ "search")
    if (i + 1 < la && a.charCodeAt(i) === b.charCodeAt(i + 1) && a.charCodeAt(i + 1) === b.charCodeAt(i)) {
      for (let j = i + 2; j < la; j++) if (a.charCodeAt(j) !== b.charCodeAt(j)) return false;
      return true;
    }
    // Single substitution
    for (let j = i + 1; j < la; j++) if (a.charCodeAt(j) !== b.charCodeAt(j)) return false;
    return true;
  }
  // Single insertion / deletion (e.g. "submt" ↔ "submit")
  const shorter = diff < 0 ? a : b;
  const longer = diff < 0 ? b : a;
  const ls = shorter.length;
  let i = 0;
  while (i < ls && shorter.charCodeAt(i) === longer.charCodeAt(i)) i++;
  for (let j = i; j < ls; j++) if (shorter.charCodeAt(j) !== longer.charCodeAt(j + 1)) return false;
  return true;
}

type TokenMatchKind = "exact" | "fuzzy" | "typo" | "none";

function tokenMatch(qt: string, ct: string): { sim: number; kind: TokenMatchKind } {
  if (qt === ct) return { sim: 1.0, kind: "exact" };
  if (qt.length >= 3 && ct.startsWith(qt)) return { sim: 0.78 + 0.12 * (qt.length / ct.length), kind: "fuzzy" };
  if (ct.length >= 4 && qt.startsWith(ct)) return { sim: 0.75 + 0.10 * (ct.length / qt.length), kind: "fuzzy" };
  if (isEditDist1(qt, ct)) return { sim: 0.76, kind: "typo" };
  if (qt.length >= 4 && ct.includes(qt)) return { sim: 0.62 * (qt.length / ct.length), kind: "fuzzy" };
  return { sim: 0, kind: "none" };
}

const LEX_MIN_SCORE = 0.65;
const LEX_MIN_MARGIN = 0.12;

export type LexicalMatchKind = "exact" | "phrase" | "fuzzy" | "typo";

export interface LexicalMatch extends Candidate {
  /** True for exact folded name or whole-phrase matches; false for fuzzy/partial/typo matches. */
  exact: boolean;
  /** Honest heuristic confidence (< 1.0): 0.95 for exact/phrase, ≤ 0.80 for fuzzy/partial, ≤ 0.78 for typo. */
  confidence: number;
  /** Always false: lexical matching is a heuristic, not a calibrated model probability. */
  calibrated: false;
  matchKind: LexicalMatchKind;
}

/** Build a FindResult from a LexicalMatch with honest confidence and `calibrated: false`. */
export function lexicalFindResult(target: string, hit: LexicalMatch, candidates: number): FindResult {
  return {
    target,
    exists: hit.exact ? 1 : hit.confidence,
    confidence: hit.confidence,
    ranked: [{ ref: hit.ref, p: hit.confidence, role: hit.role, name: hit.name }],
    candidates,
    deduped: 0,
    model: "lexical",
    provider: "lexical",
    calibrated: false,
    inputTokens: 0,
    outputTokens: 0,
    requests: 0,
  };
}

export function lexicalMatch(target: string, cands: Candidate[]): LexicalMatch | null {
  if (!target || !cands.length) return null;
  const foldedTarget = foldText(target).replace(/\s+/g, " ").trim();
  if (!foldedTarget) return null;
  if (RELATIONAL_RE.test(target) || RELATIONAL_RE.test(foldedTarget)) return null;

  const allTokens = tokenizeFolded(foldedTarget);
  if (!allTokens.length) return null;

  const explicitRoles = new Set<string>();
  const weakRoles = new Set<string>();
  const stateConstraints: Array<{ state: string; want: boolean }> = [];
  let hasPureRoleWord = false;
  let mentionsDisabled = false;
  const contentTokens: string[] = [];

  for (const tok of allTokens) {
    const roles = WORD_TO_ROLES.get(tok);
    if (PURE_ROLE_WORDS.has(tok)) {
      hasPureRoleWord = true;
      if (roles) for (const r of roles) explicitRoles.add(r);
      continue;
    }
    if (roles) for (const r of roles) weakRoles.add(r);
    const sh = STATE_HINTS[tok];
    if (sh) {
      stateConstraints.push(sh);
      if (sh.state === "disabled") mentionsDisabled = true;
      continue;
    }
    if (STOP_WORDS.has(tok)) continue;
    contentTokens.push(tok);
  }
  // Explicit structural role words ("search button", "submit link") override
  // weak dual-purpose content words ("search", "submit", "select").
  const wantedRoles = explicitRoles.size > 0 ? explicitRoles : weakRoles;

  const contentPhrase = contentTokens.join(" ");

  type ScoredHit = { cand: Candidate; score: number; key: string; exact: boolean; matchKind: LexicalMatchKind };
  let best: ScoredHit | null = null;
  let second: ScoredHit | null = null;
  const seenKeys = new Map<string, number>();

  for (const c of cands) {
    const n = normName(c.name);
    const foldedName = foldText(n);
    if (foldedName.length < LEX_MIN_CHARS || !HAS_LETTER_RE.test(foldedName)) continue;

    const candTokens = tokenizeFolded(foldedName);
    if (!candTokens.length) continue;
    const candPhrase = candTokens.join(" ");

    let nameScore = 0;
    let exact = false;
    let matchKind: LexicalMatchKind = "fuzzy";

    // Tier A: exact folded name match (either full target or content phrase)
    if (foldedTarget === foldedName || (contentPhrase && (contentPhrase === foldedName || contentPhrase === candPhrase))) {
      nameScore = 1.35;
      exact = true;
      matchKind = "exact";
    } else if (containsWholePhrase(foldedTarget, foldedName) || (candPhrase !== foldedName && containsWholePhrase(foldedTarget, candPhrase))) {
      // Tier B: candidate's complete normalized name is spelled as a whole phrase in the target.
      const matchedQueryTokens = contentTokens.length
        ? contentTokens.filter((qt) => candTokens.some((ct) => ct === qt || ct.startsWith(qt))).length / contentTokens.length
        : 1;
      nameScore = 1.10 + 0.15 * matchedQueryTokens + Math.min(0.08, candTokens.length * 0.02);
      if (matchedQueryTokens >= 0.5) {
        exact = true;
        matchKind = "phrase";
      } else {
        exact = false;
        matchKind = "fuzzy";
      }
    } else if (contentTokens.length > 0) {
      // Tier C: token overlap + prefix + substring + edit-distance-1 fuzzy matching.
      let sumSim = 0;
      let matchedCount = 0;
      let matchedCandCount = 0;
      let usedTypo = false;
      const usedCand = new Set<number>();
      for (const qt of contentTokens) {
        let bestSim = 0;
        let bestIdx = -1;
        let bestKind: TokenMatchKind = "none";
        for (let ci = 0; ci < candTokens.length; ci++) {
          const m = tokenMatch(qt, candTokens[ci]);
          if (m.sim > bestSim) { bestSim = m.sim; bestIdx = ci; bestKind = m.kind; }
        }
        if (bestSim > 0) {
          sumSim += bestSim;
          matchedCount++;
          if (bestKind === "typo") usedTypo = true;
          if (bestIdx >= 0 && !usedCand.has(bestIdx)) { usedCand.add(bestIdx); matchedCandCount++; }
        }
      }
      if (matchedCount > 0) {
        const queryCoverage = sumSim / contentTokens.length;
        if (queryCoverage >= 0.55) {
          const candCoverage = matchedCandCount / candTokens.length;
          const phraseBonus = contentTokens.length >= 2 && containsWholePhrase(candPhrase, contentPhrase) ? 0.18 : 0;
          const leadingBonus = tokenMatch(contentTokens[0], candTokens[0]).sim >= 0.76 ? 0.05 : 0;
          nameScore = queryCoverage * 0.80 + candCoverage * 0.15 + phraseBonus + leadingBonus;
          exact = false;
          matchKind = usedTypo ? "typo" : "fuzzy";
        }
      }
    }

    if (nameScore <= 0) continue;

    // Role synonym bonus / mild mismatch penalty
    let bonus = 0;
    const roleLower = c.role.toLowerCase();
    if (wantedRoles.size > 0) {
      if (wantedRoles.has(roleLower)) bonus += 0.22;
      else if (hasPureRoleWord) bonus -= 0.05;
    }

    // State hint awareness (*checked, *disabled, *expanded, *selected, etc.)
    const parsed = c.states ? null : parseCandidateLine(c.line);
    const states = c.states ?? parsed?.states ?? [];
    const val = c.value ?? parsed?.value;
    const hasState = (st: string): boolean => {
      if (st === "disabled" && val === "disabled") return true;
      for (const s of states) {
        if (s === st) return true;
        if (s.startsWith(st + "=") && s !== st + "=false") return true;
      }
      return false;
    };

    for (const sc of stateConstraints) {
      const present = hasState(sc.state);
      bonus += present === sc.want ? 0.22 : -0.12;
    }
    if (!mentionsDisabled && hasState("disabled")) bonus -= 0.02;

    const score = nameScore + bonus;
    if (score < LEX_MIN_SCORE) continue;

    const stateSig = states.length ? states.slice().sort().join(",") : (val === "disabled" ? "disabled" : "");
    const key = `${candKey(c)}\u0000${stateSig}`;
    const prev = seenKeys.get(key);
    if (prev !== undefined && prev >= score) continue;
    seenKeys.set(key, score);

    if (!best || score > best.score) {
      if (best && best.key !== key) second = best;
      best = { cand: c, score, key, exact, matchKind };
    } else if (best.key !== key && (!second || score > second.score)) {
      second = { cand: c, score, key, exact, matchKind };
    }
  }

  if (!best) return null;
  if (second && best.score - second.score < LEX_MIN_MARGIN) return null;

  let confidence: number;
  if (best.exact) {
    confidence = LEX_CONFIDENCE.exact;
  } else if (best.matchKind === "typo") {
    confidence = Math.min(LEX_CONFIDENCE.typoMax, Math.round((0.68 + Math.max(0, best.score - LEX_MIN_SCORE) * 0.25) * 100) / 100);
  } else {
    confidence = Math.min(LEX_CONFIDENCE.fuzzyMax, Math.round((0.70 + Math.max(0, best.score - LEX_MIN_SCORE) * 0.30) * 100) / 100);
  }

  return {
    ...best.cand,
    exact: best.exact,
    confidence,
    calibrated: false,
    matchKind: best.matchKind,
  };
}

// Warm the TLS connection at hub start so the first find is not the slow one.
export async function warm(): Promise<void> {
  if (!jevEnabled()) return;
  try { await activeProvider().warm(); } catch {}
}

// ── Uncalibrated providers ───────────────────────────────────────────────────
// An OpenAI-compatible model that cannot return token logprobs reports its own
// probabilities, which run high and are not what THRESHOLDS were tuned on. Then:
// find acts (click/fill) only at or above `targeting.uncalibratedActConfidence`
// (config.json, default 0.95), else it returns the shortlist; the irreversible-
// action guard refuses unless the model is clearly sure the click is harmless;
// no memos are written from such answers; pursue does not skip the confirming
// look after a "this click reaches the goal" prediction.
export const UNCALIBRATED = {
  guard: 0.1, // guard p(irreversible) above this → refuse (calibrated: THRESHOLDS.guard)
} as const;

// ── Opt-in ───────────────────────────────────────────────────────────────────
// Asking a model sends an outline of the current page (control names + visible
// text) to the configured provider (api.typesafe.ai by default; see targeting.ts).
// That is off unless the person running the hub turned it on: BROWSTEER_JEV=1 in
// the hub's environment, or {"jev": true} in ~/.browsteer/config.json, which the
// Settings page's switch and `bun run setup` write. Off, find answers from the page
// alone (memos + exact names) and pursue is unavailable; nothing leaves the machine.
export const JEV_OFF = 'Semantic targeting is off, so no page content is sent to a model. The user can turn it on in the Browsteer Settings page, under "Find controls by description" (or {"jev": true} in ~/.browsteer/config.json, see PRIVACY.md). Meanwhile use browser_snapshot and act on refs.';
export function jevEnabled(): boolean {
  const env = process.env.BROWSTEER_JEV;
  if (env != null) return env === "1" || env === "true";
  return loadConfig().jev;
}

/** What the extension may show about semantic targeting: on or off, whether a key exists, and the provider. Never the key. */
export function jevState(): { on: boolean; keyPresent: boolean; envOverride: boolean; targeting: TargetingInfo } {
  const cfg = targetingConfig();
  return { on: jevEnabled(), keyPresent: activeKeyPresent(cfg), envOverride: process.env.BROWSTEER_JEV != null, targeting: targetingInfo(cfg) };
}

export const MAX_STATE_CHARS = 60_000; // ≈15k tokens; Jev's state budget is 32k tokens
export const CHOICE_MAX = 255;         // API limit on Choice options
export const SHORTLIST_PER_BATCH = 3;  // survivors per batch when >255 candidates

// ── Key + provider ───────────────────────────────────────────────────────────
// The hub is spawned detached from a Claude session, so the env rarely carries
// the key. Fall back to the same file the `jev` skill and jev-sample use.
// (OpenAI-compatible keys live in ~/.browsteer/keys.env, see targeting.ts.)
export const loadApiKey = loadTypesafeKey;
/** Write TYPESAFE_API_KEY into the env file (bun run setup), keeping its other lines. Readable by this user only. */
export function saveApiKey(key: string, file = TYPESAFE_ENV_FILE): void {
  writeEnvLine(file, "TYPESAFE_API_KEY", key);
}
/** Remove TYPESAFE_API_KEY from the env file, keeping its other lines. */
export function removeApiKey(file = TYPESAFE_ENV_FILE): void {
  writeEnvLine(file, "TYPESAFE_API_KEY", null);
}

let _provider: Provider | null = null;
let _sig = "";
/** Forget the cached provider, so the next call reads config and keys again (after the Settings page changed them). */
export function resetClient(): void { _provider = null; }
/** The provider config.json names, while semantic targeting is on. */
export function activeProvider(): Provider {
  // Checked before the cached provider: the switch can be turned off while the hub runs.
  if (!jevEnabled()) throw new Error(JEV_OFF);
  const cfg = targetingConfig();
  const sig = JSON.stringify(cfg) + (activeKeyPresent(cfg) ? "+key" : "");
  if (_provider && sig === _sig) return _provider;
  _provider = buildProvider(cfg);
  _sig = sig;
  return _provider;
}

// ── Candidates from the snapshot text ────────────────────────────────────────
export interface Candidate {
  ref: number;
  role: string;
  name: string;
  line: string;
  value?: string;
  states?: string[];
}

export interface ParsedTail {
  value?: string;
  rawValue?: string;
  states: string[];
}

function unescapeQuoted(raw: string): string {
  return raw.replace(/\\(["\\])/g, "$1");
}

function readQuoted(s: string, start: number): { text: string; raw: string; end: number } | null {
  if (s[start] !== '"') return null;
  let i = start + 1;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\") { i += 2; continue; }
    if (ch === '"') {
      const inner = s.slice(start + 1, i);
      return { text: unescapeQuoted(inner), raw: s.slice(start, i + 1), end: i + 1 };
    }
    i++;
  }
  return null;
}

/** Extract `=value` and `*state` tokens from the portion of a snapshot line after the quoted name. */
export function parseTail(tail: string): ParsedTail {
  const states: string[] = [];
  let value: string | undefined;
  let rawValue: string | undefined;
  let i = 0;
  const n = tail.length;
  while (i < n) {
    while (i < n && tail[i] <= " ") i++;
    if (i >= n) break;
    if (tail[i] === "*") {
      const start = i + 1;
      let end = start;
      while (end < n && tail[end] > " ") end++;
      if (end > start) states.push(tail.slice(start, end));
      i = end;
      continue;
    }
    if (tail[i] === "=") {
      const eqStart = i;
      i++;
      if (i < n && tail[i] === '"') {
        const q = readQuoted(tail, i);
        if (q) {
          value = q.text;
          i = q.end;
          // Preserve optional trailing note such as `(8 chars, hidden)` on password fields.
          const noteMatch = /^\s+\([^)]*\)/.exec(tail.slice(i));
          if (noteMatch) i += noteMatch[0].length;
          rawValue = tail.slice(eqStart, i);
          continue;
        }
      }
      // Unquoted value: read up to the next whitespace-preceded `*state` token or end of line.
      const valStart = i;
      let end = n;
      for (let j = i; j < n; j++) {
        if (tail[j] === "*" && j > i && tail[j - 1] <= " " && j + 1 < n && /[a-zA-Z]/.test(tail[j + 1])) {
          end = j;
          break;
        }
      }
      const valChunk = tail.slice(valStart, end).trimEnd();
      value = valChunk;
      rawValue = "=" + valChunk;
      i = end;
      continue;
    }
    // Skip any unrecognized trailing token to guarantee forward progress.
    while (i < n && tail[i] > " ") i++;
  }
  return { value, rawValue, states };
}

// Matches `  [12] button "Search = query" =hello *disabled` — one ref per line.
// Range lines like `[13-43] button … ×31 collapsed` are skipped on purpose:
// the hub asks for an uncollapsed snapshot so every control keeps its own ref and name.
const CAND_RE = /^\s*\[(\d+)\]\s+(\S+)(?:\s+(.*))?$/;

export function parseCandidateLine(line: string): (Candidate & { rawValue?: string }) | null {
  const m = CAND_RE.exec(line);
  if (!m) return null;
  const ref = Number(m[1]);
  const role = m[2];
  const rest = (m[3] ?? "").trim();
  let name = "";
  let tailStr = "";
  if (rest) {
    if (rest[0] === '"') {
      const q = readQuoted(rest, 0);
      if (q) {
        name = q.text;
        tailStr = rest.slice(q.end).trim();
      } else {
        // Fallback for malformed unterminated quote
        name = rest.slice(1);
      }
    } else if (rest[0] === "=" || rest[0] === "*") {
      tailStr = rest;
    } else {
      const idx = rest.search(/\s+(?=[=*])/);
      if (idx >= 0) {
        name = rest.slice(0, idx).trim();
        tailStr = rest.slice(idx).trim();
      } else {
        name = rest;
      }
    }
  }
  const { value, rawValue, states } = tailStr ? parseTail(tailStr) : { value: undefined, rawValue: undefined, states: [] };
  const cand: Candidate & { rawValue?: string } = { ref, role, name, line: line.trim() };
  if (value !== undefined) cand.value = value;
  if (rawValue !== undefined) cand.rawValue = rawValue;
  if (states.length) cand.states = states;
  return cand;
}

export function parseCandidates(tree: string): Candidate[] {
  const out: Candidate[] = [];
  for (const line of tree.split("\n")) {
    const parsed = parseCandidateLine(line);
    if (!parsed) continue;
    const { rawValue: _rawValue, ...cand } = parsed;
    out.push(cand);
  }
  return out;
}

// Keep the state inside Jev's budget: first drop plain text lines (they carry
// no refs), then cut from the bottom. Candidates that fall off the end are
// dropped from the option list too, so the model is never asked about an id
// it cannot see.
export function trimState(tree: string, max = MAX_STATE_CHARS): string {
  if (tree.length <= max) return tree;
  const lines = tree.split("\n").filter((l) => !/^\s*"/.test(l));
  let s = lines.join("\n");
  if (s.length <= max) return s;
  s = s.slice(0, max);
  const nl = s.lastIndexOf("\n");
  return nl > 0 ? s.slice(0, nl) : s;
}

// Exact (role, name) duplicates carry no extra information for the model — the
// same "New playlist" button in a header and a toolbar, or a row and its
// sibling action with the same label. Keep the first ref, drop the others from
// BOTH the state and the option list; the survivor's ref still clicks the
// visible element. Distinct names (even "X" vs "X tracks") are kept: only the
// model can tell those apart.
export function dedupeCandidates(cands: Candidate[]): { kept: Candidate[]; dropped: number } {
  const seen = new Set<string>();
  const kept: Candidate[] = [];
  for (const c of cands) {
    const k = `${c.role}\u0000${c.name}`;
    if (seen.has(k)) continue;
    seen.add(k); kept.push(c);
  }
  return { kept, dropped: cands.length - kept.length };
}
// Rebuild the tree from a candidate subset: indentation flattened to one level
// (nesting adds tokens and Jev ranks by role + name, not depth), names capped so
// one 400-char listing title cannot eat the budget of forty others.
export const NAME_CAP = 96;
export const VALUE_CAP = 40;
export function slimTree(cands: Candidate[]): string {
  return cands.map((c) => {
    const name = c.name.length > NAME_CAP ? c.name.slice(0, NAME_CAP - 1) + "…" : c.name;
    const parsed = parseCandidateLine(c.line);
    const tailParts: string[] = [];
    const rawVal = parsed?.rawValue ?? (c.value !== undefined ? `=${JSON.stringify(c.value)}` : undefined);
    if (rawVal) {
      if (rawVal.length <= VALUE_CAP) {
        tailParts.push(rawVal);
      } else if (rawVal.startsWith('="')) {
        const valText = parsed?.value ?? c.value ?? "";
        tailParts.push(`=${JSON.stringify(valText.slice(0, VALUE_CAP - 4) + "…")}`);
      } else {
        tailParts.push(rawVal.slice(0, VALUE_CAP - 1) + "…");
      }
    }
    const states = c.states ?? parsed?.states ?? [];
    for (const s of states) tailParts.push(`*${s}`);
    return `  [${c.ref}] ${c.role} ${JSON.stringify(name)}${tailParts.length ? " " + tailParts.join(" ") : ""}`;
  }).join("\n");
}

export function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// ── Questions ────────────────────────────────────────────────────────────────
// Literal wording matters (Jev reads exactly what is written). Options are the
// ref ids with null descriptions: the tree in `page` already names each one.
const idOptions = (c: Candidate[]) => Object.fromEntries(c.map((x) => [String(x.ref), null])) as Record<string, null>;

const Q = {
  where: (target: string, c: Candidate[]) =>
    choice(`Which element in \`page\` (identified by its [number]) would a user activate to accomplish: "${target}"?`, idOptions(c)),
  exists: (target: string) =>
    noul(`Does \`page\` contain an element a user would activate to accomplish: "${target}"?`, {
      true: "At least one [numbered] element on the page is the control, link, or item the target describes",
      false: "No element on the page corresponds to the target; the page is the wrong place or the target is not present",
    }),
  // Pursue variant: an intermediate hop is a legitimate answer. The plain
  // `exists` question says "no" on a list page whose section tab leads to the
  // goal (47% on the playlists page for "open the Lithuanian library", while the
  // Choice was 88% sure of the Libraries tab) and stopped the walk one hop short.
  existsToward: (goal: string) =>
    noul(`Does \`page\` contain an element a user would activate either to accomplish "${goal}" or as the next step on the way to it (a section, tab, category, menu, or link that leads there)?`, {
      true: "At least one [numbered] element is the target itself or clearly leads toward it",
      false: "Nothing on the page brings a user closer to the goal; this is the wrong place",
    }),
  reached: (goal: string) =>
    noul(`Does \`page\` already show the outcome of: "${goal}", so that no further navigation is needed?`, {
      true: "The page content itself is the requested result (the item, article, form, or listing is open on screen)",
      false: "The page is an intermediate step: a list, menu, search, or unrelated page",
    }),
  blocked: () =>
    noul("Does `page` require a human step before continuing: a login form, CAPTCHA, cookie or consent dialog, two-factor prompt, or paywall that covers the content?", {
      true: "The main content is gated behind such a step right now",
      false: "The content is usable; any consent banner is minor or already dismissed",
    }),
  willReach: (goal: string) =>
    noul(`Is the element in \`page\` that best leads to "${goal}" itself the final destination, so that activating it directly shows the goal (not a menu, category, or intermediate list)?`, {
      true: "Activating that element opens the requested item, page, or view directly",
      false: "It leads to an intermediate step that still needs more navigation",
    }),
  // Asked only when `exists` says the target is NOT on this page: a one-hop hint
  // (section tab, menu, category) so a miss becomes a click instead of a dead end.
  toward: (target: string, c: Candidate[]) =>
    choice(`The target "${target}" is not on \`page\` itself. Which element (identified by its [number]) would a user activate to get CLOSER to it — the section, tab, menu, category, or link that leads there?`, idOptions(c)),
  guard: () =>
    noul("Would activating `element` buy, pay, subscribe, send a message or email, post publicly, delete, cancel, log out, or otherwise make an irreversible or externally visible change?", {
      true: "It commits an order, payment, message, deletion, or account change",
      false: "It only navigates, opens, expands, filters, sorts, or reveals content",
    }),
};

// ── findTarget / findMany ─────────────────────────────────────────────────────
export interface Ranked { ref: number; p: number; role: string; name: string }
export interface FindResult {
  target: string;
  exists: number;
  confidence: number;
  ranked: Ranked[];          // best first, top 5
  reached?: number;          // pursue only
  blocked?: number;          // pursue only
  willReach?: number;        // pursue only
  toward?: { ranked: Ranked[]; confidence: number }; // hint only: the element that leads toward the target
  candidates: number;
  deduped: number;           // exact-duplicate controls removed from the state
  model: string;
  /** Who answered: "TypeSafe Jev", "nexos.ai", … ("memo"/"lexical" when no model was asked). */
  provider: string;
  /** Probabilities are real (Jev, or token logprobs), not self-reported by the model. */
  calibrated: boolean;
  inputTokens: number;
  outputTokens: number;
  requests: number;
}

// `history` (pursue): the hops already taken, so the model knows which view it
// is in and does not steer back. `exclude`: refs the caller has already clicked
// on this very page (as role+name keys from `candKey`, since refs are reassigned
// per snapshot) — they leave the option list so a loop cannot re-pick them.
export const candKey = (c: { role: string; name: string }) => `${c.role}\u0000${c.name}`;
interface Common {
  url: string; title?: string; tree: string; pursue?: boolean; history?: string; exclude?: Set<string>; hint?: boolean;
  /** Ask this provider instead of the configured one (Settings → Test, the benchmark). */
  provider?: Provider;
}
export interface FindInput extends Common { target: string }
export interface FindManyInput extends Common { targets: string[] }

export async function findTarget(inp: FindInput): Promise<FindResult> {
  return (await findMany({ ...inp, targets: [inp.target] }))[0];
}

// The state Jev sees. Interactive-only trees are rebuilt slim (deduped, flat,
// capped names); trees with page text are kept as-is (minus dedup is not
// possible without losing the text's position) and only trimmed to budget.
export function buildState(inp: Common): { tree: string; cands: Candidate[]; deduped: number } {
  const raw = trimState(inp.tree);
  const seen = new Set<string>();
  const cands: Candidate[] = [];
  const out: string[] = [];
  let deduped = 0;
  for (const line of raw.split("\n")) {
    const parsed = parseCandidateLine(line);
    if (!parsed) {
      // Page text / headings: kept in place (targets are often described by
      // nearby text), whitespace flattened, capped like names.
      const t = line.trim();
      if (t) out.push("  " + (t.length > TEXT_CAP ? t.slice(0, TEXT_CAP - 1) + "…" : t));
      continue;
    }
    const { rawValue: _rawValue, ...c } = parsed;
    if (inp.exclude?.has(candKey(c))) continue;
    const stateSig = c.states?.length ? c.states.slice().sort().join(",") : (c.value === "disabled" ? "disabled" : "");
    const k = `${candKey(c)}\u0000${stateSig}`;
    if (seen.has(k)) { deduped++; continue; }
    seen.add(k); cands.push(c); out.push(slimTree([c]));
  }
  return { tree: out.join("\n"), cands, deduped };
}
export const TEXT_CAP = 120;

// Several targets against ONE snapshot in ONE request (speculative fan-out):
// every target gets its own Choice(+batches) and exists Noul; the page-level
// pursue questions are asked once. Results come back in `targets` order.
export async function findMany(inp: FindManyInput): Promise<FindResult[]> {
  const { tree, cands, deduped } = buildState(inp);
  const empty = (t: string): FindResult => ({ target: t, exists: 0, confidence: 0, ranked: [], candidates: 0, deduped, model: "-", provider: "-", calibrated: true, inputTokens: 0, outputTokens: 0, requests: 0 });
  if (!cands.length) return inp.targets.map(empty);
  const P = inp.provider ?? activeProvider();
  const state: Record<string, string> = { url: inp.url, title: inp.title ?? "", page: tree };
  if (inp.history) state.history = inp.history;
  const byRef = new Map(cands.map((c) => [c.ref, c]));
  const batches = chunk(cands, CHOICE_MAX);

  const questions: Record<string, any> = {};
  inp.targets.forEach((t, ti) => {
    questions[`exists_${ti}`] = inp.pursue ? Q.existsToward(t) : Q.exists(t);
    batches.forEach((b, bi) => { questions[`where_${ti}_${bi}`] = Q.where(t, b); });
  });
  if (inp.pursue) {
    const goal = inp.targets[0];
    questions.reached = Q.reached(goal); questions.blocked = Q.blocked(); questions.willReach = Q.willReach(goal);
  }
  // Speculative: latency is flat in question count (measured 240–330 ms for 1 or 5
  // questions), so the "closest hop" is asked up front and only READ on a miss —
  // a miss costs one request instead of three.
  if (inp.hint) inp.targets.forEach((t, ti) => { questions[`toward_${ti}`] = Q.toward(t, batches[0]); });

  const r1 = await P.systemOne({ state, questions });
  let inputTokens = r1.usage.input_tokens, outputTokens = r1.usage.output_tokens;
  let calibrated = r1.calibrated;
  let requests = 1;
  const A = r1.answers as Record<string, any>;

  const toRanked = (probs?: Record<string, number>): Ranked[] =>
    Object.entries(probs ?? {})
      .map(([ref, p]) => {
        const num = Number(ref);
        const c = byRef.get(num);
        return { ref: num, p, role: c?.role ?? "?", name: c?.name ?? "" };
      })
      .sort((a, b) => b.p - a.p);

  // Second pass only when a page exceeded 255 candidates: survivors of every
  // batch compete in one Choice per target (still a single request).
  let second: Record<string, any> | null = null;
  if (batches.length > 1) {
    const q2: Record<string, any> = {};
    const allSurvivors = new Map<number, Candidate>();
    inp.targets.forEach((t, ti) => {
      const seenSurv = new Set<number>();
      const survivors: Candidate[] = [];
      for (let bi = 0; bi < batches.length; bi++) {
        const top = toRanked(A[`where_${ti}_${bi}`]?.probabilities).slice(0, SHORTLIST_PER_BATCH);
        for (const r of top) {
          const cand = byRef.get(r.ref);
          if (!cand || seenSurv.has(cand.ref)) continue;
          seenSurv.add(cand.ref);
          survivors.push(cand);
          allSurvivors.set(cand.ref, cand);
        }
      }
      if (survivors.length > 0) q2[`where_${ti}`] = Q.where(t, survivors);
    });
    if (Object.keys(q2).length > 0) {
      // The finalists only, not the whole page again: on a 1 300-ref page this is
      // ~20 lines instead of ~13k tokens, and the lines carry role + name already.
      const state2 = { url: inp.url, title: inp.title ?? "", page: [...allSurvivors.values()].map((c) => c.line).join("\n") };
      const r2 = await P.systemOne({ state: state2, questions: q2 });
      inputTokens += r2.usage.input_tokens; outputTokens += r2.usage.output_tokens; requests++;
      calibrated &&= r2.calibrated;
      second = r2.answers as Record<string, any>;
    } else {
      second = {};
    }
  }

  return inp.targets.map((t, ti) => {
    const a = batches.length > 1 ? second?.[`where_${ti}`] : A[`where_${ti}_0`];
    return {
      target: t,
      exists: A[`exists_${ti}`]?.noul ?? 0,
      confidence: a?.confidence ?? 0,
      ranked: toRanked(a?.probabilities).slice(0, 5),
      reached: inp.pursue ? A.reached?.noul : undefined,
      blocked: inp.pursue ? A.blocked?.noul : undefined,
      willReach: inp.pursue ? A.willReach?.noul : undefined,
      toward: inp.hint && A[`toward_${ti}`] ? { ranked: toRanked(A[`toward_${ti}`]?.probabilities).slice(0, 3), confidence: A[`toward_${ti}`]?.confidence ?? 0 } : undefined,
      candidates: cands.length,
      deduped,
      model: r1.model,
      provider: P.label,
      calibrated,
      inputTokens: ti === 0 ? inputTokens : 0, // tokens are billed once per request; attribute to the first
      outputTokens: ti === 0 ? outputTokens : 0,
      requests: ti === 0 ? requests : 0,
    };
  });
}

// Tiny second request: only the chosen element's line plus the goal, so the
// judgment is about that control and nothing else on the page.
export async function guardJudge(cand: Ranked, goal: string, url: string, provider?: Provider): Promise<{ g: number; calibrated: boolean }> {
  const r = await (provider ?? activeProvider()).systemOne({
    state: { url, goal, element: `[${cand.ref}] ${cand.role} ${JSON.stringify(cand.name)}` },
    questions: { guard: Q.guard() },
  });
  return { g: (r.answers.guard as any).noul, calibrated: r.calibrated };
}
export async function guardClick(cand: Ranked, goal: string, url: string): Promise<number> {
  return (await guardJudge(cand, goal, url)).g;
}
/** Refuse the click? Uncalibrated answers refuse unless the model is clearly sure the click is harmless. */
export const guardRefuses = (g: number, calibrated: boolean) => g >= (calibrated ? THRESHOLDS.guard : UNCALIBRATED.guard);

// ── Formatting shared by hub ops ─────────────────────────────────────────────
export const pct = (x: number) => `${Math.round(x * 100)}%`;
export function formatShortlist(ranked: Ranked[]): string {
  return ranked.map((r) => `  [${r.ref}] ${r.role} ${JSON.stringify(r.name)}  ${pct(r.p)}`).join("\n");
}
