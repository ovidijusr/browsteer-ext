// Pure-function tests for the Jev targeting module — no API calls, no browser.
import { describe, expect, test } from "bun:test";
import { parseCandidates, trimState, chunk, CHOICE_MAX, MAX_STATE_CHARS, THRESHOLDS } from "../bridge/jev";

const TREE = `URL: https://example.test
  [1] link "Home"
  heading "Results"
  "plain page text that carries no ref"
  [2] button "Search" =disabled
  [3] textbox "q" ="bmw i4"
  [13-43] button "Weiter 1…Weiter 31" ×31 collapsed
  ↩ identical to an earlier block (14 lines omitted, refs [92-96] still clickable)
    [44] link "BMW i4 eDrive40, 2023"`;

describe("parseCandidates", () => {
  test("one candidate per [N] line, ranges and text skipped", () => {
    const c = parseCandidates(TREE);
    expect(c.map((x) => x.ref)).toEqual([1, 2, 3, 44]);
    expect(c[1]).toMatchObject({ role: "button", name: "Search" });
    expect(c[2].name).toBe("q"); // =state stripped
    expect(c[3].name).toBe("BMW i4 eDrive40, 2023");
  });
  test("empty tree → no candidates", () => {
    expect(parseCandidates("URL: x\n  heading \"nothing\"")).toEqual([]);
  });
});

