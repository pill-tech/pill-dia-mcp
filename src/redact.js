// Masks card numbers, CVC/CVV, expiry and secrets in URLs before tool output reaches an agent.
// The card rules mirror android-phone/scripts/ph.py redact(): keep the two rule sets in step. pill-dia-mcp additionally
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
// The fields a screenshot covers (screenshot-redact.js): there a wrong match only turns text into dots, so more names count.
export const SCREENSHOT_FIELD = new RegExp(`${SENSITIVE_FIELD.source}|(?<![a-z])(?:ccv|pan|card[\\s_-]*verification|verification[\\s_-]*value|password|passwd|passphrase)(?![a-z])`, "i");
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

// Secrets in URLs, cut before the card rules run: sandbox preview keys (`_token=`), credentials in a query or
// fragment, Pill pairing keys (`t=pd_...`) and download links (`/d/<hub>/<token>`), and `user:pass@`. The preview
// and download rules mirror pill's link_tokens.rs. Only output is cut; a tab always gets the address it was given.
// Text is read one logical character at a time, so a parameter is found however it is escaped (`%26`, `%2526`,
// `\u0026`, `&amp;`), and each character is read a fixed number of times, whatever the input.
export const HIDDEN = "[redacted]";
// What the rules above and below leave where they cut something: that text, a card's bullets, a CVC's and an expiry's.
const MASK = /\[redacted\]|•{3,4}|••\/••/;
// The first mask `text` holds, or null. Text with one came from a reply, and is not what the page or cookie holds.
export const heldMask = text => MASK.exec(text)?.[0] ?? null;
const PREVIEW_PARAM = /(?:^|[^a-z0-9])_token$/;
// Whatever comes before the word: new_password, accountPassword, repassword. After it, only what still names a password:
// password_confirmation, password2, and a form's password[new] read as password_new, but not password_hint. A bare
// `pass` (`?pass=`, `user[pass]`, `pass1`) is left out on purpose: it is an everyday word (?pass=2, a boarding pass), so
// the name alone would hide too many ordinary values. A field with type=password is masked whatever its name.
const PASSWORD = "[a-z0-9_-]*(?:password|passwd|pwd|pass[_-]?phrase)" +
  "(?:[_-]?(?:new|old|current|confirm|confirmation|repeat|retype|verify|again|first|second|[0-9]))?";
