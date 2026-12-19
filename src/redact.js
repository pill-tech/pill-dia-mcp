// Masks card numbers, CVC/CVV and expiry before tool output reaches an agent.
// Mirrors android-phone/scripts/ph.py redact(): keep the two rule sets in step. pill-dia-mcp additionally
// treats every Unicode horizontal space separator (\p{Zs}) and a tab as a card group separator.
// Card numbers: a run is ASCII digit groups joined by dashes or horizontal spaces (any Unicode
// space separator, e.g. the no-break and thin spaces pages put between card groups, or a tab;
// never a line break). A group never touches a letter, digit
// or '_' and never contains a canonical UUID's first digit, so a UUID is matched whole (group 1, kept as
// is) and a run stops before it. Within a run, a card candidate is whole consecutive groups holding 13-19
// digits that pass Luhn; a group is never split. A candidate has at most 6 groups, unless every group in
// it is one digit (a card read out digit by digit). The spans the old one-regex rule checked also count,
// however many groups they have: from the run's first group, the most whole groups within 19 digits; then
// the same from the group after that span (or from the next group when that span is under 13 digits).
// Each group takes its longest candidate; overlapping candidates mask as one span ("•••• " + its last
// four), so a card stays masked when expiry, CVC or other numbers sit next to it. The cap keeps rows of
// small numbers (a calendar's "1 2 ... 31") from hitting Luhn by chance.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const WORD = "[0-9A-Za-z_]";
const GROUP = `(?:(?!${UUID})[0-9])+(?!${WORD})`;
const SEP = String.raw`[\-\t\p{Zs}]+`;
const CARD_RUN = new RegExp(`(${UUID})|((?<!${WORD})${GROUP}(?:${SEP}${GROUP})*)`, "giu");
const SEP_SPLIT = new RegExp(`(${SEP})`, "u");
const MAX_CARD_GROUPS = 6;
// Between a label and its value: up to three words, each side padded by up to six punctuation or
// whitespace characters (':', '=', '-', quotes, brackets, commas, newlines). Covers 'CVC for card is 123',
// JSON '"cvc":"123"' and 'CVV (123)'. Bounded, so unrelated text after the label is not reached.
const GAP = String.raw`((?:[\s:=\-"'()\[\]{},]{0,6}(?:[A-Za-z]{1,20}[\s:=\-"'()\[\]{},]{0,6}){0,3}))`;
const CVC_LABEL = new RegExp(String.raw`(\b(?:cvc|cvv|csc|cvn|security\s*code)\b)` + GAP + String.raw`(\d{3,4})(?!\d)`, "gi");
const EXP_LABEL = new RegExp(String.raw`(\b(?:exp|expiry|expires?|expiration|valid\s*thru|valid\s*through|mm\s*\/\s*yy(?:yy)?)\b)` + GAP + String.raw`(\d{1,2}\s*[\/-]\s*(?:\d{4}|\d{2}))(?!\d)`, "gi");
const SECRET_KEY = /cvc|cvv|ccv|cvn|csc|security.?code|card.?number|cc[-_]?number|cc[-_]?csc|cc[-_]?exp|exp[-_]?(?:date|month|year)|expiry|expiration/i;
// Keys like "exp" or "expires" also hold cookie and token timestamps, so mask them only when the value looks like a card expiry.
const EXP_KEY = /^exp/i;
const EXP_VALUE = /^\s*\d{1,2}\s*[\/-]\s*(?:\d{4}|\d{2})\s*$/;
const SENSITIVE_FIELD = /(?<![a-z])(cvc|cvv|csc|cvn|security[\s_-]*code|card[\s_-]*number|cardnumber|cc[-_]?number|cc[-_]?csc|cc[-_]?exp|expir\w*|valid[\s_-]*thru|exp|mm\s*\/\s*yy(?:yy)?)(?![a-z])/i;
// Attribute names whose values describe a field (CDP attribute lists and field descriptor objects).
const FIELD_ATTRS = new Set(["name", "id", "autocomplete", "placeholder", "aria-label", "label", "title"]);