describe("trimState", () => {
  test("small trees untouched", () => expect(trimState(TREE)).toBe(TREE));
  test("drops text lines first, then cuts from the bottom", () => {
    const big = Array.from({ length: 4000 }, (_, i) => (i % 2 ? `  "text ${i} ${"x".repeat(40)}"` : `  [${i}] link "item ${i}"`)).join("\n");
    const t = trimState(big, 20_000);
    expect(t.length).toBeLessThanOrEqual(20_000);
    expect(t).not.toMatch(/^\s*"/m);          // no text lines survive
    expect(t.split("\n").at(-1)).toMatch(/^\s*\[\d+\] link/); // cut on a line boundary
    expect(MAX_STATE_CHARS).toBeLessThan(130_000); // ≈32k tokens is the API cap
  });
});

describe("chunk", () => {
  test("splits at the Choice option limit", () => {
    const parts = chunk(Array.from({ length: 600 }, (_, i) => i), CHOICE_MAX);
    expect(parts.length).toBe(3);
    expect(parts[0].length).toBe(255);
    expect(parts[2].length).toBe(90);
  });
});

test("thresholds are ordered sensibly", () => {
  expect(THRESHOLDS.stuck).toBeLessThan(THRESHOLDS.actConfidence);
  expect(THRESHOLDS.guard).toBeLessThan(THRESHOLDS.exists);
  expect(THRESHOLDS.reached).toBeGreaterThan(THRESHOLDS.blocked);
});

import { needsGuard, RISK_RE } from "../bridge/jev";
describe("needsGuard lexicon", () => {
  test("plain links and named navigation buttons skip the guard", () => {
    expect(needsGuard({ role: "link", name: "BMW i4 eDrive40, 2023" })).toBe(false);
    expect(needsGuard({ role: "button", name: "Libraries17" })).toBe(false);
    expect(needsGuard({ role: "button", name: "Nightcore42" })).toBe(false);
  });
  test("commitment words in any language and nameless controls are guarded", () => {
    expect(needsGuard({ role: "button", name: "Buy now" })).toBe(true);
    expect(needsGuard({ role: "link", name: "Delete account" })).toBe(true);
    expect(needsGuard({ role: "button", name: "Apmokėti" })).toBe(true);
    expect(needsGuard({ role: "button", name: "Ištrinti" })).toBe(true);
    expect(needsGuard({ role: "button", name: "" })).toBe(true);
    expect(RISK_RE.test("Siųsti žinutę")).toBe(true);
  });
});

import { RISK_WEAK_RE, normName, memoMatch, dedupeCandidates, slimTree, candKey, MEMO } from "../bridge/jev";
describe("guard lexicon: whole words, weak words only on buttons", () => {
  test("Booking.com / Posts / Share (as links) are navigation, not commitments", () => {
    expect(needsGuard({ role: "link", name: "Booking.com" })).toBe(false);
    expect(needsGuard({ role: "link", name: "Posts" })).toBe(false);
    expect(needsGuard({ role: "link", name: "Share" })).toBe(false);
    expect(needsGuard({ role: "link", name: "Order history" })).toBe(false);
  });
  test("the same weak words on a button are guarded; strong words guard links too", () => {
    expect(needsGuard({ role: "button", name: "Post" })).toBe(true);
    expect(needsGuard({ role: "button", name: "Book now" })).toBe(true);
    expect(needsGuard({ role: "button", name: "Booking" })).toBe(false);
    expect(needsGuard({ role: "link", name: "Log out" })).toBe(true);
    expect(RISK_WEAK_RE.test("Reply")).toBe(true);
  });
});

describe("memos", () => {
  const cands = parseCandidates(`URL: x
  [1] button "music.ovi.lt"
  [3] button "Playlists42"
  [21] button "Meme songs69"
  [46] button "New playlist"
  [50] button "New playlist"
  [68] button "Meme songs69 tracks"`);
  test("trailing live counts are ignored in the name", () => {
    expect(normName("Playlists42")).toBe("playlists");
    expect(normName("Inbox (3)")).toBe("inbox");
    expect(normName("Meme songs69 tracks")).toBe("meme songs69 tracks");
  });
  test("a memo resolves to the fresh ref even after the count changed", () => {
    expect(memoMatch({ role: "button", name: "Playlists41" }, cands)?.ref).toBe(3);
    expect(memoMatch({ role: "button", name: "Meme songs70" }, cands)?.ref).toBe(21);
  });
  test("renamed/removed control or wrong role → null (ask Jev)", () => {
    expect(memoMatch({ role: "button", name: "Libraries17" }, cands)).toBeNull();
    expect(memoMatch({ role: "link", name: "Playlists42" }, cands)).toBeNull();
  });
  test("exact duplicates are one element; distinct near-names are ambiguous only if names differ", () => {
    expect(memoMatch({ role: "button", name: "New playlist" }, cands)?.ref).toBe(46);
  });
  test("memo thresholds are stricter than act thresholds", () => {
    expect(MEMO.minConfidence).toBeGreaterThan(THRESHOLDS.actConfidence);
    expect(MEMO.minExists).toBeGreaterThan(THRESHOLDS.exists);
  });
});

describe("state slimming", () => {
  const cands = parseCandidates(`URL: x
      [1] button "New playlist"
        [2] textbox "q" ="bmw"
      [3] button "New playlist"
      [4] link "${"very long title ".repeat(20)}"`);
  test("exact (role,name) duplicates fold to the first ref", () => {
    const { kept, dropped } = dedupeCandidates(cands);
    expect(dropped).toBe(1);
    expect(kept.map((c) => c.ref)).toEqual([1, 2, 4]);
  });
  test("slim tree is flat, keeps state, caps names", () => {
    const t = slimTree(dedupeCandidates(cands).kept);
    const lines = t.split("\n");
    expect(lines.every((l) => l.startsWith("  ["))).toBe(true);
    expect(lines[1]).toContain('="bmw"');
    expect(lines[2].length).toBeLessThan(130);
    expect(lines[2]).toContain("…");
  });
  test("candKey is role+name, independent of ref", () => {
    expect(candKey({ role: "button", name: "X" })).toBe(candKey({ role: "button", name: "X" }));
    expect(candKey({ role: "link", name: "X" })).not.toBe(candKey({ role: "button", name: "X" }));
  });
});

import { lexicalMatch, buildState } from "../bridge/jev";
import { normTarget } from "../bridge/db";
describe("lexical fast path", () => {
  const cands = parseCandidates(`URL: x
  [2] button "Libraries17"
  [3] button "Playlists42"
  [21] button "Meme songs69"
  [47] textbox "Search all music..."
  [49] button "Settings"
  [68] button "Meme songs69 tracks"`);
  test("target that spells the element's name resolves without Jev", () => {
    expect(lexicalMatch("the Playlists section tab", cands)?.ref).toBe(3);
    expect(lexicalMatch("open the Libraries tab", cands)?.ref).toBe(2);
  });
  test("only the row whose whole name is spelled matches; a longer sibling name does not compete", () => {
    expect(lexicalMatch("open the Meme songs playlist", cands)?.ref).toBe(21); // "Meme songs69 tracks" is not contained in the target
  });
  test("two distinct elements with the same spelled name → ambiguous → null", () => {
    const two = parseCandidates('  [1] button "Settings"\n  [2] link "Settings"');
    expect(lexicalMatch("open Settings", two)).toBeNull();
  });
  test("relational or descriptive targets go to the model", () => {
    expect(lexicalMatch("the button next to Settings", cands)).toBeNull();
    expect(lexicalMatch("the thing that exports my data", cands)).toBeNull();
    expect(lexicalMatch("not the Settings button", cands)).toBeNull();
    expect(lexicalMatch("mygtukas šalia Settings", cands)).toBeNull();
    expect(lexicalMatch("mygtukas salia Settings", cands)).toBeNull();
  });
  test("short names never match (\"Go\", \"OK\")", () => {
    expect(lexicalMatch("press go", parseCandidates('  [1] button "Go"'))).toBeNull();
    expect(lexicalMatch("press ok", parseCandidates('  [1] button "OK"'))).toBeNull();
  });
});

describe("buildState keeps page text in place, slims controls", () => {
  const tree = `URL: x
  heading "Playlists"
    [1] button "New playlist"
    "42 playlists"
    [2] button "New playlist"
    [3] button "${"x".repeat(200)}"`;
  test("dedupes controls, keeps text between them, caps names", () => {
    const { tree: t, cands, deduped } = buildState({ url: "x", tree });
    expect(deduped).toBe(1);
    expect(cands.map((c) => c.ref)).toEqual([1, 3]);
    const lines = t.split("\n");
    expect(lines[1]).toBe('  heading "Playlists"');
    expect(lines[3]).toBe('  "42 playlists"');
    expect(lines[4].length).toBeLessThan(120);
  });
  test("excluded role+name keys leave both state and candidates", () => {
    const { cands } = buildState({ url: "x", tree, exclude: new Set([candKey({ role: "button", name: "New playlist" })]) });
    expect(cands.map((c) => c.ref)).toEqual([3]);
  });
});

describe("memo target key", () => {
  test("filler words dropped, role words kept", () => {
    expect(normTarget("Open the Playlists tab.")).toBe("playlists tab");
    expect(normTarget("the playlists tab")).toBe("playlists tab");
    expect(normTarget("the search box")).not.toBe(normTarget("the search button"));
  });
});

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveApiKey } from "../bridge/jev";
describe("saveApiKey (bun run setup)", () => {
  const dir = mkdtempSync(join(tmpdir(), "browsteer-key-"));
  const file = join(dir, "nested", "env");

  test("creates the file with only the key line", () => {
    saveApiKey("tsk-one", file);
    expect(readFileSync(file, "utf8")).toBe("TYPESAFE_API_KEY=tsk-one\n");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("replaces the key and keeps every other line", () => {
    writeFileSync(file, "OTHER=1\r\nTYPESAFE_API_KEY=old\nMORE=2\n");
    saveApiKey("tsk-two", file);
    expect(readFileSync(file, "utf8")).toBe("OTHER=1\nMORE=2\nTYPESAFE_API_KEY=tsk-two\n");
  });

  test("refuses a key with spaces or line breaks", () => {
    expect(() => saveApiKey("two words", file)).toThrow();
    expect(() => saveApiKey("a\nTYPESAFE_API_KEY=b", file)).toThrow();
    expect(() => saveApiKey("", file)).toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});

import { findMany, findTarget, foldText, parseTail, lexicalFindResult, LEX_CONFIDENCE } from "../bridge/jev";
import type { Provider } from "../bridge/targeting";

describe("parseCandidates & slimTree: quotes, =value, and *state", () => {
  const COMPLEX_TREE = `URL: https://example.test/form
  [12] button "1 + 1 = 2" *disabled
  [15] textbox "Search = query" =hello world *focused
  [18] checkbox "Accept \\"terms\\"" *checked
  [19] button "Say \\"hi\\"" *expanded *required
  [20] textbox "Path C:\\\\Users\\\\ovi" ="a=b *notstate" *readonly *invalid
  [21] option "Size M" *selected
  [22] button "a =b"
  [23] checkbox *checked *disabled
  [24] textbox "Password" ="••••" (8 chars, hidden) *required
  [25] link "Current page" *current=page`;

  test("parses labels containing =, escaped quotes, backslashes, =value, and *state", () => {
    const cands = parseCandidates(COMPLEX_TREE);
    expect(cands.map((c) => c.ref)).toEqual([12, 15, 18, 19, 20, 21, 22, 23, 24, 25]);

    expect(cands[0]).toMatchObject({ ref: 12, role: "button", name: "1 + 1 = 2", states: ["disabled"] });
    expect(cands[0].value).toBeUndefined();

    expect(cands[1]).toMatchObject({ ref: 15, role: "textbox", name: "Search = query", value: "hello world", states: ["focused"] });

    expect(cands[2]).toMatchObject({ ref: 18, role: "checkbox", name: 'Accept "terms"', states: ["checked"] });
    expect(cands[3]).toMatchObject({ ref: 19, role: "button", name: 'Say "hi"', states: ["expanded", "required"] });
    expect(cands[4]).toMatchObject({ ref: 20, role: "textbox", name: "Path C:\\Users\\ovi", value: "a=b *notstate", states: ["readonly", "invalid"] });
    expect(cands[5]).toMatchObject({ ref: 21, role: "option", name: "Size M", states: ["selected"] });
    expect(cands[6]).toMatchObject({ ref: 22, role: "button", name: "a =b" });
    expect(cands[6].value).toBeUndefined();
    expect(cands[6].states).toBeUndefined();

    expect(cands[7]).toMatchObject({ ref: 23, role: "checkbox", name: "", states: ["checked", "disabled"] });
    expect(cands[8]).toMatchObject({ ref: 24, role: "textbox", name: "Password", value: "••••", states: ["required"] });
    expect(cands[9]).toMatchObject({ ref: 25, role: "link", name: "Current page", states: ["current=page"] });
  });

  test("parseTail handles arithmetic unquoted values alongside *state", () => {
    expect(parseTail("=2 * 3 *focused")).toEqual({ value: "2 * 3", rawValue: "=2 * 3", states: ["focused"] });
    expect(parseTail('*checked ="x = y" *disabled')).toEqual({ value: "x = y", rawValue: '="x = y"', states: ["checked", "disabled"] });
  });

  test("slimTree preserves *states and =values without corrupting quoted labels and round-trips", () => {
    const cands = parseCandidates(COMPLEX_TREE);
    const slim = slimTree(cands);
    const lines = slim.split("\n");

    expect(lines[0]).toBe('  [12] button "1 + 1 = 2" *disabled');
    expect(lines[1]).toBe('  [15] textbox "Search = query" =hello world *focused');
    expect(lines[2]).toBe('  [18] checkbox "Accept \\"terms\\"" *checked');
    expect(lines[3]).toBe('  [19] button "Say \\"hi\\"" *expanded *required');
    expect(lines[4]).toBe('  [20] textbox "Path C:\\\\Users\\\\ovi" ="a=b *notstate" *readonly *invalid');
    expect(lines[5]).toBe('  [21] option "Size M" *selected');
    expect(lines[6]).toBe('  [22] button "a =b"');
    expect(lines[7]).toBe('  [23] checkbox "" *checked *disabled');
    expect(lines[9]).toBe('  [25] link "Current page" *current=page');

    // Round-trip through parseCandidates
    const reparsed = parseCandidates(slim);
    expect(reparsed.length).toBe(cands.length);
    for (let i = 0; i < cands.length; i++) {
      expect(reparsed[i].ref).toBe(cands[i].ref);
      expect(reparsed[i].role).toBe(cands[i].role);
      expect(reparsed[i].name).toBe(cands[i].name);
      expect(reparsed[i].value).toBe(cands[i].value);
      expect(reparsed[i].states).toEqual(cands[i].states);
    }
  });

  test("buildState parses =, escaped quotes, and *states identically", () => {
    const { tree, cands } = buildState({ url: "https://example.test", tree: COMPLEX_TREE });
    expect(cands[0]).toMatchObject({ ref: 12, name: "1 + 1 = 2", states: ["disabled"] });
    expect(cands[2]).toMatchObject({ ref: 18, name: 'Accept "terms"', states: ["checked"] });
    expect(tree).toContain('[12] button "1 + 1 = 2" *disabled');
    expect(tree).toContain('[18] checkbox "Accept \\"terms\\"" *checked');
  });
});

describe("lexicalMatch upgraded local finder", () => {
  test("exact match and role-synonym expansion", () => {
    const cands = parseCandidates(`URL: https://shop.example
  [1] link "Home"
  [2] button "Search"
  [3] textbox "Search"
  [4] combobox "Country"
  [5] checkbox "Dark mode"
  [6] button "Submit"
  [7] link "Pricing"`);

    expect(lexicalMatch("search box", cands)?.ref).toBe(3);
    expect(lexicalMatch("search input", cands)?.ref).toBe(3);
    expect(lexicalMatch("search field", cands)?.ref).toBe(3);
    expect(lexicalMatch("search button", cands)?.ref).toBe(2);
    expect(lexicalMatch("country dropdown", cands)?.ref).toBe(4);
    expect(lexicalMatch("country select", cands)?.ref).toBe(4);
    expect(lexicalMatch("dark mode toggle", cands)?.ref).toBe(5);
    expect(lexicalMatch("dark mode switch", cands)?.ref).toBe(5);
    expect(lexicalMatch("submit btn", cands)?.ref).toBe(6);
    expect(lexicalMatch("pricing anchor", cands)?.ref).toBe(7);

    // Search box against longer label "Search all music..."
    const musicCands = parseCandidates(`URL: https://music.ovi.lt
  [2] button "Libraries17"
  [47] textbox "Search all music..."
  [49] button "Settings"`);
    expect(lexicalMatch("the search box", musicCands)?.ref).toBe(47);
  });

  test("Lithuanian and accented diacritic folding matches both directions", () => {
    expect(foldText("ĄČĘĖĮŠŲŪŽ ąčęėįšųūž")).toBe("aceeisuuz aceeisuuz");

    const lt = parseCandidates(`URL: https://parduotuve.lt
  [1] button "Pirkti dabar"
  [2] link "Krepšelis"
  [3] button "Apmokėti"
  [4] textbox "Paieška"
  [5] button "Ištrinti sąrašą"
  [6] link "Krepselis archive"`);

    expect(lexicalMatch("pirkti", lt)?.ref).toBe(1);
    expect(lexicalMatch("krepselis", lt)?.ref).toBe(2);
    expect(lexicalMatch("krepšelis", lt)?.ref).toBe(2);
    expect(lexicalMatch("apmoketi", lt)?.ref).toBe(3);
    expect(lexicalMatch("paieska", lt)?.ref).toBe(4);
    expect(lexicalMatch("istrinti sarasa", lt)?.ref).toBe(5);

    const ascii = parseCandidates(`URL: https://example.lt
  [1] link "Krepselis"
  [2] button "Resume"`);
    expect(lexicalMatch("krepšelis", ascii)?.ref).toBe(1);
    expect(lexicalMatch("résumé", ascii)?.ref).toBe(2);
  });

  test("typo tolerance: edit-distance-1 for words >= 4 chars", () => {
    const cands = parseCandidates(`URL: https://example.test
  [1] button "Submit"
  [2] button "Cancel"
  [3] textbox "Search"
  [4] link "Settings"`);

    expect(lexicalMatch("submt", cands)?.ref).toBe(1);       // deletion
    expect(lexicalMatch("submitt", cands)?.ref).toBe(1);     // insertion
    expect(lexicalMatch("submat", cands)?.ref).toBe(1);      // substitution
    expect(lexicalMatch("sumbit", cands)?.ref).toBe(1);      // transposition
    expect(lexicalMatch("serach box", cands)?.ref).toBe(3);  // transposition + role
    expect(lexicalMatch("setings", cands)?.ref).toBe(4);     // deletion
  });

  test("state-hint awareness disambiguates checked, disabled, expanded", () => {
    const cands = parseCandidates(`URL: https://example.test
  [1] checkbox "Size M"
  [2] checkbox "Size M" *checked
  [3] button "Submit"
  [4] button "Submit" *disabled
  [5] button "Details"
  [6] button "Details" *expanded`);

    expect(lexicalMatch("checked Size M", cands)?.ref).toBe(2);
    expect(lexicalMatch("unchecked Size M", cands)?.ref).toBe(1);
    expect(lexicalMatch("Size M", cands)).toBeNull(); // ambiguous without state hint

    expect(lexicalMatch("disabled Submit", cands)?.ref).toBe(4);
    expect(lexicalMatch("enabled Submit", cands)?.ref).toBe(3);

    expect(lexicalMatch("expanded Details", cands)?.ref).toBe(6);
    expect(lexicalMatch("collapsed Details", cands)?.ref).toBe(5);
  });

  test("disambiguation among multiple candidates", () => {
    const cands = parseCandidates(`URL: https://example.test
  [1] button "Delete"
  [2] button "Delete account"
  [3] button "Settings"
  [4] link "Settings"`);

    expect(lexicalMatch("Delete account", cands)?.ref).toBe(2);
    expect(lexicalMatch("Settings button", cands)?.ref).toBe(3);
    expect(lexicalMatch("Settings link", cands)?.ref).toBe(4);
    expect(lexicalMatch("Settings", cands)).toBeNull();
  });

  test("fast on 500 candidates (< 5 ms, zero deps)", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `  [${i + 1}] button "Action item ${i + 1}"`);
    lines[342] = '  [343] textbox "Krepšelis paieška" *focused';
    const cands = parseCandidates(lines.join("\n"));
    // Warm JIT once
    lexicalMatch("krepselis paieska", cands);
    const t0 = performance.now();
    const hit = lexicalMatch("krepselis paieska", cands);
    const elapsed = performance.now() - t0;
    expect(hit?.ref).toBe(343);
    expect(elapsed).toBeLessThan(5);
  });

  test("RELATIONAL_RE allows common form/button labels (First name, Last name, Not now, etc.)", () => {
    const cands = parseCandidates(`URL: https://example.test/signup
  [1] textbox "First name"
  [2] textbox "Last name"
  [3] button "Not now"
  [4] button "Not interested"
  [5] button "Last updated"
  [6] checkbox "Do not track"`);

    expect(lexicalMatch("First name", cands)).toMatchObject({ ref: 1, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
    expect(lexicalMatch("First name field", cands)).toMatchObject({ ref: 1, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
    expect(lexicalMatch("Last name", cands)).toMatchObject({ ref: 2, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
    expect(lexicalMatch("Last name input", cands)).toMatchObject({ ref: 2, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
    expect(lexicalMatch("Not now", cands)).toMatchObject({ ref: 3, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
    expect(lexicalMatch("Not interested", cands)).toMatchObject({ ref: 4, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
    expect(lexicalMatch("Last updated", cands)).toMatchObject({ ref: 5, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
    expect(lexicalMatch("Do not track", cands)).toMatchObject({ ref: 6, exact: true, confidence: LEX_CONFIDENCE.exact, calibrated: false });
  });

  test("RELATIONAL_RE still rejects positional, spatial/comparative, ordinal, and negated selector phrases", () => {
    const cands = parseCandidates(`URL: https://example.test/results
  [1] link "Search result"
  [2] button "Item"
  [3] link "Cheapest listing"
  [4] checkbox "Accept terms" *checked
  [5] button "Submit"`);

    expect(lexicalMatch("first search result", cands)).toBeNull();
    expect(lexicalMatch("last item", cands)).toBeNull();
    expect(lexicalMatch("cheapest listing below", cands)).toBeNull();
    expect(lexicalMatch("not checked", cands)).toBeNull();
    expect(lexicalMatch("Accept terms not checked", cands)).toBeNull();
    expect(lexicalMatch("2nd item", cands)).toBeNull();
    expect(lexicalMatch("3rd result", cands)).toBeNull();
    expect(lexicalMatch("#2 item", cands)).toBeNull();
    expect(lexicalMatch("nth row", cands)).toBeNull();
    expect(lexicalMatch("item without badge", cands)).toBeNull();
    expect(lexicalMatch("other than Submit", cands)).toBeNull();
    expect(lexicalMatch("except Submit", cands)).toBeNull();
  });

  test("honest confidence and calibration: typo < exact < 1.0, calibrated: false", () => {
    const cands = parseCandidates(`URL: https://example.test
  [1] button "Submit"
  [2] button "Pirkti dabar"
  [3] textbox "Search all music..."
  [4] link "Settings"`);

    const exactHit = lexicalMatch("Submit", cands)!;
    const typoHit = lexicalMatch("submt", cands)!;
    const fuzzyHit = lexicalMatch("pirkti", cands)!;
    const partialBoxHit = lexicalMatch("the search box", cands)!;

    expect(exactHit).toMatchObject({ ref: 1, exact: true, matchKind: "exact", confidence: 0.95, calibrated: false });
    expect(typoHit).toMatchObject({ ref: 1, exact: false, matchKind: "typo", calibrated: false });
    expect(fuzzyHit).toMatchObject({ ref: 2, exact: false, matchKind: "fuzzy", calibrated: false });
    expect(partialBoxHit).toMatchObject({ ref: 3, exact: false, matchKind: "fuzzy", calibrated: false });

    expect(typoHit.confidence).toBeLessThanOrEqual(LEX_CONFIDENCE.typoMax);
    expect(fuzzyHit.confidence).toBeLessThanOrEqual(LEX_CONFIDENCE.fuzzyMax);
    expect(partialBoxHit.confidence).toBeLessThanOrEqual(LEX_CONFIDENCE.fuzzyMax);
    expect(typoHit.confidence).toBeLessThan(exactHit.confidence);
    expect(exactHit.confidence).toBeLessThan(1.0);

    // lexicalFindResult preserves honest confidence & calibrated: false
    const exactRes = lexicalFindResult("Submit", exactHit, cands.length);
    expect(exactRes).toMatchObject({ confidence: 0.95, calibrated: false, model: "lexical", provider: "lexical" });
    expect(exactRes.ranked[0].p).toBe(0.95);

    const typoRes = lexicalFindResult("submt", typoHit, cands.length);
    expect(typoRes.calibrated).toBe(false);
    expect(typoRes.confidence).toBe(typoHit.confidence);
    expect(typoRes.confidence).toBeLessThanOrEqual(LEX_CONFIDENCE.typoMax);
    expect(typoRes.ranked[0].p).toBe(typoHit.confidence);
  });
});

describe("findMany multi-batch tournament safety", () => {
  const bigTree = Array.from({ length: 300 }, (_, i) => `  [${i + 1}] button "Item ${i + 1}"`).join("\n");

  function mockProvider(handler: (callIndex: number, questions: Record<string, any>) => Record<string, any>): { provider: Provider; calls: number } {
    const tracker = { calls: 0 };
    const provider: Provider = {
      kind: "typesafe",
      label: "mock",
      host: "mock.local",
      model: "mock-1",
      local: true,
      warm: async () => {},
      systemOne: async ({ questions }) => {
        const idx = tracker.calls++;
        return {
          answers: handler(idx, questions),
          model: "mock-1",
          calibrated: true,
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    };
    return { provider, get calls() { return tracker.calls; } };
  }

  test("unknown ref in batch probabilities is skipped without throwing in tournament", async () => {
    const m = mockProvider((call, qs) => {
      if (call === 0) {
        return {
          exists_0: { noul: 0.9 },
          // Batch 0 returns an unknown ref "99999" plus a valid ref "42"
          where_0_0: { confidence: 0.8, probabilities: { "99999": 0.6, "42": 0.4 } },
          // Batch 1 returns a valid ref "270"
          where_0_1: { confidence: 0.9, probabilities: { "270": 0.9 } },
        };
      }
      // Round 2 should only contain valid survivors (42 and 270), never 99999
      expect(qs.where_0).toBeDefined();
      return {
        where_0: { confidence: 0.95, probabilities: { "270": 0.95, "42": 0.05 } },
      };
    });

    const res = await findTarget({ target: "Item 270", url: "https://example.test", tree: bigTree, provider: m.provider });
    expect(m.calls).toBe(2);
    expect(res.ranked[0]).toMatchObject({ ref: 270, role: "button", name: "Item 270" });
    expect(res.confidence).toBeCloseTo(0.95, 5);
  });

  test("all unknown refs or empty batch probabilities safely skip round 2 without throwing", async () => {
    const m = mockProvider(() => ({
      exists_0: { noul: 0.1 },
      where_0_0: { confidence: 0, probabilities: { "99999": 1.0 } },
      where_0_1: { confidence: 0, probabilities: {} },
    }));

    const res = await findTarget({ target: "Ghost", url: "https://example.test", tree: bigTree, provider: m.provider });
    expect(m.calls).toBe(1);
    expect(res.confidence).toBe(0);
    expect(res.ranked).toEqual([]);
  });

  test("multi-target tournament where one target has 0 valid survivors and another succeeds", async () => {
    const m = mockProvider((call, qs) => {
      if (call === 0) {
        return {
          exists_0: { noul: 0.9 },
          exists_1: { noul: 0.1 },
          where_0_0: { confidence: 0.8, probabilities: { "10": 0.8 } },
          where_0_1: { confidence: 0.2, probabilities: { "260": 0.2 } },
          where_1_0: { confidence: 0, probabilities: { "88888": 1.0 } },
          where_1_1: { confidence: 0, probabilities: {} },
        };
      }
      expect(qs.where_0).toBeDefined();
      expect(qs.where_1).toBeUndefined();
      return {
        where_0: { confidence: 0.92, probabilities: { "10": 0.92 } },
      };
    });

    const [r0, r1] = await findMany({ targets: ["Item 10", "Missing"], url: "https://example.test", tree: bigTree, provider: m.provider });
    expect(m.calls).toBe(2);
    expect(r0.ranked[0]).toMatchObject({ ref: 10, name: "Item 10" });
    expect(r1.confidence).toBe(0);
    expect(r1.ranked).toEqual([]);
  });
});

describe("Round 5 buildState & trimState polish", () => {
  test("buildState keeps an enabled button even when an earlier disabled twin has the same label", () => {
    const tree = `URL: https://example.test/form
  [1] button "Submit" *disabled
  [2] button "Submit"
  [3] button "Submit"`;
    const { tree: out, cands, deduped } = buildState({ url: "https://example.test/form", tree });
    expect(cands.map((c) => c.ref)).toEqual([1, 2]);
    expect(deduped).toBe(1); // [3] deduped against [2], but [2] NOT dropped against disabled [1]!
    expect(out).toContain('[1] button "Submit" *disabled');
    expect(out).toContain('[2] button "Submit"');
  });

  test("trimState does not clip 1 character when a single truncated line has no newline", () => {
    const oneLine = '[1] button "' + "a".repeat(200) + '"';
    const trimmed = trimState(oneLine, 50);
    expect(trimmed).toBe(oneLine.slice(0, 50));
    expect(trimmed.length).toBe(50);
  });
});