// Named prefixes only, so pageToken and nextToken stay.
const SECRET_PARAM = new RegExp(`^(?:${PASSWORD}|token|[a-z0-9_-]*[_-]token|(?:access|auth|id|refresh|session|csrf|api|bearer|preview|download|invite|reset|verify|pair|pairing|oauth)token|api[_-]?key|x[_-]api[_-]key|private[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|api[_-]?secret|oauth[_-]?token[_-]?secret|secret|auth|authorization|sig|signature|x[_-](?:amz|goog)[_-](?:signature|credential))$`);
const ASSIGNMENT = /=|%(?:25)*3d|\\(?:u00|x)3d/i;
// Typed by a person, so it may hold a comma or a bracket. Every other secret is machine-made and may only hold a |, as
// `id|secret` keys do.
const TYPED_PARAM = new RegExp(`^(?:${PASSWORD}|secret|auth|authorization)$`);
const AMP_ENTITY = /^(?:amp|#0*38|#x0*26);$/i;
const COLOUR_CODE = /\[[\d;:]*m/y;
// What stands for a preview key instead of being one: $TOKEN, ${T}, {token}, (\w+), ***, %s, [^&]*.
const PLACEHOLDER = /\$[\w{(]|\(|\{[\w.-]*\}|\*{2}|%(?![0-9a-f]{2})|\[\^/iy;
// The same as a whole value in quotes, where a password like "$ecret!" is one.
const QUOTED_PLACEHOLDER = /^(?:\[redacted\]|\$\w+|\$\{[^{}]*\}|\$\([^()]*\)|\{[\w.-]*\}|\*{2,}|%[a-z]|\[\^.*)$/i;
// Text between two quotes that is code or markup: "?token="+key+"&x=1", "?token=" class="a", "?token=").concat(key,"b".
const BETWEEN_QUOTES = /^(?:[\s,;)\]}:>|=?&]|(["'])(?![^"']*\1$)|\/>|\.\w+\(|\+(?:.*\+$|.*[\s,;()[\]:|?}]))/;
// The longest way to write a quote that is read, four levels of JSON inside JSON. Nested quotes are each searched to
// their own end, so without a limit deeper and deeper ones would cost more than linear time.
const LONGEST_QUOTE = 16;
// What a cut leaves as it is, whatever the parameter: a value already cut, and a template's ${key}.
const LEFT_VALUE = /\[redacted\]|\$\{[^{}&#"'<>\r\n]*\}/y;
// Outside a query, a key in quotes of its own, as link_tokens.rs reads one: _token="...", _token=\"...\", _token=$'...'.
const QUOTED_VALUE = /\$?(\\*)(["'])([\w\-.~%+/=]{8,})\1\2/y;
const SHELL_QUOTE = /\$\\*["']/y;
const DOUBLED_LEAST = 16;
const SLASH = String.raw`(?:/|\\{1,4}(?:/|u002[fF]|x2[fF])|%(?:25){0,3}2[fF])`;
const DOWNLOAD_LINK = new RegExp(`(${SLASH}d${SLASH}[a-z2-7]{32}${SLASH})[A-Za-z0-9_-]{16,}`, "g");
const NEXT_ADDRESS = new RegExp(`[a-z][a-z0-9+.-]{0,15}:${SLASH}{2}`, "iy");
const AUTHORITY = new RegExp(String.raw`(?:https?|wss?|ftps?)(?::|%(?:25){0,3}3a)${SLASH}+`, "gi");

function hexAt(text, at, length) {
  let value = 0;
  for (let i = at; i < at + length; i++) {
    const code = text.charCodeAt(i);
    const digit = code >= 48 && code <= 57 ? code - 48 : code >= 65 && code <= 70 ? code - 55 : code >= 97 && code <= 102 ? code - 87 : -1;
    if (digit < 0) return -1;
    value = value * 16 + digit;
  }
  return value;
}

// The logical character at `at`: its code, where it ends, and how many times it is percent-encoded. Kept in module
// variables, as an object per character would dominate the cost.
let unitCode = 0, unitEnd = 0, unitDepth = 0;
function readUnit(text, at) {
  unitCode = text.charCodeAt(at);
  unitEnd = at + 1;
  unitDepth = 0;
  if (unitCode === 37) { // %
    let hex = at + 1, depth = 1;
    while (text.startsWith("25", hex) && hexAt(text, hex + 2, 2) >= 0) { hex += 2; depth++; }
    const code = hexAt(text, hex, 2);
    if (code >= 0) { unitCode = code; unitEnd = hex + 2; unitDepth = depth; }
  } else if (unitCode === 92) { // A run of backslashes, as JSON inside JSON doubles them.
    let next = at + 1;
    while (text.charCodeAt(next) === 92) next++;
    unitEnd = next;
    const letter = text[next];
    if (letter === "u" || letter === "x") {
      const length = letter === "u" ? 4 : 2, code = hexAt(text, next + 1, length);
      if (code >= 0) { unitCode = code; unitEnd = next + 1 + length; }
    } else if (letter === "/" || letter === '"' || letter === "'") { unitCode = letter.charCodeAt(0); unitEnd = next + 1; }
    else if (letter === "n" || letter === "r" || letter === "t") { unitCode = 10; unitEnd = next + 1; }
  }
}

const isNameCode = code => (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95 || code === 45;
const isSpace = code => code <= 32 || code === 127 || (code >= 160 && /\s/.test(String.fromCharCode(code)));
const codes = chars => new Set([...chars].map(char => char.charCodeAt(0)));
const VALUE_END = codes("&#\"'<>`\\"), ENCODED_VALUE_END = codes("&#\"'<>"), CLOSING = codes(";)|,]}");
const PIPE = codes("|"), NONE = codes("");
const AUTHORITY_END = codes("/?#\"'<>`\\");
const endsValue = () => isSpace(unitCode) || (unitDepth ? ENCODED_VALUE_END : VALUE_END).has(unitCode);

// Where the value at `at` ends. `level` is how many times its own parameter is percent-encoded: `%26` ends the value
// of `token%3D`, but is part of the value of `token=`. A closing bracket or comma ends the value at once, unless it is
// one the value may hold: then only with nothing more of the value behind it, or with another address.
function valueEnd(text, at, level, holds) {
  while (at < text.length) {
    readUnit(text, at);
    let next = unitEnd;
    if (unitDepth <= level) {
      if (endsValue()) return at;
      if (!unitDepth && CLOSING.has(unitCode)) {
        if (!holds.has(unitCode)) return at;
        for (; next < text.length; next = unitEnd) {
          readUnit(text, next);
          if (unitDepth || !holds.has(unitCode)) break;
        }
        if (next >= text.length || (unitDepth <= level && (endsValue() || (!unitDepth && CLOSING.has(unitCode))))) return at;
        NEXT_ADDRESS.lastIndex = next;
        if (NEXT_ADDRESS.test(text)) return at;
      }
    }
    at = next;
  }
  return at;
}

function decode(text, at, end) {
  let out = "";
  for (; at < end; at = unitEnd) { readUnit(text, at); out += String.fromCharCode(unitCode); }
  return out;
}

// A browser writes the quote of `#t="pd_..."` as %22.
function isPairingKey(text, at) {
  readUnit(text, at);
  if (unitCode === 34 || unitCode === 39) at = unitEnd;
  for (const char of "pd_") {
    readUnit(text, at);
    if (String.fromCharCode(unitCode).toLowerCase() !== char) return false;
    at = unitEnd;
  }
  return true;
}

// The span between the quote at `at` and the one that closes it, written the same way (", \", %22), or null when there
// is none or when what they hold is no value.
function quotedSpan(text, at, level) {
  readUnit(text, at);
  if (unitDepth > level || (unitCode !== 34 && unitCode !== 39)) return null;
  const start = unitEnd, open = text.slice(at, start), quote = open.at(-1);
  if (open.length > LONGEST_QUOTE) return null;
  let end;
  if (quote === '"' || quote === "'") {
    const escapes = open.length - 1;
    for (end = text.indexOf(quote, start); end >= 0; end = text.indexOf(quote, end + 1)) {
      let before = 0;
      while (end - before > start && text.charCodeAt(end - before - 1) === 92) before++;
      if (before < escapes) return null; // The string around it ends here.
      if (before === escapes || (!escapes && before % 2 === 0)) break;
    }
    end -= escapes;
  } else end = text.indexOf(open, start);
  if (end <= start) return null;
  const raw = text.slice(start, end), value = decode(raw, 0, raw.length);
  if (/[\r\n]/.test(raw) || !/[\p{L}\p{N}]/u.test(value) || BETWEEN_QUOTES.test(value) || QUOTED_PLACEHOLDER.test(value)) return null;
  return [start, end];
}

// The span to cut from the value at `at` of parameter `name`, or null. `inQuery`: the name follows a ? & or #.
function secretSpan(text, at, name, inQuery, level) {
  name = name.toLowerCase();
  const preview = PREVIEW_PARAM.test(name), pairing = name === "t";
  if (!preview && !(inQuery && (pairing || SECRET_PARAM.test(name)))) return null;
  SHELL_QUOTE.lastIndex = at;
  const shell = SHELL_QUOTE.test(text);
  let start = at;
  readUnit(text, at);
  const doubled = at < text.length && unitCode === 61 && unitDepth <= level;
  if (doubled) start = unitEnd;
  if (!inQuery) {
    QUOTED_VALUE.lastIndex = at;
    const quoted = QUOTED_VALUE.exec(text);
    if (quoted) {
      const end = QUOTED_VALUE.lastIndex - quoted[1].length - 1;
      return [end - quoted[3].length, end];
    }
  } else if (!doubled || pairing) {
    const quoted = quotedSpan(text, shell ? start + 1 : start, level);
    if (quoted) return pairing && !isPairingKey(text, quoted[0]) ? null : quoted;
  }
  if (shell || (pairing && !isPairingKey(text, start))) return null;
  PLACEHOLDER.lastIndex = start;
  if (preview && PLACEHOLDER.test(text)) return null;
  // Text that only starts like a value to leave is still a value.
  LEFT_VALUE.lastIndex = start;
  const from = LEFT_VALUE.test(text) ? LEFT_VALUE.lastIndex : start;
  const end = valueEnd(text, from, level, preview ? NONE : TYPED_PARAM.test(name) ? CLOSING : PIPE);
  // Outside a query, a short `_token==x` is a comparison.
  return end === from || (doubled && !inQuery && end - start < DOUBLED_LEAST) ? null : [start, end];
}

// Where the rest of an `&` written for HTML ends (`amp;`, `#38;`, `#x26;`, and `amp;amp;` when escaped twice), with
// any of it percent-encoded; `at` when it is a plain `&`.
function ampersandEnd(text, at) {
  let entity = "";
  for (let next = at; next < text.length && entity.length < 8; next = unitEnd) {
    readUnit(text, next);
    entity += String.fromCharCode(unitCode);
    if (unitCode === 59) {
      if (!AMP_ENTITY.test(entity)) break;
      at = unitEnd;
      entity = "";
    } else if (unitCode !== 35 && !isNameCode(unitCode)) break;
  }
  return at;
}

// Cuts the spans `spanAt(text, at, name, inQuery, level)` picks from the values of the parameters in `text`. With
// `nested`, a query name with brackets, as forms write one (`user[password]=`, `user%5Bpassword%5D=`, `token[]=`), goes
// by its last part that names something (`password[0][value]=` is a password), or by its last two when only they name a
// secret (`password[new]=`).
function cutParams(text, spanAt, nested = false) {
  if (!ASSIGNMENT.test(text)) return text;
  let out = "", kept = 0, nameAt = 0, escaped = false, inQuery = false, inRoute = false, depth = 0;
  // The bracketed name being read: its part so far, whether a bracket is open, and how many times the parameter itself
  // is percent-encoded. A browser encodes the brackets alone, which says nothing about where the value ends.
  let group = null;
  for (let at = 0, next; at < text.length; at = next) {
    readUnit(text, at);
    next = unitEnd;
    if (isNameCode(unitCode)) { escaped ||= next - at > 1; continue; }
    const code = unitCode, own = unitDepth;
    const closed = group && !group.open && nameAt === at ? group : null; // Right behind a `]`.
    if (code === 61 && (nameAt < at || closed)) {
      const name = closed ? partsName(closed.before, closed.name) : escaped ? decode(text, nameAt, at) : text.slice(nameAt, at);
      const span = spanAt(text, next, name, inQuery || Boolean(closed), Math.max(closed ? closed.depth : depth, own));
      if (span) {
        out += text.slice(kept, span[0]) + HIDDEN;
        kept = next = span[1];
      }
    } else if (code === 38) next = ampersandEnd(text, next);
    else if (code === 27) { // A terminal's colour code shows as nothing.
      COLOUR_CODE.lastIndex = next;
      if (COLOUR_CODE.test(text)) next = COLOUR_CODE.lastIndex;
    }
    if (nested && code === 91 && (closed || (inQuery && nameAt < at))) { // [
      group = closed || { before: "", name: decode(text, nameAt, at), depth };
      group.open = true;
    } else if (code === 93 && group?.open) { // ]
      const part = decode(text, nameAt, at);
      if (namesPart(part)) { group.before = group.name; group.name = part; }
      group.open = false;
    } else group = null;
    // A hash router's `#/`, `#!` and `#!/` start a fragment's parameters as `#` does.
    inRoute = code === 35 || (inRoute && nameAt === at && (code === 47 || code === 33));
    inQuery = code === 63 || code === 38 || inRoute;
    nameAt = next; escaped = false; depth = own;
  }
  return kept ? out + text.slice(kept) : text;
}

const redactParams = text => cutParams(text, secretSpan, true);

// Everything before the last @ of an address's authority, as a URL parser reads it. An @ further on is an email.
function redactUserinfo(text) {
  let out = "", kept = 0, match;
  AUTHORITY.lastIndex = 0;
  while ((match = AUTHORITY.exec(text))) {
    const start = AUTHORITY.lastIndex;
    let level = 0, end = -1;
    for (let at = match.index + match[0].search(/[:%]/); at < start; at = unitEnd) { readUnit(text, at); level = Math.max(level, unitDepth); }
    for (let at = start; at < text.length; at = unitEnd) {
      readUnit(text, at);
      if (unitDepth > level) continue;
      if (isSpace(unitCode) || AUTHORITY_END.has(unitCode) || (level && unitCode === 38)) break;
      if (unitCode === 64) end = at;
    }
    if (end <= start) continue;
    if (text.slice(start, end) !== HIDDEN) { out += text.slice(kept, start) + HIDDEN; kept = end; }
    AUTHORITY.lastIndex = end;
  }
  return kept ? out + text.slice(kept) : text;
}

// Userinfo goes first, as a password may hold a parameter; it and the parameters go again after a cut, which can
// leave an @ or a parameter's name where neither stood before. Cutting twice gives the same text.
export function redactUrlSecrets(text) {
  if (typeof text !== "string") return text;
  const said = redactUserinfo(text);
  const cut = redactParams(redactParams(said).replace(DOWNLOAD_LINK, `$1${HIDDEN}`));
  return cut === said ? said : redactUserinfo(cut);
}

// An OAuth sign-in comes back as `?code=...&state=...`. A page can take that out of its address with replaceState, but
// Chromium keeps what was first opened in a history entry's userTypedURL, which no page can clear. `code` and `state`
// are everyday names too (?state=open, ?code=SAVE10), so they are cut only from a navigation history, and there only
// where something marks the address as a callback.
const OAUTH_CALLBACK_PARAM = /^(?:code|state|oauth[_-]?verifier|session[_-]?state)$/;
const CALLBACK_SEGMENT = /^(?:oauth2?|oidc|auth|sso|cb|callback)(?:\.[a-z0-9]+)?$|oauth|callback|(?<![a-z])oidc/i;
// `/myOidcReturn`, `/SSOOidc`, `/signInOIDC`: a capital starts the word where the rule above, which ignores case, sees a
// letter before it. After another capital, `OIDC` must also end the word (`/SSOOIDC`), or it may be `ANDROIDCourse`.
const CAMEL_OIDC = /Oidc|[a-z]OIDC|OIDC(?![A-Za-z])/;
const isCallbackSegment = segment => CALLBACK_SEGMENT.test(segment) || CAMEL_OIDC.test(segment);
const LOOPBACK_HOST = /^(?:(?:.+\.)?localhost|127(?:\.\d{1,3}){3}|\[::1\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\])\.?$/i;

// The value at `at` of a parameter whose value a server picks, so it may hold a comma or a bracket: whether there is one,
// cut already or not, and the span to cut, or null.
function serverValue(text, at, level) {
  readUnit(text, at);
  const start = at < text.length && unitCode === 61 && unitDepth <= level ? unitEnd : at;
  const quoted = start === at ? quotedSpan(text, start, level) : null;
  if (quoted) return { held: true, span: quoted };
  LEFT_VALUE.lastIndex = start;
  const rest = LEFT_VALUE.test(text) ? LEFT_VALUE.lastIndex : start;
  const end = valueEnd(text, rest, level, CLOSING);
  return { held: end > start, span: end === rest ? null : [start, end] };
}

// `text` with its callback parameters cut, and the names of those holding a value, cut already or not.
function cutCallbackParams(text) {
  const names = new Set();
  const cut = cutParams(text, (from, at, param, inQuery, level) => {
    param = param.toLowerCase();
    if (!inQuery || !OAUTH_CALLBACK_PARAM.test(param)) return null;
    const { held, span } = serverValue(from, at, level);
    if (held) names.add(param.replace(/[_-]/g, ""));
    return span;
  });
  return { cut, names };
}

// What `view-source:` stands before, when that has a scheme of its own or a port. The rest may be a path alone
// (`view-source:/callback`), which would be read as a host without it.
const withoutViewSource = text => text.replace(/^(?:view-source:)+(?=[a-z][a-z0-9+.-]*:)/i, "");

// The address `text` is, or null. Chromium titles an untitled page with its address, which may lack its scheme (read as
// `scheme`, as `localhost:8080/` alone would parse as one) and hold plain spaces after its path. An app's own scheme may
// be followed by one slash: `com.example.app:/done`. One named after a domain may have no path at all
// (`com.example.app:?code=`), as no browser writes a host with an empty port.
function parseAddress(text, scheme = "https:") {
  text = withoutViewSource(text);
  if (/\s/.test(text.split(/[?#]/, 1)[0])) return null;
  for (const address of /^[a-z][a-z0-9+.-]*:\/|^[a-z][a-z0-9+-]*\.[a-z0-9+.-]*:[?#]/i.test(text) ? [text] : [`${scheme}//${text}`, text]) {
    try { return new URL(address); } catch (_) { /* Not an address written this way. */ }
  }
  return null;
}

const isWeb = url => /^https?:$/.test(url.protocol);
// A URL parser decodes and lowercases a web address's host, but leaves an app scheme's as it was written.
const plainHost = host => decode(host, 0, host.length);
const plainPath = url => decode(url.pathname, 0, url.pathname.length).replace(/\/{2,}/g, "/").replace(/\/$/, "");

function isCallback(text, names) {
  if (names.has("code") && names.has("state")) return true;
  if (names.has("oauthverifier") || names.has("sessionstate")) return true;
  const url = parseAddress(text);
  if (!url) return false;
  const host = plainHost(url.hostname);
  if (LOOPBACK_HOST.test(host) || plainPath(url).split("/").some(isCallbackSegment)) return true;
  // An app claims a scheme named after its domain to be sent its sign-ins (RFC 8252), and `myapp://callback` has its
  // path's first segment where a web address has its host.
  return !isWeb(url) && (url.protocol.includes(".") || isCallbackSegment(host));
}

// Whether the page at `current` took the callback parameter out of `earlier`, the address it was opened at or is titled
// with. There is one in `names`: any two are a callback already.
function isScrubbed(earlier, names, current) {
  const kept = cutCallbackParams(current).names;
  if ([...names].every(name => kept.has(name))) return false;
  const to = parseAddress(current), from = parseAddress(earlier, to && isWeb(to) ? to.protocol : undefined);
  if (!from || !to || plainHost(from.host).toLowerCase() !== plainHost(to.host).toLowerCase() || plainPath(from) !== plainPath(to)) return false;
  // Chromium may open what was typed as http: over https:.
  return from.protocol === to.protocol || (from.protocol === "http:" && to.protocol === "https:");
}

// `pages` are the addresses that may be what the page at `text` has made of its own since.
function redactCallback(text, ...pages) {
  const { cut, names } = cutCallbackParams(text);
  if (!names.size) return text;
  return isCallback(text, names) || pages.some(page => typeof page === "string" && isScrubbed(text, names, page)) ? cut : text;
}

const cutAddress = (url, current) => typeof url === "string" ? redactCallback(url, current) : url;

function redactHistoryEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const { userTypedURL: typed, url, title } = entry, out = { ...entry };
  if (typeof typed === "string") out.userTypedURL = redactCallback(typed, url);
  if (typeof url === "string") out.url = redactCallback(url);
  if (typeof title === "string") {
    out.title = out.userTypedURL !== typed || out.url !== url ? cutCallbackParams(title).cut : redactCallback(title, url);
  }
  return out;
}

// The address of a page a tab has left, with its OAuth callback parameters cut.
export const redactLeftAddress = url => cutAddress(url);

// A copy of a target with the OAuth callback parameters in its address and title cut.
export const redactTargetAddress = redactHistoryEntry;

const isAt = (entry, address) => typeof entry?.url === "string" && typeof address === "string" && withoutViewSource(entry.url) === withoutViewSource(address);

// The guard info and target of a raw history reply, cut as the history beside them is, so they don't repeat what it hides.
// Both were read before the history was, so they are also judged by its current entry: the page may have taken a
// parameter out of its address since, and only the entry keeps the address first opened. The tab may have moved on since
// too, which leaves that in an older entry. Older ones are read only then, as the ordinary `/list` is often followed by
// `/list?state=open`.
export function historyEnvelope(info, target, history) {
  const entries = Array.isArray(history?.entries) ? history.entries : [], current = entries[history?.currentIndex];
  const cutOwn = address => {
    if (typeof address !== "string") return address;
    const isKept = entries.some(entry => isAt(entry, address));
    return redactCallback(address, ...(isKept ? [current] : entries).map(entry => entry?.url));
  };
  const cutInfo = Object.entries(info).map(([key, change]) =>
    [key, change && typeof change === "object" && "to" in change ? { ...change, to: cutOwn(change.to) } : change]);
  const { url, title } = target, out = { ...target };
  if (typeof url === "string") out.url = cutOwn(url);
  if (typeof title === "string") {
    const shown = isAt(current, url) ? [current] : entries.filter(entry => entry === current || isAt(entry, url));
    const isCut = out.url !== url || shown.some(entry => {
      const cut = redactHistoryEntry(entry);
      return cut?.userTypedURL !== entry?.userTypedURL || cut?.url !== entry?.url;
    });
    out.title = isCut ? cutCallbackParams(title).cut : cutAddress(cutAddress(title, url), current?.url);
  }
  return { info: Object.fromEntries(cutInfo), target: out };
}

// Everyday names that a reply keeps (?key=PROJ-1) but that hold a credential too often to be written to disk. With those
// always cut (token, secret, password, auth), they are the names reopenTabs in gone-windows.js drops a query for.
const UNSTORED_PARAM = /^(?:code|key|session)$/;
const cutUnstored = text => cutParams(text, (from, at, name, inQuery, level) =>
  inQuery && UNSTORED_PARAM.test(name.toLowerCase()) ? serverValue(from, at, level).span : null);
// A title is a page's text, so the card rules hold too. An address keeps its numbers, which are ids far more often.
const cutStoredUrl = url => redactUrlSecrets(cutUnstored(url));
const cutStoredTitle = title => redactText(cutUnstored(title));
// An address that is itself the page, or a script.
const EMBEDDED = /^\s*(?:view-source:\s*)*(?:data|javascript):/i;
const cutEmbedded = text => EMBEDDED.exec(text)[0] + HIDDEN;

// The address and title of a tab as they may be written to disk: more is cut than from a reply, as no caller waits for
// them. A title is read next to its address, which can show that a parameter in it is a sign-in's.
export function redactStoredAddress({ url, title }) {
  const cut = redactHistoryEntry({ url, title }), embedded = EMBEDDED.test(url);
  return { url: embedded ? cutEmbedded(url) : cutStoredUrl(cut.url),
    // The title of an untitled page is its address.
    title: embedded && EMBEDDED.test(title) ? cutEmbedded(title) : cutStoredTitle(cut.title) };
}

// The name of a window as it may be written to disk. Dia names a window after its active tab, so the name is read next
// to the addresses of `tabs`, those that may have given it, as each one's title is. That comes before anything else is
// cut, as a download link's key is part of the path the two are matched by. When no tab has the name as its title, the
// page has moved on and nothing shows what the name held: then what may be a sign-in's or a page's own text goes too.
export function redactStoredName(name, tabs) {
  const known = tabs.some(tab => tab.title === name);
  if (EMBEDDED.test(name) && (!known || tabs.some(tab => EMBEDDED.test(tab.url)))) return cutEmbedded(name);
  const cut = known ? tabs.reduce((title, { url }) => redactHistoryEntry({ url, title }).title, name) : cutCallbackParams(name).cut;
  return cutStoredTitle(cut);
}

// A copy of a Page.getNavigationHistory result with the OAuth callback parameters in its entries cut.
export function redactNavigationHistory(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.entries)) return result;
  return { ...result, entries: result.entries.map(redactHistoryEntry) };
}

export const isSecretParam = name => PREVIEW_PARAM.test(name.toLowerCase()) || SECRET_PARAM.test(name.toLowerCase());

// Whether a part of a name says what the field holds. An empty part, a number and `value` leave that to the part before.
const namesPart = part => /\D/.test(part) && !/^value$/i.test(part);

// The name a field goes by, given its last two parts: the last, unless only both together name a secret, as in
// `password[new]`. `auth[user]` and `token[type]` name none.
function partsName(before, last) {
  const both = `${before}_${last}`;
  return before && !isSecretParam(last) && isSecretParam(both) ? both : last;
}

// One card pass only: a second pass could read a mask's last4 plus the digits after it as a new card.
export function redactText(text) {
  if (typeof text !== "string") return text;
  return redactUrlSecrets(text)
    .replace(CARD_RUN, (match, uuid, run) => (uuid ? match : maskGroups(run)))
    .replace(CVC_LABEL, (_, label, gap) => `${label}${gap}•••`)
    .replace(EXP_LABEL, (_, label, gap) => `${label}${gap}••/••`);
}

// The first `limit` characters of a long `text`, redacted before it is cut, as a secret cut in half may no longer be
// recognised. A reader that cannot send all of its text sends up to `limit + spare` characters. Text that long may itself
// end inside a secret, so only the start that reads the same without its last `spare` characters is shown. They are left
// off before redaction, which can shorten a text full of secrets by more than `spare`.
export function redactStart(text, limit, spare) {
  const cut = redactText(text).slice(0, limit);
  if (text.length < limit + spare) return cut;
  const sooner = redactText(text.slice(0, -spare));
  let same = 0;
  while (same < cut.length && cut[same] === sooner[same]) same++;
  return cut.slice(0, same);
}

function isSensitiveField(values) {
  return values.some(v => typeof v === "string" && SENSITIVE_FIELD.test(v));
}

// Whether a field's own name, as in `{name: "_token", value}`, is one whose value a URL would have cut. A name goes by its
// last part, whatever its framework joins them with: `user[password]`, `Input.Password`, `next-auth.session-token`. So a
// translation row, `{name: "login.password", value: "Passwort"}`, is masked too: a form's field may have that very name.
function isSecretName(name) {
  if (typeof name !== "string" || name.length > 200) return false;
  const parts = name.split(/[[\].:$]+/).filter(namesPart);
  return isSecretParam(partsName(parts.at(-2) ?? "", parts.at(-1) ?? ""));
}
// Which of a field's own values are secret, by its attributes. Only those a form sends or finds a field by count: a label
// is prose. A password input needs no name. A `<meta name="csrf-token">` has its value in `content`; so has a section of
// a page or a file named `auth`, but as prose, which has spaces. A flat list may hold several fields, so each attribute
// is given as all of its values, and one that is secret hides them all. That hides an ordinary field beside it too, but
// attributes come in any order and may be missing, so which value belongs to which name is a guess, and a wrong one shows
// a secret.
function secretKeys(names, ids, types) {
  const named = names.some(isSecretName);
  return { value: named || ids.some(isSecretName) || types.some(type => typeof type === "string" && /^password$/i.test(type)), content: named };
}
const holdsFieldSecret = (secret, key, item) => key === "value" ? secret.value :
  key === "content" && secret.content && typeof item === "string" && !/\s/.test(item.trim());
// An empty field, a flag and a missing value hold no secret, and whether a field is filled in is worth knowing.
// A CDP handle (`<isolate>.<context>.<n>`) names a value without holding it, and the next command needs it.
const OBJECT_HANDLE = /^-?\d{1,20}\.\d{1,20}\.\d{1,20}$/;
function maskFilled(item) {
  if (item === "" || typeof item === "boolean") return item;
  const masked = maskSecret(item);
  if (typeof item?.type === "string" && typeof item.objectId === "string" && OBJECT_HANDLE.test(item.objectId)) masked.objectId = item.objectId;
  return masked;
}

// Everything under a sensitive value is secret, including CDP previews that nest the real value
// (preview.properties[].value). Only RemoteObject type names survive.
const SAFE_TYPE_KEYS = new Set(["type", "subtype"]);
const SAFE_TYPE_VALUE = /^[A-Za-z]{1,20}$/;
// Names for the keys of `out`, a copy of `value`, as a script may key its result by URL. Keys that differ only in what
// is cut are numbered, past any name `value` already uses, so no row is lost.
function cutKeys(value, out) {
  const counts = new Map();
  return key => {
    const cut = redactUrlSecrets(key);
    if (cut === key) return key;
    let name = cut, count = counts.get(cut) || 1;
    if (count > 1) name = `${cut} (${count})`;
    while (Object.hasOwn(value, name) || Object.hasOwn(out, name)) name = `${cut} (${++count})`;
    counts.set(cut, count + 1);
    return name;
  };
}

function maskSecret(item) {
  if (Array.isArray(item)) return item.map(maskSecret);
  if (item && typeof item === "object") {
    const out = {}, keyFor = cutKeys(item, out);
    for (const [k, v] of Object.entries(item)) {
      out[keyFor(k)] = SAFE_TYPE_KEYS.has(k) && typeof v === "string" && SAFE_TYPE_VALUE.test(v) ? v : maskSecret(v);
    }
    return out;
  }
  return item === null || item === undefined ? item : "[redacted]";
}

// Chromium draws what a field holds in a shadow root of its own, which DOM.getDocument and DOM.describeNode return with
// `pierce`. Nothing in there names the field, so all its text goes, and attributes such as a month's aria-valuetext. Their
// ids go too: asked for alone by one, a part comes without the root that tells what it is. The tree and what the parts are
// called stay.
const PART_NAMES = new Set(["pseudo", "id", "class", "part", "type"]), PART_IDS = new Set(["nodeId", "backendNodeId", "parentId"]);

// `isFilled` tells which items, by their place, hold what was typed into a field, whatever they are called.
function redactArray(arr, inFieldPart, isFilled = () => false) {
  const redact = (item, i) => isFilled(i) ? maskFilled(item) : redactIn(item, inFieldPart);
  const isPairs = arr.length >= 2 && arr.length % 2 === 0 && arr.every(x => typeof x === "string");
  if (!isPairs) return arr.map(redact);
  const sensitive = isSensitiveField(arr.filter((_, i) => i % 2 === 1 && FIELD_ATTRS.has(arr[i - 1])));
  const valuesOf = key => arr.filter((_, i) => i % 2 === 1 && arr[i - 1] === key);
  const secret = secretKeys(valuesOf("name"), valuesOf("id"), valuesOf("type"));
  return arr.map((item, i) => {
    if (i % 2 === 0) return redact(item, i);
    if (sensitive && arr[i - 1] === "value") return maskSecret(item);
    return holdsFieldSecret(secret, arr[i - 1], item) ? maskFilled(item) : redact(item, i);
  });
}

// `inFieldPart`: whether `value` is inside a field's own shadow root.
function redactIn(value, inFieldPart) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return redactArray(value, inFieldPart);
  if (value && typeof value === "object") {
    const inPart = inFieldPart || value.shadowRootType === "user-agent";
    const sensitive = isSensitiveField(Object.entries(value).filter(([k]) => FIELD_ATTRS.has(k)).map(([, v]) => v));
    const secret = secretKeys([value.name], [value.id], [value.type]);
    const out = {}, keyFor = cutKeys(value, out);
    for (const [key, item] of Object.entries(value)) {
      if (inPart && PART_IDS.has(key)) continue;
      const name = keyFor(key);
      if (SECRET_KEY.test(key)) out[name] = maskSecret(item);
      else if (EXP_KEY.test(key) && typeof item === "string" && EXP_VALUE.test(item)) out[name] = "[redacted]";
      else if (sensitive && key === "value") out[name] = maskSecret(item);
      else if (holdsFieldSecret(secret, key, item) || (inPart && (key === "nodeValue" || key === "value"))) out[name] = maskFilled(item);
      else if (inPart && key === "attributes" && Array.isArray(item)) out[name] = redactArray(item, inPart, i => i % 2 === 1 && !PART_NAMES.has(item[i - 1]));
      else out[name] = redactIn(item, inPart);
    }
    return out;
  }
  return value;
}

export function redactValue(value) {
  return redactIn(value, false);
}

export function safeErrorMessage(error) {
  return redactText(error?.message || String(error));
}
