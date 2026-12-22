// Output shaping for the two listing tools, dia_profiles and dia_windows.
//
// With many windows and profiles the full listings run to hundreds of kilobytes
// (every window's tab list, once per profile), past what an agent's tool result
// can hold. So both tools answer with a compact summary by default: one row per
// profile, or one row per window, with counts instead of tab lists. detail
// "full" returns the complete listing, paged by a size budget with a `next`
// cursor so no single reply overflows.
import { createHash } from "node:crypto";
import { redactValue } from "./redact.js";

export const DETAILS = ["compact", "full"];
export const OWNER_FILTERS = ["user", "agent", "this_session", "other_agent", "orphaned_agent", "unknown"];
const AGENT_OWNERS = new Set(["this_session", "other_agent", "orphaned_agent"]);
export const DEFAULT_PAGE_BYTES = 24_000;
const TITLE_CHARS = 60;
// Compact dia_windows rows carry a shorter active-tab title, and the whole reply
// stays under COMPACT_WINDOWS_BYTES however many windows Dia has open: inside
// 4 KB with room left for the stale-inventory note (about 50 bytes).
export const ACTIVE_TAB_CHARS = 40;
export const COMPACT_WINDOWS_BYTES = 3_800;

export function pageBytes(value) {
  const bytes = Number(value ?? process.env.DIA_LIST_PAGE_BYTES);
  return Number.isFinite(bytes) && bytes >= 1_000 ? Math.floor(bytes) : DEFAULT_PAGE_BYTES;
}

// How long a cursor page may reuse the native read its listing started from.
export const DEFAULT_PAGE_REUSE_MS = 60_000;
export function pageReuseMs(value) {
  const raw = value ?? process.env.DIA_LIST_PAGE_REUSE_MS;
  const ms = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? Math.min(Math.floor(ms), 600_000) : DEFAULT_PAGE_REUSE_MS;
}

export function wantsFull({ detail, cursor } = {}) {
  return detail === "full" || (detail === undefined && typeof cursor === "string" && cursor.length > 0);
}

const sameName = (a, b) => typeof a === "string" && typeof b === "string" && a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;

export function truncate(text, max = TITLE_CHARS) {
  if (typeof text !== "string") return "";
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

// Page text cut short can no longer be recognised by redaction (a card number cut
// at the limit is just digits), so compact fields are redacted whole, then cut.
export const clip = (text, max = TITLE_CHARS) => truncate(typeof text === "string" ? redactValue(text) : text, max);

const tabIds = rows => new Set(rows.flatMap(row => (row.tabs || []).map(tab => tab.id)));

// One row per Dia profile, from the window × profile rows of the full listing.
export function summarizeProfiles(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    if (!groups.has(row.profile)) groups.set(row.profile, []);
    groups.get(row.profile).push(row);
  }
  return [...groups].map(([name, group]) => {
    const contexts = new Set(group.map(row => row.mappingStatus === "mapped" ? row.browserContextId : null));
    const context = contexts.size === 1 ? [...contexts][0] : null;
    const index = group.map(row => row.index).find(Number.isFinite);
    return { name, ...(Number.isFinite(index) ? { index } : {}), contextId: context,
      cdp: context ? "mapped" : "unmapped",
      windows: group.filter(row => (row.tabs || []).length).length, tabs: tabIds(group).size };
  }).sort((a, b) => (a.index ?? Infinity) - (b.index ?? Infinity) || a.name.localeCompare(b.name));
}

function ownerCounts(windows) {
  const counts = { total: 0, user: 0, agent: 0 };
  for (const window of windows || []) {
    counts.total++;
    if (window.owner === "user") counts.user++;
    else if (AGENT_OWNERS.has(window.owner)) counts.agent++;
    else counts.unknown = (counts.unknown || 0) + 1;
  }
  return counts;
}

function compactCdp(cdp) {
  if (!cdp) return undefined;
  return { reachable: Boolean(cdp.reachable), endpoint: cdp.endpoint,
    ...(cdp.reachable && cdp.version?.Browser ? { browser: cdp.version.Browser } : {}),
    ...(cdp.reachable ? {} : { hint: cdp.hint }) };
}

