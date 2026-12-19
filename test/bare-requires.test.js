import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bareRequires } from '../scripts/bare-requires.mjs';

test('release bundles may require only Node built-ins and ws optional add-ons', () => {
  const bundle = [
    'const fs = require("fs"); const p = __require("node:path"); const s = require("stream/promises");',
    'try { require("bufferutil"); } catch {} try { __require("utf-8-validate"); } catch {}',
    "const sdk = require('@modelcontextprotocol/sdk/server/mcp.js'); const ws = __require(\"ws\"); const z = require( `zod` );",
    'const lock = require("proper-lockfile"); const local = require("./helper.js");',
    'obj.require("not-a-call-site"); my_require("also-not"); const fn = require; fn("dynamic-is-out-of-scope");'
  ].join('\n');
  assert.deepEqual(bareRequires(bundle), ['./helper.js', '@modelcontextprotocol/sdk/server/mcp.js', 'proper-lockfile', 'ws', 'zod']);
  assert.deepEqual(bareRequires('require("crypto"); require("node:test"); require("bufferutil");'), []);
  // Code generators keep require() snippets as strings; those are text, not calls.
  const codegen = [
    `equal.code = 'require("ajv/dist/runtime/equal").default';`,
    'ucs2length.code = "require(\\"ajv/dist/runtime/ucs2length\\").default";',
    'const code = _`require("ajv/dist/runtime/validation_error").default`;',
    'const fmt = _`require("ajv-formats/dist/formats").${exportName}`;'
  ].join('\n');
  assert.deepEqual(bareRequires(codegen), []);
  assert.deepEqual(bareRequires(`${codegen}\nconst real = require("ajv/dist/runtime/equal");`), ['ajv/dist/runtime/equal'], 'a real call next to them is still caught');
});
