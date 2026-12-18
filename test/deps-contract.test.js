import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBridge } from "../src/server.js";

async function fixture(t) {
  const calls = [];
  const { server } = createBridge({
    logger: () => {},
    readInventory: async () => assert.fail("contract tests must not read Dia inventory"),
    windows: { readRegistry: () => [] },
    tabs: { tabBindings: new Map() },
    dia: { executeDiaJavascript: async (...args) => { calls.push(args); return { executed: true }; } }
  });
  const client = new Client({ name: "dia-contract-test", version: "1.0.0" });
  t.after(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, calls };
}

const toolInputs = {
  dia_profiles: [[], { detail: "string", cursor: "string", profile: "string" }],
  dia_profile_focus: [["profileName"], { profileName: "string", windowId: "string" }],
  dia_tab_focus: [["tabId"], { tabId: "string" }],
  dia_tab_execute: [["tabId", "javascript"], { tabId: "string", javascript: "string", acknowledgeNavigation: "integer" }],
  dia_window_create: [["profileName"], { profileName: "string", url: "string", label: "string", keepOpen: "boolean" }],
  dia_windows: [[], { detail: "string", cursor: "string", profile: "string", owner: "string" }],
  dia_window_close: [["windowId"], { windowId: "string", force: "boolean", acknowledgeNavigation: {
    description: "To close after an outside navigation, pass the entryId (or a list, one per flagged tab) reported by this tool.",
    anyOf: [
      { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
      { minItems: 1, type: "array", items: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER } }
    ]
  } }],
  dia_tab_create: [["profileName"], { profileName: "string", url: "string", windowId: "string", target: "string" }],
  dia_tab_recreate: [[], { tabId: "string", targetId: "string", profile: "string", closeOld: "boolean", label: "string" }],
  dia_tab_close: [["profileName"], { profileName: "string", tabId: "string", targetId: "string", acknowledgeNavigation: "integer" }],
  dia_tab_activate: [["profileName"], { profileName: "string", tabId: "string", targetId: "string" }],
  dia_navigate: [["profileName", "url"], { profileName: "string", tabId: "string", targetId: "string", url: "string", acknowledgeNavigation: "integer" }],
  dia_page_state: [["profileName"], { profileName: "string", tabId: "string", targetId: "string", breakHang: "boolean", acknowledgeNavigation: "integer" }],
  dia_evaluate: [["profileName", "expression"], { profileName: "string", tabId: "string", targetId: "string", expression: "string", awaitPromise: "boolean", returnByValue: "boolean", acknowledgeNavigation: "integer" }],
  dia_cdp: [["profileName", "method"], { profileName: "string", tabId: "string", targetId: "string", method: "string", params: "object", acknowledgeNavigation: "integer" }],
  dia_screenshot: [["profileName"], { profileName: "string", tabId: "string", targetId: "string", format: "string", quality: "integer" }],
  dia_upload: [["profileName", "selector", "paths"], { profileName: "string", tabId: "string", targetId: "string", selector: "string", paths: "array", acknowledgeNavigation: "integer" }]
};

test("MCP tools/list preserves every Dia tool's input schema", async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(toolInputs).sort());
  for (const { name, inputSchema } of tools) {
    const [required, properties] = toolInputs[name];
    assert.equal(inputSchema.type, "object", name);
    assert.deepEqual([...(inputSchema.required || [])].sort(), [...required].sort(), name);
    assert.deepEqual(Object.keys(inputSchema.properties).sort(), Object.keys(properties).sort(), name);
    for (const [key, type] of Object.entries(properties)) {
      if (typeof type === "string") assert.equal(inputSchema.properties[key].type, type, `${name}.${key}`);
      else assert.deepEqual(inputSchema.properties[key], type, `${name}.${key}`);
    }
  }
  const schemas = Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema.properties]));
  assert.equal(schemas.dia_window_create.url.default, "about:blank");
  assert.equal(schemas.dia_window_create.keepOpen.default, false);
  assert.equal(schemas.dia_window_close.force.default, false);
  assert.equal(schemas.dia_tab_create.target.default, "agent");
  assert.deepEqual(schemas.dia_tab_create.target.enum, ["agent", "main"]);
  assert.equal(schemas.dia_evaluate.awaitPromise.default, true);
  assert.equal(schemas.dia_evaluate.returnByValue.default, true);
  assert.deepEqual(schemas.dia_cdp.params.default, {});
  assert.equal(schemas.dia_screenshot.format.default, "png");
  assert.deepEqual(schemas.dia_screenshot.format.enum, ["png", "jpeg"]);
  assert.equal(schemas.dia_screenshot.quality.minimum, 0);
  assert.equal(schemas.dia_screenshot.quality.maximum, 100);
  assert.equal(schemas.dia_upload.paths.items.type, "string");
  assert.equal(schemas.dia_upload.paths.minItems, 1);
  assert.ok(schemas.dia_window_create.profileName.description);
});

test("MCP tools/call returns validation errors and keeps serving requests", async t => {
  const { client, calls } = await fixture(t);
  const invalid = [
    ["dia_tab_execute", { tabId: 42, javascript: "1" }, "tabId"],
    ["dia_tab_execute", { tabId: "tab", javascript: false }, "javascript"],
    ["dia_tab_execute", { tabId: "tab" }, "javascript"],
    ["dia_window_create", { profileName: "Alpha", keepOpen: "false" }, "keepOpen"],
    ["dia_window_create", { profileName: "Alpha", label: 42 }, "label"],
    ...[[], [2.5], 2.5, "2", ["2"]].map(acknowledgeNavigation => ["dia_window_close", { windowId: "window", acknowledgeNavigation }, "acknowledgeNavigation"]),
    ["dia_navigate", { profileName: "Alpha", url: "invalid-url" }, "url"],
    ["dia_tab_create", { profileName: "Alpha", target: "invalid" }, "target"],
    ["dia_screenshot", { profileName: "Alpha", quality: "80" }, "quality"],
    ["dia_screenshot", { profileName: "Alpha", quality: 101 }, "quality"],
    ["dia_cdp", { profileName: "Alpha", method: "Runtime.evaluate", params: [] }, "params"],
    ["dia_upload", { profileName: "Alpha", selector: "input", paths: "file" }, "paths"]
  ];
  for (const [name, args, field] of invalid) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name}.${field}`);
    const message = result.content.find(item => item.type === "text")?.text;
    assert.match(message, /validation error/i);
    assert.ok(message.includes(field), message);
  }
  assert.deepEqual(calls, []);
  assert.equal((await client.listTools()).tools.length, Object.keys(toolInputs).length);
  const result = await client.callTool({ name: "dia_tab_execute", arguments: { tabId: "tab", javascript: "1" } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), { executed: true });
  assert.deepEqual(calls, [["tab", "1"]]);
});