const compactGone = gone => (gone || []).map(({ windowId, label, profile, keepOpen, cause, goneAt, note, tabs }) =>
  ({ windowId, ...(label ? { label: clip(label, 80) } : {}), profile, keepOpen: Boolean(keepOpen), cause, goneAt, note,
    ...(keepOpen && tabs?.length ? { reopenTabs: tabs.length } : {}) }));

// Cursors name a position (row, then tab within the row) plus a fingerprint of
// the rows' identities, so a page asked for after windows open or close is
// refused instead of silently skipping or repeating rows. A cursor inside a row
// also carries a fingerprint of that row's tabs, so tabs opened or closed there
// between pages refuse it too.
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 10);
function fingerprint(rows, key) {
  return hash(rows.map(key));
}
const itemsPrint = items => hash(items.map(item => item?.id ?? item));

export class CursorError extends Error {}

const CHANGED = "Dia's windows changed since this cursor was issued. Call again without cursor to start over.";

function parseCursor(cursor, print) {
  if (cursor === undefined || cursor === null || cursor === "") return { row: 0, item: 0, rowPrint: null };
  const match = /^(\d{1,6})\.(\d{1,6})\.([0-9a-f]{10})(?:\.([0-9a-f]{10}))?$/.exec(String(cursor));
  if (!match) throw new CursorError("Invalid cursor. Pass the `next` value from the previous page, or leave cursor out to start over.");
  if (match[3] !== print) throw new CursorError(CHANGED);
  return { row: Number(match[1]), item: Number(match[2]), rowPrint: match[4] ?? null };
}

const size = value => Buffer.byteLength(JSON.stringify(value) ?? "");

// Bytes of a page outside its header and rows: the row list's key, rows, next.
const ENVELOPE_BYTES = 80;

// What is left for rows once a page's other fields are in. At least a quarter of
// the budget stays for rows, so paging still advances under a large header.
function budget(maxBytes = DEFAULT_PAGE_BYTES, header) {
  return Math.max(Math.floor(maxBytes / 4), maxBytes - size(header) - ENVELOPE_BYTES);
}

// Page 1 also carries the listing's metadata lists (recently closed windows,
// pending and in-flight agent windows, the window summary). Keep that header
// within the three quarters of the budget rows do not reserve, so page 1 stays
// inside the budget too: entries are dropped from the end of whichever list
// currently takes the most bytes until the header fits, so one bloated list never
// empties a compact one, and each trimmed list keeps its first entries and says
// how many were left out (`<list>Omitted`). Rows and cursors are unchanged.
const HEADER_LISTS = ["recentlyGone", "pendingAgentWindows", "agentWindowCreations", "windows"];
export function fitHeader(header, maxBytes = DEFAULT_PAGE_BYTES) {
  const limit = maxBytes - Math.floor(maxBytes / 4) - ENVELOPE_BYTES;
  if (size(header) <= limit) return header;
  const lists = HEADER_LISTS.filter(key => Array.isArray(header[key]) && header[key].length);
  const itemBytes = Object.fromEntries(lists.map(key => [key, header[key].map(item => size(item) + 1)]));
  const keep = Object.fromEntries(lists.map(key => [key, header[key].length]));
  const used = Object.fromEntries(lists.map(key => [key, itemBytes[key].reduce((sum, bytes) => sum + bytes, 0)]));
  const build = () => {
    const out = { ...header };
    for (const key of lists) if (keep[key] < header[key].length) {
      out[key] = header[key].slice(0, keep[key]);
      out[`${key}Omitted`] = header[key].length - keep[key];
    }
    return out;
  };
  let out = header, estimate = size(header);
  while (estimate > limit) {
    // Ties go to the earlier list, so the result does not depend on item order.
    let heaviest = null;
    for (const key of lists) if (keep[key] && (!heaviest || used[key] > used[heaviest])) heaviest = key;
    if (!heaviest) break;
    if (keep[heaviest] === header[heaviest].length) estimate += heaviest.length + 24; // its `<list>Omitted` count
    keep[heaviest]--;
    used[heaviest] -= itemBytes[heaviest][keep[heaviest]];
    estimate -= itemBytes[heaviest][keep[heaviest]];
    if (estimate <= limit) { out = build(); estimate = size(out); }
  }
  return out === header ? build() : out;
}