function luhn(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

function maskGroups(run) {
  const parts = run.split(SEP_SPLIT);
  const groups = parts.filter((_, i) => i % 2 === 0);
  const seps = parts.filter((_, i) => i % 2 === 1);
  if (groups.reduce((n, g) => n + g.length, 0) < 13) return run;
  const k = groups.length;
  // Last group of the longest card candidate starting at each group.
  const longest = new Array(k).fill(-1);
  for (let i = 0; i < k; i++) {
    let digits = "";
    let singles = true;
    for (let j = i; j < k; j++) {
      digits += groups[j];
      singles = singles && groups[j].length === 1;
      if (digits.length > 19 || (j - i >= MAX_CARD_GROUPS && !singles)) break;
      if (digits.length >= 13 && luhn(digits)) longest[i] = j;
    }
  }
  // Also try the spans the old one-regex rule tried, so nothing it masked is missed now.
  for (let s = 0; s < k;) {
    let n = 0;
    let e = s - 1;
    while (e + 1 < k && n + groups[e + 1].length <= 19) n += groups[++e].length;
    if (n < 13) { s += 1; continue; }
    if (luhn(groups.slice(s, e + 1).join(""))) longest[s] = Math.max(longest[s], e);
    s = e + 1;
  }
  let out = "";
  for (let i = 0; i < k;) {
    let end = longest[i];
    if (end < 0) {
      end = i;
      out += groups[i];
    } else {
      for (let s = i + 1; s <= end; s++) end = Math.max(end, longest[s]);
      out += `•••• ${groups.slice(i, end + 1).join("").slice(-4)}`;
    }
    if (end < k - 1) out += seps[end];
    i = end + 1;
  }
  return out;
}

// One card pass only: a second pass could read a mask's last4 plus the digits after it as a new card.
export function redactText(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(CARD_RUN, (match, uuid, run) => (uuid ? match : maskGroups(run)))
    .replace(CVC_LABEL, (_, label, gap) => `${label}${gap}•••`)
    .replace(EXP_LABEL, (_, label, gap) => `${label}${gap}••/••`);
}

function isSensitiveField(values) {
  return values.some(v => typeof v === "string" && SENSITIVE_FIELD.test(v));
}

// Everything under a sensitive value is secret, including CDP previews that nest the real value
// (preview.properties[].value). Only RemoteObject type names survive.
const SAFE_TYPE_KEYS = new Set(["type", "subtype"]);
const SAFE_TYPE_VALUE = /^[A-Za-z]{1,20}$/;
function maskSecret(item) {
  if (Array.isArray(item)) return item.map(maskSecret);
  if (item && typeof item === "object") {
    const out = {};
    for (const [k, v] of Object.entries(item)) {
      out[k] = SAFE_TYPE_KEYS.has(k) && typeof v === "string" && SAFE_TYPE_VALUE.test(v) ? v : maskSecret(v);
    }
    return out;
  }
  return item === null || item === undefined ? item : "[redacted]";
}

function redactArray(arr) {
  const isPairs = arr.length >= 2 && arr.length % 2 === 0 && arr.every(x => typeof x === "string");
  if (!isPairs) return arr.map(redactValue);
  const sensitive = isSensitiveField(arr.filter((_, i) => i % 2 === 1 && FIELD_ATTRS.has(arr[i - 1])));
  return arr.map((item, i) => (sensitive && i % 2 === 1 && arr[i - 1] === "value" ? maskSecret(item) : redactValue(item)));
}

export function redactValue(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return redactArray(value);
  if (value && typeof value === "object") {
    const sensitive = isSensitiveField(Object.entries(value).filter(([k]) => FIELD_ATTRS.has(k)).map(([, v]) => v));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) out[key] = maskSecret(item);
      else if (EXP_KEY.test(key) && typeof item === "string" && EXP_VALUE.test(item)) out[key] = "[redacted]";
      else if (sensitive && key === "value") out[key] = maskSecret(item);
      else out[key] = redactValue(item);
    }
    return out;
  }
  return value;
}

export function safeErrorMessage(error) {
  return redactText(error?.message || String(error));
}
