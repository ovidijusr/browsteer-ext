// MCP wire protocol & tool registration contract:  bun test test/mcp.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { VERSION } from "../bridge/version";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

interface ToolAnnotations {
  readOnlyHint?: unknown;
  destructiveHint?: unknown;
  idempotentHint?: unknown;
  openWorldHint?: unknown;
  [k: string]: unknown;
}

interface McpTool {
  name: string;
  title?: string;
  description?: unknown;
  inputSchema?: {
    type?: unknown;
    properties?: Record<string, { type?: unknown; [k: string]: unknown }>;
    required?: string[];
    [k: string]: unknown;
  };
  annotations?: ToolAnnotations;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

const EXPECTED_TOOLS = [
  "browser_pair",
  "browser_snapshot",
  "browser_links",
  "browser_form",
  "browser_click",
  "browser_fill",
  "browser_scan",
  "browser_dialogs",
  "browser_select",
  "browser_upload",
  "browser_options",
  "browser_read",
  "browser_navigate",
  "browser_wait_for",
  "browser_fetch",
  "browser_requests",
  "browser_html",
  "browser_tabs",
  "browser_tab",
  "browser_pin",
  "browser_press",
  "browser_pick",
  "browser_save_filter",
  "browser_find",
  "browser_do",
  "browser_compare",
  "browser_memos",
  "browser_pursue",
  "browser_list_filters",
  "browser_delete_filter",
] as const;

const PURE_OBSERVATION_TOOLS = [
  "browser_snapshot",
  "browser_links",
  "browser_form",
  "browser_scan",
  "browser_options",
  "browser_read",
  "browser_wait_for",
  "browser_html",
  "browser_tabs",
  "browser_pick",
  "browser_list_filters",
] as const;

const DESTRUCTIVE_ACTION_TOOLS = [
  "browser_click",
  "browser_upload",
  "browser_tab",
  "browser_press",
  "browser_find",
  "browser_do",
  "browser_compare",
  "browser_memos",
  "browser_pursue",
  "browser_delete_filter",
] as const;

const NON_DESTRUCTIVE_MUTATION_TOOLS = [
  "browser_pair",
  "browser_fill",
  "browser_dialogs",
  "browser_select",
  "browser_navigate",
  "browser_fetch",
  "browser_requests",
  "browser_pin",
  "browser_save_filter",
] as const;

async function fetchMcpWireMetadata(): Promise<{
  initResult: any;
  tools: McpTool[];
}> {
  const proc = Bun.spawn([process.execPath, "run", "bridge/mcp.ts"], {
    cwd: ROOT,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const readResponse = async (expectedId: number, timeoutMs = 10_000): Promise<JsonRpcResponse> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (msg.id === expectedId) return msg;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for JSON-RPC response id=${expectedId}`);
      }

      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(remaining).then(() => ({ done: true as const, value: undefined, timedOut: true as const })),
      ]);

      if ("timedOut" in chunk && chunk.timedOut) {
        throw new Error(`Timed out waiting for JSON-RPC response id=${expectedId}`);
      }
      if (chunk.done) {
        throw new Error(`MCP process stdout closed before response id=${expectedId}`);
      }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };

  const send = (payload: Record<string, unknown>) => {
    proc.stdin.write(JSON.stringify(payload) + "\n");
  };

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "browsteer-mcp-test", version: "1.0.0" },
      },
    });
    const initResp = await readResponse(1);
    if (initResp.error) {
      throw new Error(`initialize failed: ${initResp.error.message}`);
    }

    send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const listResp = await readResponse(2);
    if (listResp.error) {
      throw new Error(`tools/list failed: ${listResp.error.message}`);
    }

    return {
      initResult: initResp.result,
      tools: listResp.result.tools as McpTool[],
    };
  } finally {
    try {
      await reader.cancel();
    } catch {}
    try {
      proc.stdin.end();
    } catch {}
    try {
      proc.kill();
    } catch {}
    await proc.exited;
  }
}

describe("MCP wire contract (bridge/mcp.ts)", () => {
  let initResult: any;
  let tools: McpTool[] = [];
  let byName = new Map<string, McpTool>();

  beforeAll(async () => {
    const res = await fetchMcpWireMetadata();
    initResult = res.initResult;
    tools = res.tools;
    byName = new Map(tools.map((t) => [t.name, t]));
  });

  afterAll(() => {
    byName.clear();
  });

  test("initialize reports browsteer server metadata, tools capability, and workflow instructions", () => {
    expect(initResult.serverInfo).toEqual({
      name: "browsteer",
      version: VERSION,
    });
    expect(initResult.capabilities).toBeDefined();
    expect(initResult.capabilities.tools).toBeDefined();
    expect(typeof initResult.instructions).toBe("string");
    expect(initResult.instructions.trim().length).toBeGreaterThan(0);
    expect(initResult.instructions).toContain("YOLO");
    expect(initResult.instructions).toContain("browser_do");
    expect(initResult.instructions).toContain("browser_wait_for");
  });

  test("tools/list exposes all 30 registered browser_* tools and no unexpected extras", () => {
    expect(tools).toHaveLength(EXPECTED_TOOLS.length);
    expect(EXPECTED_TOOLS).toHaveLength(30);
    const actualNames = tools.map((t) => t.name);

    // Every expected tool is present
    for (const name of EXPECTED_TOOLS) {
      expect(byName.has(name)).toBe(true);
    }

    // No unexpected/untested tool was missed
    const expectedSet = new Set<string>(EXPECTED_TOOLS);
    const unexpected = actualNames.filter((n) => !expectedSet.has(n));
    expect(unexpected).toEqual([]);
  });

  test("every tool has a non-empty description, valid object inputSchema, and all four boolean annotation hints", () => {
    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect((tool.description as string).trim().length).toBeGreaterThan(0);

      expect(tool.inputSchema).toBeDefined();
      expect(typeof tool.inputSchema).toBe("object");
      expect(tool.inputSchema).not.toBeNull();
      expect(tool.inputSchema!.type).toBe("object");
      expect(typeof tool.inputSchema!.properties).toBe("object");

      expect(tool.annotations).toBeDefined();
      expect(typeof tool.annotations).toBe("object");
      expect(tool.annotations).not.toBeNull();
      expect(typeof tool.annotations!.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations!.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations!.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations!.openWorldHint).toBe("boolean");
    }
  });

  test("annotation categories partition all 30 tools without overlap or omission", () => {
    const partitioned = [
      ...PURE_OBSERVATION_TOOLS,
      ...DESTRUCTIVE_ACTION_TOOLS,
      ...NON_DESTRUCTIVE_MUTATION_TOOLS,
    ];
    expect(new Set(partitioned).size).toBe(partitioned.length);
    expect([...partitioned].sort()).toEqual([...EXPECTED_TOOLS].sort());
  });

  test("pure observation tools advertise readOnlyHint: true, destructiveHint: false", () => {
    for (const name of PURE_OBSERVATION_TOOLS) {
      const tool = byName.get(name)!;
      expect(tool.annotations!.readOnlyHint).toBe(true);
      expect(tool.annotations!.destructiveHint).toBe(false);
    }
  });

  test("action/mutation tools advertise readOnlyHint: false, destructiveHint: true", () => {
    for (const name of DESTRUCTIVE_ACTION_TOOLS) {
      const tool = byName.get(name)!;
      expect(tool.annotations!.readOnlyHint).toBe(false);
      expect(tool.annotations!.destructiveHint).toBe(true);
    }
  });

  test("non-destructive state/session tools advertise readOnlyHint: false, destructiveHint: false", () => {
    for (const name of NON_DESTRUCTIVE_MUTATION_TOOLS) {
      const tool = byName.get(name)!;
      expect(tool.annotations!.readOnlyHint).toBe(false);
      expect(tool.annotations!.destructiveHint).toBe(false);
    }
  });

  test("browser_pair schema exposes optional key and browser string properties", () => {
    const pair = byName.get("browser_pair")!;
    const props = pair.inputSchema!.properties!;
    expect(props.key).toBeDefined();
    expect(props.key!.type).toBe("string");
    expect(props.browser).toBeDefined();
    expect(props.browser!.type).toBe("string");

    const required = pair.inputSchema!.required ?? [];
    expect(required).not.toContain("key");
    expect(required).not.toContain("browser");
  });

  test("multi-browser override parameter is injected on all tools except browser_pair and browser_compare", () => {
    for (const tool of tools) {
      const props = tool.inputSchema!.properties!;
      if (tool.name === "browser_compare") {
        expect(props.browsers).toBeDefined();
        expect(props.browser).toBeUndefined();
      } else {
        expect(props.browser).toBeDefined();
        expect(props.browser!.type).toBe("string");
        expect(tool.inputSchema!.required ?? []).not.toContain("browser");
      }
    }
  });

  test("tools/list strips $schema keys and ±9007199254740991 integer-bound bloat", () => {
    const serialized = JSON.stringify(tools);
    expect(serialized).not.toContain('"$schema"');
    expect(serialized).not.toContain("9007199254740991");
    expect(serialized).not.toContain("-9007199254740991");
  });

  test("browser_wait_for exposes pure-observation annotations and wait/snapshot properties", () => {
    const waitFor = byName.get("browser_wait_for")!;
    expect(waitFor.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const props = waitFor.inputSchema!.properties!;
    for (const key of [
      "text",
      "textGone",
      "selector",
      "selectorGone",
      "enabled",
      "urlIncludes",
      "networkIdleMs",
      "timeoutMs",
      "snapshot",
    ]) {
      expect(props[key]).toBeDefined();
    }
  });

  test("browser_navigate exposes Phase 1 wait, timeoutMs, and snapshot properties", () => {
    const nav = byName.get("browser_navigate")!;
    const props = nav.inputSchema!.properties!;
    expect(props.url).toBeDefined();
    expect(props.wait).toBeDefined();
    expect(props.wait!.type).toBe("boolean");
    expect(props.timeoutMs).toBeDefined();
    expect(props.snapshot).toBeDefined();
    expect(props.snapshot!.enum).toEqual(["none", "interactive", "full"]);
  });

  test("browser_fetch exposes Phase 1 batch urls, concurrency, saveDir, and extract properties", () => {
    const fetchTool = byName.get("browser_fetch")!;
    const props = fetchTool.inputSchema!.properties!;
    expect(props.urls).toBeDefined();
    expect(props.urls!.type).toBe("array");
    expect(props.concurrency).toBeDefined();
    expect(props.concurrency!.type).toBe("integer");
    expect(props.saveDir).toBeDefined();
    expect(props.saveDir!.type).toBe("string");
    expect(props.extract).toBeDefined();
    expect(props.extract!.type).toBe("string");
  });

  test("browser_do steps schema exposes Phase 1 fillForm, select, waitFor, read, and Round 3 finalSnapshot", () => {
    const doTool = byName.get("browser_do")!;
    const props = doTool.inputSchema!.properties!;
    const stepsProp = props.steps as {
      type?: unknown;
      items?: { properties?: Record<string, { type?: unknown; [k: string]: unknown }> };
    };
    expect(stepsProp).toBeDefined();
    expect(stepsProp.type).toBe("array");
    const stepProps = stepsProp.items?.properties;
    expect(stepProps).toBeDefined();
    expect(stepProps!.fillForm).toBeDefined();
    expect(stepProps!.select).toBeDefined();
    expect(stepProps!.waitFor).toBeDefined();
    expect(stepProps!.read).toBeDefined();
    expect(props.finalSnapshot).toBeDefined();
    expect(props.finalSnapshot!.enum).toEqual(["diff", "interactive", "full", "none"]);
  });

  test("Round 3 schema efficiency & bounds: tools/list <= 21000 bytes, settleMs & bounds present", () => {
    const wireBytes = Buffer.byteLength(JSON.stringify({ tools }));
    expect(wireBytes).toBeLessThanOrEqual(21_000);

    const serialized = JSON.stringify(tools);
    expect(serialized).not.toContain('"propertyNames"');
    expect(serialized).not.toContain('"additionalProperties":false');
    expect(serialized).not.toContain('"required":[]');

    expect(byName.get("browser_press")!.inputSchema!.properties!.settleMs).toBeDefined();
    expect(byName.get("browser_select")!.inputSchema!.properties!.settleMs).toBeDefined();
    expect(byName.get("browser_links")!.inputSchema!.properties!.limit!.maximum).toBe(500);
    expect(byName.get("browser_requests")!.inputSchema!.properties!.limit!.maximum).toBe(200);
    expect(byName.get("browser_html")!.inputSchema!.properties!.offset!.minimum).toBe(0);
  });

  test("Round 4 caps, honest ref wording, and <= 18.5 KB wire budget", () => {
    const wireBytes = Buffer.byteLength(JSON.stringify({ tools }));
    expect(wireBytes).toBeLessThanOrEqual(18_500);

    expect(initResult.instructions).toContain("Refs stay stable for the life of the page; use snapshot:'diff' after actions.");
    expect(initResult.instructions).not.toContain("until the next DOM change");

    expect(byName.get("browser_fetch")!.inputSchema!.properties!.maxBytes!.maximum).toBe(100_000);
    expect(byName.get("browser_html")!.inputSchema!.properties!.maxBytes!.maximum).toBe(100_000);
    expect(byName.get("browser_fill")!.inputSchema!.properties!.snapshot).toBeDefined();
  });
});