// Pages rows by a byte budget. A row's `sub` list (its tabs) may be split across
// pages; a split row carries `${sub}From` and `${sub}Total`. Every page holds at
// least one row or item, so paging always advances.
export function pageRows(rows, { cursor, maxBytes = DEFAULT_PAGE_BYTES, sub, key }) {
  const print = fingerprint(rows, key);
  let { row, item, rowPrint } = parseCursor(cursor, print);
  if (item > 0) {
    const items = sub && row < rows.length && Array.isArray(rows[row][sub]) ? rows[row][sub] : null;
    if (!items || rowPrint !== itemsPrint(items)) throw new CursorError(CHANGED);
  }
  const out = [];
  let used = 0;
  while (row < rows.length) {
    const current = rows[row];
    const items = sub && Array.isArray(current[sub]) ? current[sub] : null;
    if (!items) {
      const bytes = size(current) + 1;
      if (out.length && used + bytes > maxBytes) break;
      out.push(current); used += bytes; row++; item = 0;
      continue;
    }
    const { [sub]: _, ...head } = current;
    const start = Math.min(item, items.length);
    let bytes = size(head) + sub.length + 40;
    if (out.length && used + bytes > maxBytes) break;
    const taken = [];
    let next = start;
    while (next < items.length) {
      const itemBytes = size(items[next]) + 1;
      if ((out.length || taken.length) && used + bytes + itemBytes > maxBytes) break;
      taken.push(items[next]); bytes += itemBytes; next++;
    }
    if (out.length && !taken.length && next < items.length) break;
    const split = start > 0 || next < items.length;
    out.push({ ...head, [sub]: taken, ...(split ? { [`${sub}From`]: start, [`${sub}Total`]: items.length } : {}) });
    used += bytes;
    if (next < items.length) { item = next; break; }
    row++; item = 0;
  }
  const within = item > 0 ? `.${itemsPrint(rows[row][sub])}` : "";
  return { rows: out, next: row < rows.length ? `${row}.${item}.${print}${within}` : null, total: rows.length };
}

const profileKey = row => [row.windowId, row.profile];
const windowKey = window => window.id;

export function shapeProfiles(full, { detail, cursor, profile, maxBytes } = {}) {
  const rows = (full.profiles || []).filter(row => profile === undefined || sameName(row.profile, profile));
  const { profiles: _, windows, cdp, recentlyGone, active, ...rest } = full;
  if (!wantsFull({ detail, cursor })) {
    return { ...rest, detail: "compact", active: active ?? null, cdp: compactCdp(cdp), windows: ownerCounts(windows),
      profiles: summarizeProfiles(rows),
      ...(recentlyGone?.length ? { recentlyGone: compactGone(recentlyGone) } : {}),
      more: "Tabs per window and profile: detail \"full\" (paged; pass next as cursor). Windows: dia_windows." };
  }
  const first = !cursor;
  const header = fitHeader({ ...rest, detail: "full", ...(first ? { active, recentlyGone, windows, cdp } : {}) }, maxBytes);
  const page = pageRows(rows, { cursor, maxBytes: budget(maxBytes, header), sub: "tabs", key: profileKey });
  return { ...header, profiles: page.rows, rows: page.total, next: page.next };
}

function windowProfile(window) {
  if (window.agentProfile) return window.agentProfile;
  if (window.activeProfile) return window.activeProfile;
  const names = window.profileNames || [];
  return names.length === 1 ? names[0] : null;
}

function matchesWindow(window, { profile, owner }) {
  if (owner !== undefined) {
    if (owner === "agent" ? !AGENT_OWNERS.has(window.owner) : window.owner !== owner) return false;
  }
  if (profile !== undefined) {
    const names = [window.agentProfile, window.activeProfile, ...(window.profileNames || [])];
    if (!names.some(name => sameName(name, profile))) return false;
  }
  return true;
}

