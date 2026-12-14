// Pure-function tests for the hub's security rules:  bun test test/security.test.ts
import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { STORE_EXTENSIONS, classifyOrigin, extensionAllowed, resolveSavePath, resolveUploadFile, sameSite, siteOf, tokenMatches } from "../bridge/security";

describe("origins", () => {
  test("web pages are refused, extensions and local programs are told apart", () => {
    expect(classifyOrigin("https://evil.example")).toBe("refused");
    expect(classifyOrigin("http://localhost:3000")).toBe("refused");
    expect(classifyOrigin("null")).toBe("refused");
    expect(classifyOrigin("chrome-extension://abcdefghijklmnopabcdefghijklmnop")).toBe("extension");
    expect(classifyOrigin("moz-extension://0b3c2d1e-aaaa-bbbb-cccc-000000000000")).toBe("extension");
    expect(classifyOrigin("chrome-extension://abc/evil")).toBe("refused");
    expect(classifyOrigin(null)).toBe("local");
  });

  test("the first extension is remembered; others are refused afterwards", () => {
    expect(extensionAllowed("chrome-extension://aaa", [])).toBe("first");
    expect(extensionAllowed("chrome-extension://aaa", ["chrome-extension://aaa"])).toBe("yes");
    expect(extensionAllowed("chrome-extension://bbb", ["chrome-extension://aaa"])).toBe("no");
    // A store build is trusted next to the configured ones, and still fills an empty list first.
    const store = ["chrome-extension://store"];
    expect(extensionAllowed("chrome-extension://store", ["chrome-extension://aaa"], store)).toBe("yes");
    expect(extensionAllowed("chrome-extension://store", [], store)).toBe("first");
    expect(extensionAllowed("chrome-extension://bbb", ["chrome-extension://aaa"], store)).toBe("no");
    expect(STORE_EXTENSIONS.every((o) => /^chrome-extension:\/\/[a-p]{32}$/.test(o))).toBe(true);
  });
});

describe("token", () => {
  test("only the exact token matches", () => {
    const t = "a".repeat(64);
    expect(tokenMatches(t, t)).toBe(true);
    expect(tokenMatches(t, "a".repeat(63) + "b")).toBe(false);
    expect(tokenMatches(t, "a".repeat(10))).toBe(false);
    expect(tokenMatches(t, undefined)).toBe(false);
  });
});

describe("sites", () => {
  test("subdomains belong to one site", () => {
    expect(siteOf("https://app.example.com/x")).toBe("example.com");
    expect(sameSite("https://app.example.com/a", "https://www.example.com/b")).toBe(true);
    expect(sameSite("https://example.com/", "https://example.org/")).toBe(false);
  });
  test("two-part public suffixes are not treated as one site", () => {
    expect(siteOf("https://shop.example.co.uk/")).toBe("example.co.uk");
    expect(sameSite("https://a.co.uk/", "https://b.co.uk/")).toBe(false);
    expect(siteOf("https://a.or.jp/")).toBe("a.or.jp");
    expect(sameSite("https://a.or.jp/", "https://b.or.jp/")).toBe(false);
    expect(siteOf("https://a.ne.jp/")).toBe("a.ne.jp");
    expect(sameSite("https://a.ne.jp/", "https://b.ne.jp/")).toBe(false);
    expect(sameSite("https://a.go.jp/", "https://b.go.jp/")).toBe(false);
    expect(sameSite("https://a.me.uk/", "https://b.me.uk/")).toBe(false);
    expect(sameSite("https://a.or.kr/", "https://b.or.kr/")).toBe(false);
    expect(sameSite("https://a.id.au/", "https://b.id.au/")).toBe(false);
  });
  test("trailing-dot FQDNs resolve to the same registrable site", () => {
    expect(siteOf("https://bank.example./")).toBe("bank.example");
    expect(siteOf("https://mybank.com./login")).toBe("mybank.com");
    expect(siteOf("https://sub.bank.example./")).toBe("bank.example");
    expect(sameSite("https://bank.example./", "https://bank.example/")).toBe(true);
    expect(siteOf("https://./")).toBe(null);
  });
  test("IPs, localhost and non-web addresses", () => {
    expect(siteOf("http://127.0.0.1:8080/")).toBe("127.0.0.1:8080");
    expect(siteOf("http://127.0.0.1/")).toBe("127.0.0.1");
    expect(siteOf("http://localhost:3000/a")).toBe("localhost:3000");
    expect(siteOf("http://localhost:11434/api")).toBe("localhost:11434");
    expect(siteOf("http://localhost/")).toBe("localhost");
    expect(siteOf("http://localhost:80/")).toBe("localhost");
    expect(siteOf("http://[::1]:3000/")).toBe("[::1]:3000");
    expect(siteOf("http://[::1]/")).toBe("[::1]");
    expect(sameSite("http://localhost:3000/a", "http://localhost:11434/api")).toBe(false);
    expect(sameSite("http://localhost:3000/a", "http://localhost:3000/b")).toBe(true);
    expect(sameSite("http://127.0.0.1:8080/", "http://127.0.0.1:9000/")).toBe(false);
    expect(siteOf("chrome://settings")).toBe(null);
    expect(sameSite("about:blank", "about:blank")).toBe(false);
  });
});

