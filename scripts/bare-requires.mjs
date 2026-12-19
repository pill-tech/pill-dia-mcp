// The release bundle runs with no node_modules, so a bare require() of anything but a
// Node built-in would fail at runtime. The one allowed exception: ws's optional native
// add-ons, which it loads inside try/catch and which esbuild leaves external.
import { builtinModules } from 'node:module';

const BUILTINS = new Set(builtinModules);
export const OPTIONAL_ADDONS = new Set(['bufferutil', 'utf-8-validate']);
// A call site, not text: never right after an identifier character, a member dot or a
// quote. Ajv keeps generated-code snippets such as 'require("ajv/dist/runtime/equal")'
// as strings for standalone output; they are never run here.
const REQUIRE = /(?<![\w$.'"`])(?:__require|require)\(\s*(["'`])([^"'`]+)\1\s*\)/g;

const builtin = specifier => specifier.startsWith('node:') || BUILTINS.has(specifier);

// Returns every required specifier that would need a node_modules package.
export function bareRequires(text) {
  const found = new Set();
  for (const [, , specifier] of text.matchAll(REQUIRE)) {
    if (!builtin(specifier) && !OPTIONAL_ADDONS.has(specifier)) found.add(specifier);
  }
  return [...found].sort();
}
