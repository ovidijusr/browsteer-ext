// Unit tests for the snapshot core. Runs under happy-dom, no browser needed:
//   bun test
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { listingPage, searchResultsPage } from "./fixtures";
import {
  snapshot, collectLinks, factorUrls, accessibleName, formReport,
  getRef, resolveRef, assignRef, docEpoch, isVisible, globToRegex, pickFilter,
  isSensitiveField, checkRefIdentity,
  type Filter,
} from "../extension/src/snapshot";
import { scan, typeInto, editableIn, clickAt } from "../extension/src/fallback";
import { needsGuard } from "../extension/src/risk";

const LISTING_URL = "https://suchen.mobile.de/fahrzeuge/details.html?id=453073528";
const SEARCH_URL = "https://suchen.mobile.de/fahrzeuge/search.html?vc=Car&sb=p";

function docOf(html: string, url: string): Document {
  const win = new Window({ url });
  win.document.write(html);
  return win.document as unknown as Document;
}

const lines = (s: string) => s.split("\n").filter((l) => l.trim().length > 0);

describe("run collapsing", () => {
  test("collapses the 31 gallery thumbnails into one ranged line", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc);
    const collapsedLine = lines(r.tree).find((l) => l.includes("collapsed"));
    expect(collapsedLine).toBeDefined();
    expect(collapsedLine).toContain("×31");
    expect(collapsedLine).toContain("Weiter 1…Weiter 31");
    expect(r.collapsed).toBe(30); // 31 lines → 1
  });

  test("every ref inside a collapsed range is still individually addressable", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc);
    const m = lines(r.tree).find((l) => l.includes("collapsed"))!.match(/\[(\d+)-(\d+)\]/);
    expect(m).not.toBeNull();
    const [, a, b] = m!;
    expect(Number(b) - Number(a) + 1).toBe(31);
    // and the range is inside the reported ref count, i.e. refs were really assigned
    expect(Number(b)).toBeLessThanOrEqual(r.count);
  });

  test("leaves short runs alone (4 identical buttons stay visible)", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc);
    const recos = lines(r.tree).filter((l) => l.includes("Weitere Fahrzeugempfehlungen anzeigen"));
    expect(recos.length).toBe(4);
  });

  test("never folds search-result cards, whose digits are the information", () => {
    // Regression: every listing digit-normalises to the same skeleton
    // ("BMW i4 M50 … #.### € … #.### km"), so shape-equality alone would have
    // collapsed 20 distinct cars into a single line.
    const doc = docOf(searchResultsPage(20), SEARCH_URL);
    const r = snapshot(doc);
    expect(r.collapsed).toBe(0);
    expect(r.tree).not.toContain("collapsed");
    expect(lines(r.tree).filter((l) => l.includes("M50 xDrive Variant")).length).toBe(20);
    expect(r.tree).toContain("Variant 7");
  });

  test("raw:true disables collapsing", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc, { collapse: false, dedup: false, chrome: false });
    expect(r.collapsed).toBe(0);
    expect(r.tree).not.toContain("collapsed");
    expect(lines(r.tree).filter((l) => /"Weiter \d+"/.test(l)).length).toBe(31);
  });
});

describe("subtree dedup", () => {
  test("replaces the second verbatim financing block with a marker", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc);
    const markers = lines(r.tree).filter((l) => l.includes("identical to an earlier block"));
    expect(markers.length).toBe(1);
    expect(r.deduped).toBeGreaterThan(5);
    // the first copy survives in full
    expect(r.tree).toContain("Gaukite paskolos pasiūlymą");
  });

  test("an elided block keeps its refs, so a repeated table stays reachable", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc);
    const marker = lines(r.tree).find((l) => l.includes("identical to an earlier block"))!;
    const m = marker.match(/refs \[(\d+)-(\d+)\] still clickable/);
    expect(m).not.toBeNull();
    // the duplicate financing block has 4 controls (2 sliders, a text input, a
    // select) plus its button — all still addressable
    expect(Number(m![2]) - Number(m![1]) + 1).toBe(5);
    expect(Number(m![2])).toBeLessThanOrEqual(r.count);
  });

  test("does not dedup blocks that differ in their text", () => {
    // Same structure, different values — must both survive.
    const html = `<!doctype html><html><body>
      <article><h2>A</h2><p>one</p><p>two</p></article>
      <article><h2>B</h2><p>three</p><p>four</p></article>
    </body></html>`;
    const r = snapshot(docOf(html, LISTING_URL));
    expect(r.deduped).toBe(0);
    expect(r.tree).toContain('"three"');
  });

  test("raw:true disables dedup", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc, { collapse: false, dedup: false, chrome: false });
    expect(r.deduped).toBe(0);
    expect(r.tree).not.toContain("identical to an earlier block");
  });
});

describe("universal chrome", () => {
  test("drops the footer and the Google Maps widget, and reports the count", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc);
    expect(r.chrome).toBe(2); // <footer> + .gm-style
    expect(r.tree).not.toContain("Rechtliches 1");
    expect(r.tree).not.toContain("Kartensteuerung 1");
    // content that merely sits near them is untouched
    expect(r.tree).toContain("Zur Homepage des Händlers");
  });

  test("raw:true brings the chrome back", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc, { chrome: false, collapse: false, dedup: false });
    expect(r.chrome).toBe(0);
    expect(r.tree).toContain("Rechtliches 1");
    expect(r.tree).toContain("Kartensteuerung 1");
  });
});

describe("nothing meaningful is lost", () => {
  test("the facts a buyer actually needs survive all three passes", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = snapshot(doc);
    for (const needle of [
      "Batterie-Information", "93 %", "Sehr gut", "Bis 05/2031 oder 160.000 km",
      "83 kWh", "67.675 km", "400 kW (544 PS)", "46.940 €", "39.445 € (Netto)",
      "Anhängerkupplung schwenkbar", "Head-Up Display", "Laserlicht", "Beheizbares Lenkrad",
    ]) {
      expect(r.tree).toContain(needle);
    }
  });
});

describe("url factoring", () => {
  test("hoists the shared head and tail", () => {
    const urls = [
      "https://x.de/details.html?id=111&con=USED&refId=abc",
      "https://x.de/details.html?id=222&con=USED&refId=abc",
      "https://x.de/details.html?id=333&con=USED&refId=abc",
    ];
    const { prefix, suffix, mids } = factorUrls(urls);
    expect(prefix).toBe("https://x.de/details.html?id=");
    expect(suffix).toBe("&con=USED&refId=abc");
    expect(mids).toEqual(["111", "222", "333"]);
    // rebuilding must be lossless
    expect(mids.map((m) => prefix + m + suffix)).toEqual(urls);
  });

  test("does not bother when there is nothing to share", () => {
    const { prefix, mids } = factorUrls(["https://a.com/1", "https://b.org/2"]);
    expect(prefix).toBe("");
    expect(mids).toEqual(["https://a.com/1", "https://b.org/2"]);
  });

  test("handles a single url", () => {
    const { prefix, mids } = factorUrls(["https://a.com/1"]);
    expect(prefix).toBe("");
    expect(mids).toEqual(["https://a.com/1"]);
  });
});