describe("download folder", () => {
  const dir = resolve("/home/u/Downloads/browsteer"); // C:\home\u\… on Windows
  test("bare names and paths inside the folder are accepted", () => {
    expect(resolveSavePath("report.json", dir)).toEqual({ path: join(dir, "report.json") });
    expect(resolveSavePath(`${dir}/sub/a.pdf`, dir)).toEqual({ path: join(dir, "sub", "a.pdf") });
  });
  test("anything that escapes it is refused", () => {
    expect("error" in resolveSavePath("../../.ssh/authorized_keys", dir)).toBe(true);
    expect("error" in resolveSavePath("/etc/hosts", dir)).toBe(true);
    expect("error" in resolveSavePath(`${dir}/../other/x`, dir)).toBe(true);
    expect("error" in resolveSavePath(dir, dir)).toBe(true);
  });
  test("symlinks escaping the download folder are refused", () => {
    const root = mkdtempSync(join(tmpdir(), "browsteer-dl-"));
    try {
      const dl = join(root, "downloads");
      const outside = join(root, "outside");
      mkdirSync(dl);
      mkdirSync(outside);
      writeFileSync(join(outside, "target.txt"), "secret");
      writeFileSync(join(dl, "normal.txt"), "ok");

      let linked = true;
      try {
        symlinkSync(outside, join(dl, "escape-dir"));
        symlinkSync(join(outside, "target.txt"), join(dl, "escape-file.txt"));
        symlinkSync(join(outside, "new.txt"), join(dl, "dangling-file.txt"));
        symlinkSync(join(outside, "missing-dir"), join(dl, "dangling-dir"));
      } catch { linked = false; }

      expect(resolveSavePath("normal.txt", dl)).toEqual({ path: join(dl, "normal.txt") });
      expect(resolveSavePath("fresh/sub/file.json", dl)).toEqual({ path: join(dl, "fresh", "sub", "file.json") });
      if (linked) {
        expect("error" in resolveSavePath("escape-dir/pwn.txt", dl)).toBe(true);
        expect("error" in resolveSavePath("escape-dir/deep/pwn.txt", dl)).toBe(true);
        expect("error" in resolveSavePath("escape-file.txt", dl)).toBe(true);
        expect("error" in resolveSavePath("dangling-file.txt", dl)).toBe(true);
        expect("error" in resolveSavePath("dangling-dir/pwn.txt", dl)).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("upload folder", () => {
  const root = mkdtempSync(join(tmpdir(), "browsteer-up-"));
  const dir = join(root, "upload");
  mkdirSync(dir);
  writeFileSync(join(dir, "icon.png"), "png");
  writeFileSync(join(root, "secret.txt"), "secret");
  mkdirSync(join(dir, "sub"));

  test("a file in the folder is found by name, with its type", () => {
    const r = resolveUploadFile("icon.png", dir) as any;
    expect(r.name).toBe("icon.png");
    expect(r.size).toBe(3);
    expect(r.type).toBe("image/png");
  });
  test("paths out of the folder are refused", () => {
    expect("error" in resolveUploadFile("../secret.txt", dir)).toBe(true);
    expect("error" in resolveUploadFile(join(root, "secret.txt"), dir)).toBe(true);
    expect("error" in resolveUploadFile("~/.ssh/id_ed25519", dir)).toBe(true);
  });
  test("a link inside the folder that points out of it is refused", () => {
    let linked = true;
    try { symlinkSync(join(root, "secret.txt"), join(dir, "link.txt")); } catch { linked = false; } // Windows needs a privilege for links
    if (linked) expect((resolveUploadFile("link.txt", dir) as any).error).toContain("only be uploaded from");
  });
  test("folders, missing files and big files are refused", () => {
    expect("error" in resolveUploadFile("sub", dir)).toBe(true);
    expect("error" in resolveUploadFile("nope.png", dir)).toBe(true);
    expect((resolveUploadFile("icon.png", dir, 2) as any).error).toContain("limit");
  });
  test("a missing folder is created, and nothing is sent", () => {
    const fresh = join(root, "not-yet");
    expect((resolveUploadFile("a.png", fresh) as any).error).toContain("exists now");
    rmSync(root, { recursive: true, force: true });
  });
});

describe("shared hosting is not one site", () => {
  test("each subdomain of a hosting platform is its own site", () => {
    expect(siteOf("https://alice.github.io/x")).toBe("alice.github.io");
    expect(sameSite("https://alice.github.io/", "https://evil.github.io/")).toBe(false);
    expect(sameSite("https://a.vercel.app/", "https://b.vercel.app/")).toBe(false);
    expect(sameSite("https://docs.alice.github.io/", "https://alice.github.io/")).toBe(true);
    expect(siteOf("https://a.s3.amazonaws.com/key")).toBe("a.s3.amazonaws.com");
    expect(sameSite("https://a.s3.amazonaws.com/", "https://b.s3.amazonaws.com/")).toBe(false);
    expect(siteOf("https://a.s3.us-east-1.amazonaws.com/key")).toBe("a.s3.us-east-1.amazonaws.com");
    expect(siteOf("https://b.s3.us-east-1.amazonaws.com/key")).toBe("b.s3.us-east-1.amazonaws.com");
    expect(sameSite("https://a.s3.us-east-1.amazonaws.com/", "https://b.s3.us-east-1.amazonaws.com/")).toBe(false);
    expect(siteOf("https://a.s3-us-west-2.amazonaws.com/key")).toBe("a.s3-us-west-2.amazonaws.com");
    expect(sameSite("https://a.s3-us-west-2.amazonaws.com/", "https://b.s3-us-west-2.amazonaws.com/")).toBe(false);
    expect(siteOf("https://a.s3-website.eu-central-1.amazonaws.com/")).toBe("a.s3-website.eu-central-1.amazonaws.com");
    expect(sameSite("https://a.s3-website.eu-central-1.amazonaws.com/", "https://b.s3-website.eu-central-1.amazonaws.com/")).toBe(false);
    expect(sameSite("https://a.storage.googleapis.com/", "https://b.storage.googleapis.com/")).toBe(false);
    expect(sameSite("https://a.r2.dev/", "https://b.r2.dev/")).toBe(false);
    expect(sameSite("https://a.hf.space/", "https://b.hf.space/")).toBe(false);
    expect(sameSite("https://a.railway.app/", "https://b.railway.app/")).toBe(false);
    expect(siteOf("https://alice.substack.com/p/post")).toBe("alice.substack.com");
    expect(sameSite("https://alice.substack.com/", "https://bob.substack.com/")).toBe(false);
    expect(sameSite("https://a.tumblr.com/", "https://b.tumblr.com/")).toBe(false);
    expect(sameSite("https://a.wixsite.com/", "https://b.wixsite.com/")).toBe(false);
    expect(sameSite("https://a.ondigitalocean.app/", "https://b.ondigitalocean.app/")).toBe(false);
    expect(sameSite("https://proj-a.supabase.co/", "https://proj-b.supabase.co/")).toBe(false);
    expect(sameSite("https://acct-a.blob.core.windows.net/", "https://acct-b.blob.core.windows.net/")).toBe(false);
    // Regional AWS / cloud tenant isolation & newly added multi-tenant / public suffixes.
    expect(siteOf("https://attacker.execute-api.us-east-1.amazonaws.com/prod")).toBe("attacker.execute-api.us-east-1.amazonaws.com");
    expect(siteOf("https://victim.execute-api.us-east-1.amazonaws.com/prod")).toBe("victim.execute-api.us-east-1.amazonaws.com");
    expect(sameSite("https://attacker.execute-api.us-east-1.amazonaws.com/", "https://victim.execute-api.us-east-1.amazonaws.com/")).toBe(false);
    expect(siteOf("https://a.lambda-url.us-east-1.on.aws/")).toBe("a.lambda-url.us-east-1.on.aws");
    expect(siteOf("https://b.lambda-url.us-east-1.on.aws/")).toBe("b.lambda-url.us-east-1.on.aws");
    expect(sameSite("https://a.lambda-url.us-east-1.on.aws/", "https://b.lambda-url.us-east-1.on.aws/")).toBe(false);
    expect(sameSite("https://my-lb-1.us-east-1.elb.amazonaws.com/", "https://my-lb-2.us-east-1.elb.amazonaws.com/")).toBe(false);
    expect(siteOf("https://app1.lovable.app/")).toBe("app1.lovable.app");
    expect(sameSite("https://app1.lovable.app/", "https://app2.lovable.app/")).toBe(false);
    expect(siteOf("https://app1.deno.dev/")).toBe("app1.deno.dev");
    expect(sameSite("https://app1.deno.dev/", "https://app2.deno.dev/")).toBe(false);
    expect(siteOf("https://sub.alice.eu.org/")).toBe("alice.eu.org");
    expect(sameSite("https://alice.eu.org/", "https://bob.eu.org/")).toBe(false);
    expect(sameSite("https://a.ltd.uk/", "https://b.ltd.uk/")).toBe(false);
    expect(sameSite("https://a.plc.uk/", "https://b.plc.uk/")).toBe(false);
    expect(sameSite("https://a.lg.jp/", "https://b.lg.jp/")).toBe(false);
    expect(sameSite("https://a.uk.com/", "https://b.uk.com/")).toBe(false);
    expect(sameSite("https://a.us.com/", "https://b.us.com/")).toBe(false);
    expect(sameSite("https://a.adv.br/", "https://b.adv.br/")).toBe(false);
    expect(sameSite("https://a.azurestaticapps.net/", "https://b.azurestaticapps.net/")).toBe(false);
    expect(sameSite("https://a.replit.app/", "https://b.replit.app/")).toBe(false);
    expect(sameSite("https://a.replit.dev/", "https://b.replit.dev/")).toBe(false);
    expect(sameSite("https://a.render.com/", "https://b.render.com/")).toBe(false);
    expect(sameSite("https://a.koyeb.app/", "https://b.koyeb.app/")).toBe(false);
    expect(sameSite("https://a.streamlit.app/", "https://b.streamlit.app/")).toBe(false);
  });
  test("an unset token matches nothing, not even an empty string", () => {
    expect(tokenMatches("", "")).toBe(false);
  });
});
