// Version handshake between the extension, the hub and each session's shim:  bun test test/version.test.ts
import { describe, expect, test } from "bun:test";
import { MIN_EXT_VERSION, VERSION, cmpVersion, extensionVersionNote, isExtensionCompatible } from "../bridge/version";

describe("cmpVersion", () => {
  test("numeric, not lexical", () => {
    expect(cmpVersion("2.0.0", "2.0.0")).toBe(0);
    expect(cmpVersion("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(cmpVersion("1.8.0", "2.0.0")).toBeLessThan(0);
    expect(cmpVersion("2.0", "2.0.0")).toBe(0);
    expect(cmpVersion("2.0.1", "2.0")).toBeGreaterThan(0);
  });
});

describe("isExtensionCompatible", () => {
  test("true when extension is within [minExt, bridge]", () => {
    expect(isExtensionCompatible("2.3.0", "2.3.0", "2.2.0")).toBe(true);
    expect(isExtensionCompatible("2.2.0", "2.3.0", "2.2.0")).toBe(true);
    expect(isExtensionCompatible("2.2.5", "2.3.0", "2.2.0")).toBe(true);
  });
  test("false when older than minExt, newer than bridge, or missing", () => {
    expect(isExtensionCompatible("2.1.9", "2.3.0", "2.2.0")).toBe(false);
    expect(isExtensionCompatible("2.4.0", "2.3.0", "2.2.0")).toBe(false);
    expect(isExtensionCompatible(null, "2.3.0", "2.2.0")).toBe(false);
    expect(isExtensionCompatible(undefined, "2.3.0", "2.2.0")).toBe(false);
    expect(isExtensionCompatible("", "2.3.0", "2.2.0")).toBe(false);
  });
  test("defaults are self-consistent", () => {
    expect(isExtensionCompatible(VERSION)).toBe(true);
    expect(isExtensionCompatible(MIN_EXT_VERSION)).toBe(true);
  });
});

describe("extension/bridge mismatch note", () => {
  test("silent when they match", () => expect(extensionVersionNote(VERSION)).toBeNull());
  test("silent when older extension is still protocol-compatible", () => {
    expect(extensionVersionNote("2.2.0", "2.3.0", "2.2.0")).toBeNull();
  });
  test("incompatible older extension is told how to update and minimum version", () => {
    const note = extensionVersionNote("2.0.1", "2.3.0", "2.2.0");
    expect(note).toContain("Check for Updates");
    expect(note).toContain("2.2.0+");
  });
  test("a newer extension asks for a bridge update", () => expect(extensionVersionNote("2.4.0", "2.3.0", "2.2.0")).toContain("bun run update"));
  test("an extension that reports nothing predates the handshake", () => expect(extensionVersionNote(null, "2.3.0", "2.2.0")).toContain("older than the bridge"));
});

test("VERSION is package.json's", async () => {
  expect(VERSION).toBe((await Bun.file(new URL("../package.json", import.meta.url)).json()).version);
});