describe("extraction rows carry hrefs", () => {
  const filter: Filter = {
    name: "mobile-de-srp",
    match: "suchen.mobile.de/fahrzeuge/search.html*",
    extract: {
      item: ".mN_WC",
      fields: [
        { name: "title", sel: ".dc_Br" },
        { name: "price", sel: "[data-testid=price-label]" },
        { name: "specs", sel: "[data-testid=listing-details-attributes]" },
      ],
    },
  };

  test("appends a url column and factors the shared parts into the legend", () => {
    const doc = docOf(searchResultsPage(20), SEARCH_URL);
    const r = snapshot(doc, { filters: [filter] });
    expect(r.extracted).toBe(true);
    expect(r.count).toBe(20);

    const out = lines(r.tree);
    expect(out[0]).toContain("id;title;price;specs;url");
    expect(out[1]).toContain("# url = ");

    // The per-row url is just the differing part…
    const firstRow = out[2];
    expect(firstRow.startsWith("[1] ")).toBe(true);
    const cols = firstRow.replace(/^\[1\] /, "").split(";");
    expect(cols[0]).toBe("M50 xDrive Variant 1");
    const mid = cols[cols.length - 1];
    expect(mid.length).toBeLessThan(20);

    // …and rebuilding it from the legend yields a working absolute URL.
    const [, prefix, suffix] = out[1].match(/# url = "(.*)" \+ <url> \+ "(.*)"/)!;
    const rebuilt = prefix + mid + suffix;
    expect(rebuilt).toContain("https://suchen.mobile.de/fahrzeuge/details.html?id=459000000");
    expect(rebuilt).toContain("refId=7c8ee30a-77c4-37db-eb21-97fa9b2b3299");
  });

  test("the url column costs far less than printing whole urls", () => {
    const doc = docOf(searchResultsPage(20), SEARCH_URL);
    const withHref = snapshot(doc, { filters: [filter] }).tree.length;
    // What it would cost if every row carried its full absolute URL.
    const full = Array.from(doc.querySelectorAll(".mN_WC a[href]"))
      .reduce((n, a) => n + (a as HTMLAnchorElement).href.length, 0);
    expect(full).toBeGreaterThan(3000);
    // the whole table, urls included, is smaller than the urls alone would be
    expect(withHref).toBeLessThan(full);
  });
});

describe("browser_links", () => {
  test("returns label → url pairs with the shared parts hoisted", () => {
    const doc = docOf(listingPage(), LISTING_URL);
    const r = collectLinks(doc);
    const reco = r.links.find((l) => l.text.includes("eDrive40"));
    expect(reco).toBeDefined();
    expect(r.prefix + reco!.url + r.suffix).toBe(
      "https://suchen.mobile.de/fahrzeuge/details.html?id=111111111&con=USED&refId=abc"
    );
  });

  test("can be scoped to one subtree", () => {
    const doc = docOf(searchResultsPage(20), SEARCH_URL);
    const card = doc.querySelector(".mN_WC") as Element;
    const r = collectLinks(doc, { root: card });
    expect(r.total).toBe(1);
  });

  test("honours the limit and reports the true total", () => {
    const doc = docOf(searchResultsPage(20), SEARCH_URL);
    const r = collectLinks(doc, { limit: 5 });
    expect(r.links.length).toBe(5);
    expect(r.total).toBe(21); // 20 cards + the footer link
  });
});

describe("image-only control naming", () => {
  const nameOf = (html: string) => {
    const doc = docOf(`<body>${html}</body>`, "https://example.com/");
    return accessibleName(doc.querySelector("a, button") as Element);
  };

  // Regression: a real itch.io devlog figure printed as a bare `[18] link`
  // even though its <img> carried alt="Depth buffer".
  test("a link wrapping an <img> borrows the img's alt", () => {
    expect(
      nameOf(`<a href="/z"><img title="Depth buffer" alt="Depth buffer" src="z.png"></a>`)
    ).toBe("Depth buffer");
  });

  test("falls back to the img's title when alt is empty", () => {
    expect(nameOf(`<a href="/z"><img alt="" title="Sea floor" src="z.png"></a>`)).toBe("Sea floor");
  });

  test("an icon button borrows its inline svg's <title>", () => {
    expect(nameOf(`<button><svg><title>Close</title><path d="M0 0"/></svg></button>`)).toBe("Close");
  });

  test("an aria-label on a descendant is used when there is no img or svg", () => {
    expect(nameOf(`<a href="/z"><span aria-label="Play" class="i"></span></a>`)).toBe("Play");
  });

  test("the control's own text still wins over descendant labels", () => {
    expect(nameOf(`<a href="/z">Read more<img alt="arrow" src="z.png"></a>`)).toBe("Read more");
  });

  test("an unlabelled image-only link is still nameless (no invented text)", () => {
    expect(nameOf(`<a href="/z"><img src="z.png"></a>`)).toBe("");
  });

  test("aria-label on the control itself keeps precedence", () => {
    expect(nameOf(`<a href="/z" aria-label="Home"><img alt="logo" src="z.png"></a>`)).toBe("Home");
  });
});

// ANA signup (2026-10): submit stayed disabled; the snapshot showed checkboxes as
// ="on" whatever their state and hid the real <select> behind a custom dropdown.
describe("form state", () => {
  const ANA = `<form id="registerForm">
    <label for="last">Family/Last name</label><input id="last" name="apiNameEng" aria-required="true" value="REIPSLEGER">
    <ul><li><input type="radio" name="apiDori" id="jp" value="JP"><label for="jp">Japan</label></li>
        <li><input type="radio" name="apiDori" id="out" value="A" checked><label for="out">Outside of Japan</label></li></ul>
    <div class="asw-form-select__inner">
      <label tabindex="0" for="apiCountryDistrict">Country/Region</label>
      <select id="apiCountryDistrict" name="apiCountryDistrict" style="display:none" required>
        <option value="" selected disabled>Country/Region</option><option value="LT">LITHUANIA</option>
      </select>
    </div>
    <div class="field"><label for="st">State/Prefecture</label><input id="st" name="apiCityNamOthers" value="Vilniaus m" maxlength="10">
      <p role="alert">Half-width letters and digits only</p></div>
    <label for="pw">Web password</label><input id="pw" type="password" name="apiWebPswd" value="secret123">
    <input type="checkbox" id="agree" name="agreement" checked><label for="agree">I agree to the terms</label>
    <input type="checkbox" id="pp" name="privacyPolicy"><label for="pp">I agree to the Privacy Policy</label>
    <input type="submit" id="registerSubmit" value="Go to Confirmation" disabled>
  </form>`;
  const URL_ = "https://www.ana.co.jp/en/jp/amc/signup/";

  test("snapshot shows *checked, not the meaningless value 'on'", () => {
    const r = snapshot(docOf(ANA, URL_), { interactiveOnly: true });
    const agree = lines(r.tree).find((l) => l.includes("I agree to the terms"))!;
    const pp = lines(r.tree).find((l) => l.includes("Privacy Policy"))!;
    expect(agree).toContain("*checked");
    expect(agree).not.toContain('="on"');
    expect(pp).not.toContain("*checked");
    expect(lines(r.tree).find((l) => l.includes("Outside of Japan"))).toContain("*checked");
  });

  test("form report flags the empty hidden select, the error text and the disabled submit", () => {
    const r = formReport(docOf(ANA, URL_));
    const t = r.text;
    expect(t).toContain("form#registerForm");
    const country = t.split("\n").find((l) => l.includes("Country/Region"))!;
    expect(country).toContain("nothing chosen");
    expect(country).toContain("⚠ required but empty");
    expect(country).toMatch(/open it via \[\d+\]/);
    expect(t.split("\n").find((l) => l.includes("State/Prefecture"))).toContain('⚠ "Half-width letters and digits only"');
    expect(t).toContain("maxlength=10");
    expect(t).toMatch(/radio group \(apiDori\): .*Outside of Japan \*checked/);
    expect(t.split("\n").find((l) => l.includes("Privacy Policy"))).toContain("unchecked");
    expect(t).toContain("•••• (9 chars)");
    expect(t).not.toContain("secret123");
    expect(t).toMatch(/→ submit \[\d+\] "Go to Confirmation" \*disabled/);
    expect(r.problems).toBe(2);
  });

  test("a field's error is not borrowed by its neighbour", () => {
    const r = formReport(docOf(ANA, URL_));
    expect(r.text.split("\n").find((l) => l.includes("Family/Last name"))).not.toContain("⚠");
  });

  test("refs from the form report resolve to the real controls", () => {
    const doc = docOf(ANA, URL_);
    const r = formReport(doc);
    const ref = Number(r.text.split("\n").find((l) => l.includes("Country/Region"))!.match(/\[(\d+)\]/)![1]);
    expect(getRef(ref)?.id).toBe("apiCountryDistrict");
  });

  test("hint fires when submit is disabled and nothing is flagged", () => {
    const html = `<form><input name="a" value="x"><button disabled>Go</button></form>`;
    expect(formReport(docOf(html, URL_)).text).toContain("page validates in JS");
  });
});

describe("pointer-only controls", () => {
  // usjticketing.com (Element Plus, 2026-10): the month arrow is a bare <img>, the
  // day is a <div> inside a <td>; only `cursor: pointer` says they are clickable.
  const page = `<body>
    <style>.arrow { cursor: pointer } .cal .day:hover { cursor: pointer } .card { cursor: pointer }</style>
    <p><img class="arrow" src="https://cdn.example/usj/image/right_arrows.png"><span>October 2026</span></p>
    <table class="cal"><tr><td><div class="day"><p>15</p><p>9,400</p></div></td><td><div><p>16</p></div></td></tr></table>
    <div class="card"><a href="/x">Real link</a> some card text</div>
  </body>`;

  test("a cursor:pointer <img> and a hover-only-pointer calendar day get refs, named from file name and text", () => {
    const r = snapshot(docOf(page, "https://www.usjticketing.com/"), { interactiveOnly: true });
    expect(r.tree).toContain('clickable "right_arrows"');
    expect(r.tree).toContain('clickable "15 9,400"');
    expect(r.tree).not.toContain('"16"');
  });

  test("a pointer wrapper around a real link stays a wrapper; the link keeps its ref", () => {
    const r = snapshot(docOf(page, "https://www.usjticketing.com/"), { interactiveOnly: true });
    expect(r.tree).toContain('link "Real link"');
    expect(r.tree).not.toContain("some card text");
  });

  test("children inheriting the pointer cursor are not refs of their own", () => {
    const r = snapshot(docOf(page, "https://www.usjticketing.com/"), { interactiveOnly: true });
    expect(lines(r.tree).filter((l) => l.includes("clickable")).length).toBe(2);
  });
});

describe("labels standing in for hidden radios", () => {
  test("a pointer label whose radio is hidden becomes the clickable day", () => {
    const doc = docOf(`<body><style>label { cursor: pointer } input.h { display: none }</style>
      <table><tr><td><input class="h" type="radio" name="d" id="d17"><label for="d17">17</label></td></tr></table>
      <input type="checkbox" id="ok"><label for="ok">I agree</label></body>`, "https://teamlabplanets.dmm.com/en/");
    const r = snapshot(doc, { interactiveOnly: true });
    expect(r.tree).toContain('clickable "17"');
    expect(r.tree).not.toContain('clickable "I agree"');   // visible checkbox keeps its own ref
  });
});

describe("open shadow roots", () => {
  test("controls inside a web component's shadow tree get refs, slotted text shows once", () => {
    const doc = docOf(`<body><my-field><span>Visitor name</span></my-field></body>`, "https://store.example/");
    const host = doc.querySelector("my-field")!;
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<label for="i">First name</label><input id="i"><slot></slot>`;
    const r = snapshot(doc, {});
    expect(r.tree).toContain('textbox "First name"');
    expect(lines(r.tree).filter((l) => l.includes("Visitor name")).length).toBe(1);
  });
});

describe("typing fallback", () => {
  test("a custom-element host resolves to the input in its shadow root, and typed text sticks", () => {
    const doc = docOf(`<body><gds-input></gds-input></body>`, "https://store.example/");
    const host = doc.querySelector("gds-input")!;
    host.attachShadow({ mode: "open" }).innerHTML = `<input id="fn">`;
    const seen: string[] = [];
    host.shadowRoot!.querySelector("input")!.addEventListener("input", (e: any) => seen.push(e.target.value));
    expect(editableIn(host).id).toBe("fn");
    const r = typeInto(host, "Augustina");
    expect(r.stuck).toBe(true);
    expect(seen.at(-1)).toBe("Augustina");
  });

  test("refuses a ref with no text field instead of typing into nothing", () => {
    const doc = docOf(`<body><div id="d">x</div></body>`, "https://store.example/");
    expect(() => editableIn(doc.getElementById("d")!)).toThrow(/no text field/);
  });
});

describe("passwords stay in the page", () => {
  test("a filled password field shows that it is filled, never what with", () => {
    const doc = docOf(`<body><main><label>Email <input type="email" value="a@b.example"></label>
      <label>Password <input type="password" value="hunter2secret"></label></main></body>`, "https://a.example/login");
    const r = snapshot(doc, {});
    expect(r.tree).toContain("a@b.example");
    expect(r.tree).not.toContain("hunter2secret");
    expect(r.tree).toContain("13 chars, hidden");
    expect(formReport(doc, {}).text).not.toContain("hunter2secret");
  });
});

describe("stable monotonic lifetime refs (C1)", () => {
  const refFor = (tree: string, label: string): number => {
    const line = lines(tree).find((l) => /\[\d+\]/.test(l) && l.includes(`"${label}"`));
    expect(line).toBeDefined();
    return Number(line!.match(/\[(\d+)\]/)![1]);
  };

  test("same element keeps its ref across snapshots, new elements get higher refs, removed refs are never reused", () => {
    const doc = docOf(
      `<body><main><button id="a">First</button><button id="b">Second</button><button id="c">Third</button></main></body>`,
      "https://app.example/list",
    );
    const s1 = snapshot(doc);
    const refA1 = refFor(s1.tree, "First");
    const refB1 = refFor(s1.tree, "Second");
    const refC1 = refFor(s1.tree, "Third");
    expect([refA1, refB1, refC1]).toEqual([1, 2, 3]);
    expect(getRef(refB1)?.id).toBe("b");

    // Mutate DOM: remove Second (#b) and prepend a brand-new button (#d) before First (#a).
    doc.getElementById("b")!.remove();
    const d = doc.createElement("button");
    d.id = "d";
    d.textContent = "Inserted";
    doc.querySelector("main")!.prepend(d);

    const s2 = snapshot(doc);
    const refD2 = refFor(s2.tree, "Inserted");
    const refA2 = refFor(s2.tree, "First");
    const refC2 = refFor(s2.tree, "Third");

    // Surviving elements keep their exact lifetime refs.
    expect(refA2).toBe(refA1);
    expect(refC2).toBe(refC1);
    // Newly inserted element gets a strictly higher ref (never reusing removed ref 2!).
    expect(refD2).toBeGreaterThan(refC1);
    expect(refD2).not.toBe(refB1);
    // Stale ref from the removed element must not resolve to any element.
    expect(getRef(refB1)).toBeUndefined();
    expect(getRef(refD2)?.id).toBe("d");
    expect(getRef(refA2)?.id).toBe("a");
  });

  test("formReport shares lifetime refs with snapshot on the same document", () => {
    const doc = docOf(
      `<body><form><label for="n">Name</label><input id="n" value="Ada"><button type="submit">Go</button></form></body>`,
      "https://app.example/form",
    );
    const s1 = snapshot(doc);
    const inputRef = refFor(s1.tree, "Name");
    const submitRef = refFor(s1.tree, "Go");

    const f1 = formReport(doc);
    expect(f1.text).toContain(`[${inputRef}] textbox "Name"`);
    expect(f1.text).toContain(`submit [${submitRef}] "Go"`);
    expect(getRef(inputRef)?.id).toBe("n");
  });
});

describe("bounded snapshots (maxChars & viewportOnly)", () => {
  test("maxChars truncates cleanly at a newline boundary with guidance notice and accurate ref count", () => {
    const doc = docOf(searchResultsPage(20), SEARCH_URL);
    const full = snapshot(doc, { maxChars: 100_000 });
    expect(full.truncated).toBeUndefined();
    expect(full.tree.length).toBeGreaterThan(400);

    const cut = snapshot(doc, { maxChars: 300 });
    expect(cut.truncated).toBe(true);
    expect(cut.tree).toContain("⚠ truncated at ");
    expect(cut.tree).toContain("chars — scope with ref, pass viewportOnly:true, or save a filter");
    // Body before the notice must be strictly <= maxChars and cut cleanly at a line boundary.
    const body = cut.tree.split("\n⚠ truncated at ")[0];
    expect(body.length).toBeLessThanOrEqual(300);
    expect(full.tree.startsWith(body + "\n")).toBe(true);
    // Count/refs must match the exact number of refs actually emitted in the truncated tree.
    const emittedRefs = body.match(/\[\d+\]/g)?.length ?? 0;
    expect(cut.count).toBe(emittedRefs);
    expect(cut.refs).toBe(emittedRefs);
    expect(cut.count).toBeLessThan(full.count);
  });

  test("maxChars early-exits the DOM walk instead of inspecting the entire page", () => {
    const buttons = Array.from({ length: 200 }, (_, i) => `<button id="b${i}">Action button number ${i + 1}</button>`).join("");
    const doc = docOf(`<body><main>${buttons}</main></body>`, "https://app.example/huge");
    const win = doc.defaultView as any;
    let styleCalls = 0;
    const origGCS = win.getComputedStyle.bind(win);
    win.getComputedStyle = (el: Element, pseudo?: string) => {
      styleCalls++;
      return pseudo !== undefined ? origGCS(el, pseudo) : origGCS(el);
    };
    const cut = snapshot(doc, { maxChars: 200, collapse: false, dedup: false });
    expect(cut.truncated).toBe(true);
    // Stopped far earlier than walking all 200 buttons
    expect(styleCalls).toBeLessThan(60);
    const body = cut.tree.split("\n⚠ truncated at ")[0];
    const emittedRefs = body.match(/\[\d+\]/g)?.length ?? 0;
    expect(cut.count).toBe(emittedRefs);
    expect(cut.refs).toBe(emittedRefs);
    expect(cut.count).toBeGreaterThan(0);
    expect(cut.count).toBeLessThan(20);
  });

  test("viewportOnly skips offscreen leaves while keeping onscreen elements and their ancestors", () => {
    const doc = docOf(
      `<body><main>
        <section id="above"><button id="b-above">Above</button></section>
        <section id="in"><button id="b-in">Visible</button></section>
        <section id="below"><button id="b-below">Below</button></section>
      </main></body>`,
      "https://app.example/scroll",
    );
    const win = doc.defaultView as any;
    win.innerHeight = 600;
    const rectFor = (top: number, height: number) => ({
      x: 0, y: top, top, left: 0, right: 200, bottom: top + height, width: 200, height,
    });
    (doc.body as any).getBoundingClientRect = () => rectFor(0, 2000);
    (doc.getElementById("above") as any).getBoundingClientRect = () => rectFor(-300, 100);
    (doc.getElementById("b-above") as any).getBoundingClientRect = () => rectFor(-280, 40);
    (doc.getElementById("in") as any).getBoundingClientRect = () => rectFor(100, 100);
    (doc.getElementById("b-in") as any).getBoundingClientRect = () => rectFor(120, 40);
    (doc.getElementById("below") as any).getBoundingClientRect = () => rectFor(900, 100);
    (doc.getElementById("b-below") as any).getBoundingClientRect = () => rectFor(920, 40);

    const r = snapshot(doc, { viewportOnly: true });
    expect(r.tree).toContain('button "Visible"');
    expect(r.tree).toContain("main");
    expect(r.tree).not.toContain("Above");
    expect(r.tree).not.toContain("Below");
  });

  test("viewportOnly also excludes horizontally offscreen elements (left and right of innerWidth)", () => {
    const doc = docOf(
      `<body><main>
        <button id="b-left">OffLeft</button>
        <button id="b-in">Center</button>
        <button id="b-right">OffRight</button>
      </main></body>`,
      "https://app.example/hscroll",
    );
    const win = doc.defaultView as any;
    win.innerWidth = 800;
    win.innerHeight = 600;
    const box = (left: number, width: number, top = 100, height = 40) => ({
      x: left, y: top, top, left, right: left + width, bottom: top + height, width, height,
    });
    (doc.body as any).getBoundingClientRect = () => box(0, 2000, 0, 600);
    (doc.getElementById("b-left") as any).getBoundingClientRect = () => box(-250, 100);
    (doc.getElementById("b-in") as any).getBoundingClientRect = () => box(100, 120);
    (doc.getElementById("b-right") as any).getBoundingClientRect = () => box(950, 120);

    const r = snapshot(doc, { viewportOnly: true });
    expect(r.tree).toContain('button "Center"');
    expect(r.tree).not.toContain("OffLeft");
    expect(r.tree).not.toContain("OffRight");
  });
});

describe("quote escaping and visibility edge cases", () => {
  test("escapes quotes in element names so button text cannot spoof snapshot syntax", () => {
    const doc = docOf(
      `<body><button>Say "delete" now</button><a href="/x">Click "here"</a></body>`,
      "https://app.example/quotes",
    );
    const r = snapshot(doc);
    expect(r.tree).toContain('button "Say \\"delete\\" now"');
    expect(r.tree).toContain('link "Click \\"here\\""');
  });

  test("layoutCache does not permanently cache false when body starts 0x0 during SPA mount", () => {
    const doc = docOf(
      `<body><button id="real">Live</button><button id="ghost">Zero</button></body>`,
      "https://app.example/spa",
    );
    // Initial mount: body reports 0x0 (headless / pre-layout)
    (doc.body as any).getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
    (doc.getElementById("real") as any).getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30 });
    (doc.getElementById("ghost") as any).getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });

    const beforeMount = snapshot(doc);
    expect(beforeMount.tree).toContain('"Zero"');

    // SPA mounts and body now has real layout dimensions
    (doc.body as any).getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 1024, bottom: 768, width: 1024, height: 768 });
    const afterMount = snapshot(doc);
    expect(afterMount.tree).toContain('"Live"');
    expect(afterMount.tree).not.toContain('"Zero"');
  });

  test("visibility:hidden hides its own text/controls but allows visibility:visible descendants, while opacity:0 hides subtree", () => {
    const doc = docOf(
      `<body>
        <div style="visibility:hidden">Hidden text<button>Hidden btn</button><button style="visibility:visible">Shown btn</button></div>
        <div style="opacity:0"><button>Invisible btn</button></div>
      </body>`,
      "https://app.example/vis",
    );
    const r = snapshot(doc);
    expect(r.tree).toContain('button "Shown btn"');
    expect(r.tree).not.toContain("Hidden text");
    expect(r.tree).not.toContain("Hidden btn");
    expect(r.tree).not.toContain("Invisible btn");
  });
});

describe("R3-A: unified lifetime refs, WeakRef safety, docEpoch, perf & correctness", () => {
  test("scan() preserves and reuses lifetime refs from snapshot() without collision or invalidation", () => {
    const doc = docOf(
      `<body><main><button id="snap-only">Snap Only</button><button id="shared">Shared</button><div id="visual">Canvas Label</div></main></body>`,
      "https://app.example/scan",
    );
    const win = doc.defaultView as any;
    win.innerWidth = 400;
    win.innerHeight = 300;
    const shared = doc.getElementById("shared")!;
    const visual = doc.getElementById("visual")!;
    const snapOnly = doc.getElementById("snap-only")!;

    const s = snapshot(doc);
    const refSnapOnly = Number(lines(s.tree).find((l) => l.includes('"Snap Only"'))!.match(/\[(\d+)\]/)![1]);
    const refShared = Number(lines(s.tree).find((l) => l.includes('"Shared"'))!.match(/\[(\d+)\]/)![1]);
    expect(resolveRef(refSnapOnly, doc)).toBe(snapOnly);
    expect(resolveRef(refShared, doc)).toBe(shared);

    // Mock rects + hit testing for scan() hitting `shared` and `visual`
    (shared as any).getBoundingClientRect = () => ({ left: 10, top: 10, right: 110, bottom: 50, width: 100, height: 40 });
    (visual as any).getBoundingClientRect = () => ({ left: 10, top: 70, right: 130, bottom: 110, width: 120, height: 40 });
    (doc as any).elementFromPoint = (x: number, y: number) => {
      if (x >= 10 && x <= 110 && y >= 10 && y <= 50) return shared;
      if (x >= 10 && x <= 130 && y >= 70 && y <= 110) return visual;
      return doc.body;
    };

    const sc = scan(doc, { step: 20 });
    expect(sc.epoch).toBe(s.epoch);
    // Shared element keeps its exact lifetime ref from snapshot()!
    expect(sc.tree).toContain(`[${refShared}] button "Shared"`);
    // Newly discovered visual element gets a fresh higher lifetime ref (no collision with snapOnly/shared)
    const visualLine = lines(sc.tree).find((l) => l.includes('"Canvas Label"'))!;
    const refVisual = Number(visualLine.match(/\[(\d+)\]/)![1]);
    expect(refVisual).toBeGreaterThan(refShared);
    expect(refVisual).not.toBe(refSnapOnly);
    // Both old snapshot refs and new scan refs stay live!
    expect(resolveRef(refSnapOnly, doc)).toBe(snapOnly);
    expect(resolveRef(refShared, doc)).toBe(shared);
    expect(resolveRef(refVisual, doc)).toBe(visual);
  });

  test("snapshot() returns a stable epoch per Document that differs across Documents", () => {
    const doc1 = docOf(`<body><button>One</button></body>`, "https://app.example/a");
    const doc2 = docOf(`<body><button>Two</button></body>`, "https://app.example/b");
    const s1a = snapshot(doc1);
    const s1b = snapshot(doc1);
    const s2 = snapshot(doc2);

    expect(s1a.epoch).toMatch(/^[a-z0-9]{6}$/);
    expect(s1b.epoch).toBe(s1a.epoch);
    expect(docEpoch(doc1)).toBe(s1a.epoch);
    expect(s2.epoch).toMatch(/^[a-z0-9]{6}$/);
    expect(s2.epoch).toBe(docEpoch(doc2));
    expect(s2.epoch).not.toBe(s1a.epoch);
  });

  test("resolveRef returns null for detached elements and never reuses their refs", () => {
    const doc = docOf(`<body><button id="a">A</button><button id="b">B</button></body>`, "https://app.example/detach");
    const a = doc.getElementById("a")!;
    const b = doc.getElementById("b")!;
    const refA = assignRef(a);
    const refB = assignRef(b);
    expect(resolveRef(refA, doc)).toBe(a);
    expect(resolveRef(refB, doc)).toBe(b);

    a.remove();
    expect(resolveRef(refA, doc)).toBeNull();
    expect(getRef(refA, doc)).toBeUndefined();

    const c = doc.createElement("button");
    c.textContent = "C";
    doc.body.appendChild(c);
    const refC = assignRef(c);
    expect(refC).toBeGreaterThan(refB);
    expect(refC).not.toBe(refA);
    expect(resolveRef(refC, doc)).toBe(c);
  });

  test("chromeSet and dropSet prune subtrees before calling getComputedStyle or getBoundingClientRect", () => {
    const doc = docOf(
      `<body>
        <main><button id="keep">Keep</button></main>
        <div class="ad-banner"><span id="ad-child">Promo</span><button id="ad-btn">Ad</button></div>
        <footer id="foot"><a id="foot-link" href="/terms">Terms</a><span id="foot-span">Copyright</span></footer>
      </body>`,
      "https://app.example/prune",
    );
    const win = doc.defaultView as any;
    const styledEls = new Set<Element>();
    const rectEls = new Set<Element>();
    const origGCS = win.getComputedStyle.bind(win);
    win.getComputedStyle = (el: Element, pseudo?: string) => {
      styledEls.add(el);
      return pseudo !== undefined ? origGCS(el, pseudo) : origGCS(el);
    };
    const origRect = (win.Element.prototype as any).getBoundingClientRect;
    (win.Element.prototype as any).getBoundingClientRect = function (...a: any[]) {
      rectEls.add(this);
      const r = origRect.apply(this, a);
      return r.width || r.height ? r : { x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30 };
    };

    const filter: Filter = { name: "no-ads", match: "app.example/*", drop: [".ad-banner"] };
    const r = snapshot(doc, { filters: [filter] });
    expect(r.chrome).toBe(1);
    expect(r.dropped.subtrees).toBe(1);
    expect(r.tree).toContain('button "Keep"');
    expect(r.tree).not.toContain("Terms");
    expect(r.tree).not.toContain("Promo");

    for (const prunedId of ["foot", "foot-link", "foot-span", "ad-child", "ad-btn"]) {
      const el = doc.getElementById(prunedId)!;
      expect(styledEls.has(el)).toBe(false);
      expect(rectEls.has(el)).toBe(false);
    }
    const adBanner = doc.querySelector(".ad-banner")!;
    expect(styledEls.has(adBanner)).toBe(false);
    expect(rectEls.has(adBanner)).toBe(false);
  });

  test("isVisible() detects display:none, opacity:0, visibility:hidden and [hidden] ancestors (both native checkVisibility and fallback)", () => {
    const doc = docOf(
      `<body>
        <div style="display:none"><a id="in-none" href="/a">A</a></div>
        <div style="opacity:0"><a id="in-op" href="/b">B</a></div>
        <div style="visibility:hidden"><a id="in-vis" href="/c">C</a></div>
        <div hidden><a id="in-hidden" href="/d">D</a></div>
        <div aria-hidden="true"><a id="in-aria" href="/e">E</a></div>
        <div><a id="shown" href="/f">F</a></div>
      </body>`,
      "https://app.example/vis2",
    );
    expect(isVisible(doc.getElementById("in-none")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-op")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-vis")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-hidden")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-aria")!)).toBe(false);
    expect(isVisible(doc.getElementById("shown")!)).toBe(true);

    // Also verify the ancestor-walk fallback when checkVisibility is unavailable
    for (const id of ["in-none", "in-op", "in-vis", "in-hidden", "in-aria", "shown"]) {
      (doc.getElementById(id) as any).checkVisibility = undefined;
    }
    expect(isVisible(doc.getElementById("in-none")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-op")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-vis")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-hidden")!)).toBe(false);
    expect(isVisible(doc.getElementById("in-aria")!)).toBe(false);
    expect(isVisible(doc.getElementById("shown")!)).toBe(true);
  });

  test("sensitive autocomplete fields (cc-number, cc-csc, cc-exp, one-time-code, current/new-password) are masked", () => {
    const doc = docOf(
      `<body><form>
        <label for="cc">Card</label><input id="cc" autocomplete="billing cc-number" value="4111222233334444">
        <label for="csc">CVC</label><input id="csc" autocomplete="cc-csc" value="987">
        <label for="exp">Exp</label><input id="exp" autocomplete="cc-exp" value="09/29">
        <label for="otp">Code</label><input id="otp" autocomplete="one-time-code" value="654321">
        <label for="npw">New</label><input id="npw" autocomplete="new-password" value="s3cr3tPass">
        <label for="em">Email</label><input id="em" autocomplete="email" value="ada@example.com">
      </form></body>`,
      "https://app.example/pay",
    );
    const snap = snapshot(doc);
    for (const secret of ["4111222233334444", "987", "09/29", "654321", "s3cr3tPass"]) {
      expect(snap.tree).not.toContain(secret);
    }
    expect(snap.tree).toContain("16 chars, hidden");
    expect(snap.tree).toContain("6 chars, hidden");
    expect(snap.tree).toContain("ada@example.com");

    const fr = formReport(doc);
    for (const secret of ["4111222233334444", "987", "09/29", "654321", "s3cr3tPass"]) {
      expect(fr.text).not.toContain(secret);
    }
    expect(fr.text).toContain("ada@example.com");
  });

  test("globToRegex escapes literal '?' in query strings and anchors host patterns cleanly", () => {
    const re = globToRegex("example.com/search?q=bmw&page=*");
    expect(re.test("example.com/search?q=bmw&page=2")).toBe(true);
    expect(re.test("www.example.com/search?q=bmw&page=2")).toBe(true);
    // '?' must NOT act as regex optional-char quantifier for 'h'
    expect(re.test("example.com/searc?q=bmw&page=2")).toBe(false);
    expect(re.test("example.com/searchq=bmw&page=2")).toBe(false);
    // Host anchoring rejects spoofed domains or query-string mirrors
    expect(re.test("evil.com/?next=example.com/search?q=bmw&page=2")).toBe(false);
    expect(re.test("notexample.com/search?q=bmw&page=2")).toBe(false);

    const hostOnly = globToRegex("mobile.de");
    expect(hostOnly.test("mobile.de/fahrzeuge")).toBe(true);
    expect(hostOnly.test("suchen.mobile.de/fahrzeuge")).toBe(true);
    expect(hostOnly.test("mobile.de.evil.org/fahrzeuge")).toBe(false);
    expect(hostOnly.test("notmobile.de/fahrzeuge")).toBe(false);

    const f: Filter = { name: "q", match: "example.com/search?tab=ev*" };
    expect(pickFilter([f], "https://example.com/search?tab=ev&p=1")?.name).toBe("q");
    expect(pickFilter([f], "https://evil.com/example.com/search?tab=ev")).toBeNull();
  });

  test("interactiveOnly skips getBoundingClientRect on non-interactive leaf elements", () => {
    const doc = docOf(
      `<body><main>
        <div class="card">
          <span id="s1">2024</span><span id="s2">12,000 km</span><span id="s3">EV</span>
          <button id="btn">Buy</button>
        </div>
      </main></body>`,
      "https://app.example/perf",
    );
    const win = doc.defaultView as any;
    const rectEls = new Set<Element>();
    const origRect = (win.Element.prototype as any).getBoundingClientRect;
    (win.Element.prototype as any).getBoundingClientRect = function (...a: any[]) {
      rectEls.add(this);
      const r = origRect.apply(this, a);
      return r.width || r.height ? r : { x: 10, y: 10, top: 10, left: 10, right: 110, bottom: 40, width: 100, height: 30 };
    };
    const r = snapshot(doc, { interactiveOnly: true });
    expect(r.tree).toContain('button "Buy"');
    expect(rectEls.has(doc.getElementById("btn")!)).toBe(true);
    expect(rectEls.has(doc.getElementById("s1")!)).toBe(false);
    expect(rectEls.has(doc.getElementById("s2")!)).toBe(false);
    expect(rectEls.has(doc.getElementById("s3")!)).toBe(false);
  });

  test("hasRealControlDescendant inspects open shadowRoot so pointer cards don't swallow shadow buttons", () => {
    const doc = docOf(
      `<body><style>.card { cursor: pointer }</style><div class="card"><my-cta></my-cta><span>Card caption</span></div></body>`,
      "https://app.example/shadow-card",
    );
    const cta = doc.querySelector("my-cta")!;
    cta.attachShadow({ mode: "open" }).innerHTML = `<button>Buy now</button>`;
    const r = snapshot(doc, { interactiveOnly: true });
    expect(r.tree).toContain('button "Buy now"');
    expect(r.tree).not.toContain('clickable "Card caption"');
  });

  test("getHoverPointerRules cache invalidates when a rule is dynamically inserted into an existing stylesheet", () => {
    const doc = docOf(
      `<body><style id="st">.other { color: red }</style><div class="dyn-day">21</div></body>`,
      "https://app.example/dyn-css",
    );
    const before = snapshot(doc, { interactiveOnly: true });
    expect(before.tree).not.toContain('clickable "21"');

    const sheet = (doc.getElementById("st") as HTMLStyleElement).sheet!;
    sheet.insertRule(".dyn-day:hover { cursor: pointer }", sheet.cssRules.length);

    const after = snapshot(doc, { interactiveOnly: true });
    expect(after.tree).toContain('clickable "21"');
  });
});

describe("R4-A: NAME_IS_CONTENT controls, perf/CSSOM safety, redaction, SVG clickAt, scan dedupe & risk", () => {
  test("full mode preserves clickable links inside headings without duplicating title text", () => {
    const doc = docOf(
      `<body><main>
        <article><h3><a id="r1" href="https://example.com/1">Result A</a></h3><p>Summary A</p></article>
        <article><h3><a id="r2" href="https://example.com/2">Result B</a></h3><p>Summary B</p></article>
        <article><h3>Plain Heading</h3></article>
      </main></body>`,
      "https://example.com/search",
    );
    const full = snapshot(doc, { interactiveOnly: false });
    expect(full.tree).toMatch(/\[\d+\] link "Result A"/);
    expect(full.tree).toMatch(/\[\d+\] link "Result B"/);
    expect(full.tree).toContain('heading "Plain Heading"');
    // Title text should not be duplicated on both heading and its sole link child
    expect(full.tree.split("Result A").length - 1).toBe(1);
    expect(full.tree.split("Result B").length - 1).toBe(1);

    const refA = Number(lines(full.tree).find((l) => l.includes('link "Result A"'))!.match(/\[(\d+)\]/)![1]);
    expect(resolveRef(refA, doc)?.id).toBe("r1");
  });

  test("full mode descends into NAME_IS_CONTENT controls wrapping nested buttons (e.g. tab with Close button)", () => {
    const doc = docOf(
      `<body><div role="tablist"><div role="tab" id="t1">Tab 1 <button id="c1">Close</button></div></div></body>`,
      "https://example.com/tabs",
    );
    const full = snapshot(doc, { interactiveOnly: false });
    expect(full.tree).toMatch(/\[\d+\] tab /);
    expect(full.tree).toMatch(/\[\d+\] button "Close"/);
    const closeRef = Number(lines(full.tree).find((l) => l.includes('button "Close"'))!.match(/\[(\d+)\]/)![1]);
    expect(resolveRef(closeRef, doc)?.id).toBe("c1");
  });

  test("typeInto redacts password and sensitive autocomplete field values while reporting stuck accurately", () => {
    const doc = docOf(
      `<body><form>
        <input id="pw" type="password">
        <input id="cc" autocomplete="billing cc-number">
        <input id="otp" autocomplete="one-time-code">
        <input id="plain" type="text">
      </form></body>`,
      "https://example.com/checkout",
    );
    const pw = doc.getElementById("pw") as HTMLInputElement;
    const cc = doc.getElementById("cc") as HTMLInputElement;
    const otp = doc.getElementById("otp") as HTMLInputElement;
    const plain = doc.getElementById("plain") as HTMLInputElement;

    expect(isSensitiveField(pw)).toBe(true);
    expect(isSensitiveField(cc)).toBe(true);
    expect(isSensitiveField(otp)).toBe(true);
    expect(isSensitiveField(plain)).toBe(false);

    const rPw = typeInto(pw, "s3cr3t-password!");
    expect(rPw.stuck).toBe(true);
    expect(rPw.value).toBe("[redacted]");
    expect(pw.value).toBe("s3cr3t-password!");

    const rCc = typeInto(cc, "4111222233334444");
    expect(rCc.stuck).toBe(true);
    expect(rCc.value).toBe("[redacted]");
    expect(cc.value).toBe("4111222233334444");

    const rPlain = typeInto(plain, "Ada Lovelace");
    expect(rPlain.stuck).toBe(true);
    expect(rPlain.value).toBe("Ada Lovelace");
  });

  test("clickAt works on SVG elements (standalone and inside buttons) without throwing", () => {
    const doc = docOf(
      `<body>
        <svg id="standalone" width="24" height="24"><title>Star</title><path id="p1" d="M0 0h24v24H0z"/></svg>
        <button id="icon-btn"><svg id="nested" width="24" height="24"><path id="p2" d="M0 0h24v24H0z"/></svg></button>
      </body>`,
      "https://example.com/svg",
    );
    const svg = doc.getElementById("standalone")!;
    const path1 = doc.getElementById("p1")!;
    const btn = doc.getElementById("icon-btn")!;
    const path2 = doc.getElementById("p2")!;

    let svgClicked = 0;
    let svgMouseDown = 0;
    svg.addEventListener("mousedown", () => svgMouseDown++);
    svg.addEventListener("click", () => svgClicked++);

    let btnClicked = 0;
    btn.addEventListener("click", () => btnClicked++);

    (doc as any).elementFromPoint = (x: number, y: number) => (x < 50 ? path1 : path2);

    const res1 = clickAt(doc, 20, 20);
    expect(res1.hit).toContain("path");
    expect(svgMouseDown).toBe(1);
    expect(svgClicked).toBe(1);

    const res2 = clickAt(doc, 80, 20);
    expect(res2.hit).toContain("path");
    expect(btnClicked).toBe(1);
  });

  test("scan() deduplicates repeated elementFromPoint hits via seenHits", () => {
    const doc = docOf(
      `<body><main><button id="big">Big Button</button></main></body>`,
      "https://example.com/scan-dedupe",
    );
    const win = doc.defaultView as any;
    win.innerWidth = 200;
    win.innerHeight = 200;
    const big = doc.getElementById("big")!;
    (big as any).getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 });

    let efpCalls = 0;
    (doc as any).elementFromPoint = () => {
      efpCalls++;
      return big;
    };

    let closestCalls = 0;
    const origClosest = big.closest.bind(big);
    (big as any).closest = (sel: string) => {
      closestCalls++;
      return origClosest(sel);
    };

    const r = scan(doc, { step: 20 });
    expect(efpCalls).toBeGreaterThan(50); // 10x10 = 100 grid hits on the exact same element
    expect(closestCalls).toBe(1);         // targetFor(hit) called only ONCE thanks to seenHits
    expect(r.count).toBe(1);
    expect(r.tree).toContain('button "Big Button"');
  });

  test(":not(:hover), :is(a, b):hover, and bare element hover selectors are handled safely without throwing or cross-doc leak", () => {
    const doc1 = docOf(
      `<body>
        <style>
          .skip:not(:hover) { cursor: pointer }
          :is(.alpha, .beta):hover { cursor: pointer }
          div:hover { cursor: pointer }
          *:hover { cursor: pointer }
        </style>
        <div class="skip">NotHover</div>
        <div class="alpha">Alpha</div>
        <div class="beta">Beta</div>
        <div class="plain">Plain</div>
      </body>`,
      "https://example.com/hover-safe",
    );
    const r1 = snapshot(doc1, { interactiveOnly: true });
    expect(r1.tree).toContain('clickable "Alpha"');
    expect(r1.tree).toContain('clickable "Beta"');
    expect(r1.tree).not.toContain('clickable "NotHover"');
    expect(r1.tree).not.toContain('clickable "Plain"');

    // Hover rules from doc1 must NOT leak into doc2
    const doc2 = docOf(`<body><div class="alpha">Doc2Alpha</div></body>`, "https://example.com/doc2");
    const r2 = snapshot(doc2, { interactiveOnly: true });
    expect(r2.tree).not.toContain("Doc2Alpha");

    // Document-level hover rules must NOT apply inside an open ShadowRoot
    const doc3 = docOf(
      `<body><style>.shadow-item:hover { cursor: pointer }</style><x-host></x-host></body>`,
      "https://example.com/shadow-hover",
    );
    const host = doc3.querySelector("x-host")!;
    host.attachShadow({ mode: "open" }).innerHTML = `<div class="shadow-item">InsideShadow</div>`;
    const r3 = snapshot(doc3, { interactiveOnly: true });
    expect(r3.tree).not.toContain("InsideShadow");
  });

  test("prunes empty nameless structural wrappers and caps indentation at 6 levels", () => {
    const doc = docOf(
      `<body>
        <section><article><ul></ul></article></section>
        <section aria-label="NamedEmpty"></section>
        <main>
          <section><article><section><article><section><article><section><article>
            <button>Deep</button>
          </article></section></article></section></article></section></article></section>
        </main>
      </body>`,
      "https://example.com/nesting",
    );
    const r = snapshot(doc);
    // Empty nameless <section><article><ul></ul></article></section> is pruned
    expect(r.tree).not.toContain("list");
    // Named structural container survives
    expect(r.tree).toContain('region "NamedEmpty"');
    // Indentation is capped at 6 levels (12 leading spaces max)
    const deepLine = lines(r.tree).find((l) => l.includes('button "Deep"'))!;
    const leadingSpaces = deepLine.match(/^ */)![0].length;
    expect(leadingSpaces).toBe(12);
    for (const line of lines(r.tree)) {
      expect(line.match(/^ */)![0].length).toBeLessThanOrEqual(12);
    }
  });

  test("[hidden], visibility:collapse, and <body style='cursor:pointer'> are handled accurately in walk()", () => {
    const doc = docOf(
      `<body style="cursor:pointer">
        <div id="direct">Plain direct child</div>
        <div hidden><button>HiddenBtn</button><p>HiddenPara</p></div>
        <div style="visibility:collapse"><button>CollapsedBtn</button></div>
        <button>VisibleBtn</button>
      </body>`,
      "https://example.com/hidden-and-body-pointer",
    );
    const r = snapshot(doc);
    expect(r.tree).toContain('button "VisibleBtn"');
    expect(r.tree).not.toContain("HiddenBtn");
    expect(r.tree).not.toContain("HiddenPara");
    expect(r.tree).not.toContain("CollapsedBtn");
    // <body style="cursor:pointer"> must NOT falsely tag direct children as clickable
    expect(r.tree).not.toContain('clickable "Plain direct child"');
    expect(r.count).toBe(1);
  });

  test("checkRefIdentity reports recycled-node role/name drift while allowing input value changes", () => {
    const doc = docOf(
      `<body><a id="a" href="/1">Row 1</a><input id="in" value="old"></body>`,
      "https://example.com/virtual",
    );
    const s = snapshot(doc);
    const a = doc.getElementById("a")!;
    const inp = doc.getElementById("in") as HTMLInputElement;
    const refA = Number(lines(s.tree).find((l) => l.includes('"Row 1"'))!.match(/\[(\d+)\]/)![1]);
    const refIn = Number(lines(s.tree).find((l) => l.includes("textbox"))!.match(/\[(\d+)\]/)![1]);

    expect(checkRefIdentity(refA, a, doc)).toBeNull();
    a.textContent = "Row 99";
    expect(checkRefIdentity(refA, a, doc)).toContain("Row 1");
    expect(checkRefIdentity(refA, a, doc)).toContain("Row 99");

    // Input value edits do not trigger false drift
    inp.value = "new typed text";
    expect(checkRefIdentity(refIn, inp, doc)).toBeNull();
  });

  test("RISK_RE guards expanded commitment verbs (accept, upgrade, renew, register, join, withdraw, authorize, transfer, unsubscribe)", () => {
    for (const name of [
      "Accept invitation",
      "Upgrade plan",
      "Renew subscription",
      "Register now",
      "Join team",
      "Withdraw funds",
      "Authorize access",
      "Transfer balance",
      "Unsubscribe",
    ]) {
      expect(needsGuard({ role: "button", name })).toBe(true);
      expect(needsGuard({ role: "link", name })).toBe(true);
    }
  });
});

describe("R5-A: <a href> role, iframe markers, sensitive attr detection, nested shadow slots", () => {
  test("<a id='anchor'> without href gets no ref while <a href='/x'> gets a link ref", () => {
    const doc = docOf(
      `<body><main>
        <a id="anchor">Section Anchor</a>
        <a id="real" href="/x">Real Link</a>
      </main></body>`,
      "https://example.com/page",
    );
    const full = snapshot(doc);
    expect(full.tree).toContain('"Section Anchor"');
    expect(full.tree).not.toMatch(/\[\d+\]\s+link\s+"Section Anchor"/);
    expect(full.tree).toMatch(/\[\d+\]\s+link\s+"Real Link"/);
    expect(full.count).toBe(1);

    const interactive = snapshot(doc, { interactiveOnly: true });
    expect(interactive.tree).not.toContain("Section Anchor");
    expect(interactive.tree).toMatch(/\[\d+\]\s+link\s+"Real Link"/);
    expect(interactive.count).toBe(1);
  });

  test("visible <iframe> emits a non-ref marker with title/aria-label and hostname only (no query string)", () => {
    const doc = docOf(
      `<body><main>
        <iframe title="Secure card input" src="https://js.stripe.com/v3/elements?apiKey=pk_live_SECRET&session=xyz#frag"></iframe>
        <iframe aria-label="Sign in with Google" src="https://accounts.google.com/gsi/iframe?client_id=999"></iframe>
        <iframe hidden src="https://tracker.example/pixel?id=1"></iframe>
        <button>Pay</button>
      </main></body>`,
      "https://shop.example/checkout",
    );
    const r = snapshot(doc);
    expect(r.tree).toContain('iframe "Secure card input" (js.stripe.com)');
    expect(r.tree).toContain('iframe "Sign in with Google" (accounts.google.com)');
    expect(r.tree).not.toContain("pk_live_SECRET");
    expect(r.tree).not.toContain("client_id=999");
    expect(r.tree).not.toContain("tracker.example");
    // Iframes are non-ref informational lines: only the Pay button gets a ref
    expect(r.tree).not.toMatch(/\[\d+\]\s+iframe/);
    expect(r.count).toBe(1);
  });

  test("isSensitiveField matches sensitive name/id patterns without false positives on benign fields", () => {
    const doc = docOf(
      `<body><form>
        <input id="f1" name="cvv" value="789">
        <input id="card_number" name="field_a" value="4242424242424242">
        <input id="f3" name="user_iban" value="LT121000011101001000">
        <input id="f4" name="pin_code" value="1234">
        <input id="f5" name="login-otp" value="654321">
        <input id="f6" name="shipping" value="Express">
        <input id="f7" name="pin" value="Map pin">
        <input id="f8" name="opinion" value="Great">
        <input id="show_password" type="checkbox" checked>
      </form></body>`,
      "https://shop.example/pay",
    );
    for (const id of ["f1", "card_number", "f3", "f4", "f5"]) {
      expect(isSensitiveField(doc.getElementById(id)!)).toBe(true);
    }
    for (const id of ["f6", "f7", "f8", "show_password"]) {
      expect(isSensitiveField(doc.getElementById(id)!)).toBe(false);
    }

    const r = snapshot(doc);
    for (const secret of ["789", "4242424242424242", "LT121000011101001000", "1234", "654321"]) {
      expect(r.tree).not.toContain(secret);
    }
    expect(r.tree).toContain("Express");
    expect(r.tree).toContain("Map pin");
    expect(r.tree).toContain("Great");
  });

  test("nested shadow DOM <slot> preserves inShadow so doc-level hover/style fast-path does not misclassify slotted shadow nodes", () => {
    const doc = docOf(
      `<body>
        <style>.shadow-hover:hover { cursor: pointer }</style>
        <outer-comp></outer-comp>
      </body>`,
      "https://app.example/nested-slot",
    );
    const outer = doc.querySelector("outer-comp")!;
    const outerSR = outer.attachShadow({ mode: "open" });
    outerSR.innerHTML = `<style>.hidden-in-outer { display: none }</style><inner-comp><div class="shadow-hover">SlottedShadow</div><button class="hidden-in-outer">SecretBtn</button><button>VisibleShadowBtn</button></inner-comp>`;
    const inner = outerSR.querySelector("inner-comp")!;
    const innerSR = inner.attachShadow({ mode: "open" });
    innerSR.innerHTML = `<slot></slot>`;

    const r = snapshot(doc, { interactiveOnly: true });
    expect(r.tree).toContain('button "VisibleShadowBtn"');
    expect(r.tree).not.toContain("SecretBtn");
    expect(r.tree).not.toContain('clickable "SlottedShadow"');
  });
});