// Keeps compact dia_windows under its byte budget on a Dia with many windows.
// Agent windows (what an agent routes to) are kept first, then the focused window
// and windows closing, then windows of unknown owner, then the user's windows,
// each in listing order; kept rows stay in listing order. `reply(rows, omitted)` builds the whole reply, so the
// budget counts every byte of it, the `omitted` count and its hint included. The
// owner and profile filters or detail "full" reach the rows left out. Row fields
// are already redacted and cut, so dropping whole rows never exposes part of one.
export function capCompactRows(rows, reply, maxBytes = COMPACT_WINDOWS_BYTES) {
  const all = reply(rows, 0);
  if (size(all) <= maxBytes) return all;
  // The longest the envelope can get: every row left out.
  let used = size(reply([], rows.length));
  const rank = row => AGENT_OWNERS.has(row.owner) ? 0 : row.focused || row.closing || row.closeRequested ? 1 : row.owner === "user" ? 3 : 2;
  const order = rows.map((_, index) => index).sort((a, b) => rank(rows[a]) - rank(rows[b]) || a - b);
  const keep = new Set();
  // Stop at the first row that does not fit, so what is kept is always a prefix
  // of that order: every agent window is listed before any user window.
  for (const index of order) {
    const bytes = size(rows[index]) + 1;
    if (used + bytes > maxBytes) break;
    keep.add(index); used += bytes;
  }
  return reply(rows.filter((_, index) => keep.has(index)), rows.length - keep.size);
}

// `windows` are classified inventory windows that still carry their profiles
// and tabs; the full rows keep today's shape (profile names and a tab count).
export function shapeWindows(full, windows, { detail, cursor, profile, owner, maxBytes, compactBytes = COMPACT_WINDOWS_BYTES } = {}) {
  const annotated = windows.map(window => ({ window,
    profileNames: window.profiles.filter(entry => entry.tabs.length).map(entry => entry.name) }));
  const selected = annotated.filter(({ window, profileNames }) => matchesWindow({ ...window, profileNames }, { profile, owner }));
  const filters = { ...(profile !== undefined ? { profile } : {}), ...(owner !== undefined ? { owner } : {}) };
  const { windows: _, pendingAgentWindows, agentWindowCreations, recentlyGone, ...rest } = full;
  if (!wantsFull({ detail, cursor })) {
    const rows = selected.map(({ window, profileNames }) => {
      const tabs = window.profiles.flatMap(entry => entry.tabs);
      const active = tabs.find(tab => tab.id === window.activeTabId);
      const agent = AGENT_OWNERS.has(window.owner);
      // Only the focused window says so: false and unknown are the default.
      return { id: window.id, owner: window.owner, profile: windowProfile({ ...window, profileNames }),
        tabs: new Set(tabs.map(tab => tab.id)).size,
        activeTab: active ? clip(active.title || active.url || "", ACTIVE_TAB_CHARS) : null,
        ...(window.frontmost === true ? { focused: true } : {}),
        ...(agent && window.label ? { label: clip(window.label, 80) } : {}),
        ...(agent && window.keepOpen ? { keepOpen: true } : {}),
        ...(window.closing ? { closing: true } : {}),
        ...(window.closeRequested ? { closeRequested: true } : {}) };
    });
    const pending = pendingAgentWindows?.length || 0;
    const creations = agentWindowCreations?.length || 0;
    const more = "Agent window records, pending ownership, recently closed windows: detail \"full\".";
    return capCompactRows(rows, (kept, omitted) => ({ ...rest, detail: "compact",
      ...(Object.keys(filters).length ? { filters, matched: rows.length } : {}),
      total: windows.length, windows: kept, ...(omitted ? { omitted } : {}),
      ...(pending ? { pendingAgentWindows: pending } : {}),
      ...(creations ? { agentWindowCreations: creations } : {}),
      ...(recentlyGone?.length ? { recentlyGone: recentlyGone.length } : {}),
      more: omitted ? `${omitted} more ${omitted === 1 ? "window" : "windows"} not listed (agent windows are kept first): filter with owner or profile, or detail "full". ${more}` : more }),
    compactBytes);
  }
  const rows = selected.map(({ window, profileNames }) => {
    const { profiles, ...head } = window;
    return { ...head, profiles: profileNames, tabCount: new Set(profiles.flatMap(entry => entry.tabs.map(tab => tab.id))).size };
  });
  const first = !cursor;
  const header = fitHeader({ ...rest, detail: "full", ...(Object.keys(filters).length ? { filters } : {}),
    ...(first ? { recentlyGone, pendingAgentWindows, agentWindowCreations } : {}) }, maxBytes);
  const page = pageRows(rows, { cursor, maxBytes: budget(maxBytes, header), key: windowKey });
  return { ...header, windows: page.rows, rows: page.total, next: page.next };
}
