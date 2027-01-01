import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { heldMask, historyEnvelope, redactNavigationHistory, redactStart, redactText, redactUrlSecrets, redactValue, safeErrorMessage } from "../src/redact.js";

function oldRedactCards(text) {
  return text.replace(/(?<!\d)\d(?:[ -]*\d){12,18}(?!\d)/g, (match) => {
    const digits = match.replace(/[ -]/g, "");
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48;
      if (double) { n *= 2; if (n > 9) n -= 9; }
      sum += n;
      double = !double;
    }
    return sum % 10 === 0 ? `•••• ${digits.slice(-4)}` : match;
  });
}

test("screenshot UUID regression was masked by the old card matcher", () => {
  const path = "/tmp/dia-abcdefa" + "3" + "-1111-4111-8218-cac40cc1c8bf.png";
  assert.equal(oldRedactCards(path), "/tmp/dia-abcdefa•••• 8218-cac40cc1c8bf.png");
  assert.equal(redactText(path), path);
});

test("screenshot UUIDs preserve every digit after the hex prefix", () => {
  for (let digit = 0; digit <= 9; digit++) {
    const path = `/tmp/dia-abcdefa${digit}-1111-4111-8218-cac40cc1c8bf.png`;
    assert.equal(redactText(path), path);
  }
});

test("UUIDs with Luhn-valid all-digit final segments remain unchanged", () => {
  const uuid = "abcdefab-cdef-4abc-" + ["4111", "1".repeat(12)].join("-");
  for (const value of [uuid, uuid.toUpperCase()]) {
    const path = `/tmp/dia-${value}.png`;
    assert.equal(oldRedactCards(path), `/tmp/dia-${value.slice(0, 19)}•••• 1111.png`);
    assert.equal(redactText(path), path);
  }
});

test("five thousand random screenshot UUID paths remain unchanged", () => {
  for (let i = 0; i < 5000; i++) {
    const path = `/tmp/dia-${randomUUID()}.png`;
    assert.equal(redactText(path), path);
  }
});

test("card-like digit runs attached to word characters remain unchanged", () => {
  const visa = "4111" + "1".repeat(12);
  for (const edge of ["a", "Z", "_"]) {
    for (const value of [edge + visa, visa + edge, edge + visa + edge]) {
      assert.equal(redactText(value), value);
    }
  }
});

test("standalone card formats and punctuation still mask card numbers", () => {
  const visa = "4111" + "1".repeat(12);
  const amex = ["3782", "822463", "10005"].join(" ");
  for (const value of [visa, visa.match(/.{4}/g).join(" "), visa.match(/.{4}/g).join("-")]) {
    assert.equal(redactText(value), "•••• 1111");
  }
  assert.equal(redactText(amex), "•••• 0005");
  assert.equal(redactText(JSON.stringify({ n: visa })), '{"n":"•••• 1111"}');
  assert.equal(redactText(`card: ${visa}`), "card: •••• 1111");
});

test("UUID exclusion does not hide nearby cards or labeled secrets", () => {
  const path = "/tmp/dia-abcdefa" + "3" + "-1111-4111-8218-cac40cc1c8bf.png";
  const visa = "4111" + "1".repeat(12);
  assert.equal(
    redactText(`${visa}; ${path}; card: ${visa}; CVC: 123; Expiry: 12/29`),
    `•••• 1111; ${path}; card: •••• 1111; CVC: •••; Expiry: ••/••`,
  );
  assert.deepEqual(redactValue({ path }), { path });
  assert.equal(safeErrorMessage(new Error(path)), path);
});

test("Luhn-valid card number is masked to its last four digits", () => {
  assert.equal(redactText("card 4111 1111 1111 1111 saved"), "card •••• 1111 saved");
  assert.equal(redactText("4111-1111-1111-1111"), "•••• 1111");
  assert.equal(redactText("4111111111111111"), "•••• 1111");
});

test("16-digit non-Luhn order id is left untouched", () => {
  assert.equal(redactText("Order 1234 5678 9012 3456 placed"), "Order 1234 5678 9012 3456 placed");
});

test("CVC/CVV labels keep the label and mask the digits", () => {
  assert.equal(redactText("cvc=123"), "cvc=•••");
  assert.equal(redactText("CVV: 1234"), "CVV: •••");
});

test("object keys with card fields are redacted", () => {
  assert.deepEqual(
    redactValue({ cardNumber: "4111111111111111", cvc: "123", name: "Sam" }),
    { cardNumber: "[redacted]", cvc: "[redacted]", name: "Sam" },
  );
});

test("page text with security code and expiry is masked", () => {
  assert.equal(redactText("Security code 123 Expires 12/29"), "Security code ••• Expires ••/••");
});

test("nested arrays and objects are walked", () => {
  const value = { items: [{ text: "cvv: 987" }, { inner: [{ cardNumber: "4111111111111111" }] }] };
  assert.deepEqual(redactValue(value), {
    items: [{ text: "cvv: •••" }, { inner: [{ cardNumber: "[redacted]" }] }],
  });
});

test("repeated spaces or dashes still form a card number", () => {
  assert.equal(redactText("4111  1111  1111  1111"), "•••• 1111");
  assert.equal(redactText("4111--1111 1111-1111"), "•••• 1111");
});

test("cards grouped by Unicode spaces or tabs are masked, and line breaks still end a run", () => {
  for (const sep of ["\u00a0", "\u2009", "\u202f", "\u2007", "\u3000", "\t", "\u00a0-\u00a0", " \u2002"]) {
    const card = ["4111", "1111", "1111", "1111"].join(sep);
    assert.equal(redactText(card), "•••• 1111", JSON.stringify(sep));
    assert.equal(redactText(`Pay with ${card} exp 12/29`), "Pay with •••• 1111 exp ••/••", JSON.stringify(sep));
    assert.deepEqual(redactValue({ label: `Visa ${card}` }), { label: "Visa •••• 1111" }, JSON.stringify(sep));
  }
  assert.equal(redactText("4111\u00a01111 1111\u20091111"), "•••• 1111", "mixed separators");
  assert.equal(redactText("Order\u00a01234\u00a05678\u00a09012\u00a03456 placed"), "Order\u00a01234\u00a05678\u00a09012\u00a03456 placed", "non-Luhn stays");
  assert.equal(redactText("4111\n1111\n1111\n1111"), "4111\n1111\n1111\n1111", "rows of numbers on separate lines are not one card");
  const uuid = randomUUID();
  assert.equal(redactText(`${uuid}\u00a04111\u00a01111\u00a01111\u00a01111`), `${uuid}\u00a0•••• 1111`);
});

test("labels split from their value by a newline are masked", () => {
  assert.equal(redactText("Security code\n123"), "Security code\n•••");
  assert.equal(redactText("Expiry\n12/29"), "Expiry\n••/••");
});

test("CDP attribute pairs for a sensitive field redact its value", () => {
  assert.deepEqual(redactValue({ attributes: ["name", "cvc", "value", "123"] }).attributes, ["name", "cvc", "value", "[redacted]"]);
  assert.deepEqual(redactValue(["autocomplete", "cc-exp", "value", "12/29"]), ["autocomplete", "cc-exp", "value", "[redacted]"]);
  assert.deepEqual(redactValue(["name", "email", "value", "a@b.co"]), ["name", "email", "value", "a@b.co"]);
});

test("field descriptor objects with a sensitive name redact their value", () => {
  assert.deepEqual(redactValue({ name: "cvc", value: "123" }), { name: "cvc", value: "[redacted]" });
});

test("error text from a failed tool call is redacted", () => {
  assert.equal(
    safeErrorMessage(new Error("Security code 123 Expires 12/29; card 4111 1111 1111 1111")),
    "Security code ••• Expires ••/••; card •••• 1111",
  );
});

test("CDP RemoteObject descriptors redact nested values for cvc and expiry", () => {
  assert.deepEqual(
    redactValue({ name: "cvc", value: { type: "string", value: "123" } }),
    { name: "cvc", value: { type: "string", value: "[redacted]" } },
  );
  assert.deepEqual(
    redactValue({ name: "expiry", value: { type: "string", value: "12/29" } }),
    { name: "expiry", value: { type: "string", value: "[redacted]" } },
  );
  assert.deepEqual(
    redactValue([{ name: "cvc", value: { type: "string", value: "123" } }, { name: "email", value: { type: "string", value: "a@b.co" } }]),
    [{ name: "cvc", value: { type: "string", value: "[redacted]" } }, { name: "email", value: { type: "string", value: "a@b.co" } }],
  );
});

test("MM/YY and MM/YYYY format labels mark an expiry value", () => {
  assert.deepEqual(redactValue({ placeholder: "MM/YY", value: "12/29" }), { placeholder: "MM/YY", value: "[redacted]" });
  assert.deepEqual(
    redactValue(["placeholder", "MM/YYYY", "value", "12/2029"]),
    ["placeholder", "MM/YYYY", "value", "[redacted]"],
  );
});

test("nested CDP preview values under a sensitive wrapper are fully masked", () => {
  const value = {
    name: "cvc",
    value: { type: "object", subtype: "node", preview: { type: "object", properties: [{ name: "cardNumber", type: "string", value: "4111111111111111" }, { name: "cvc", type: "string", value: "123" }] } },
  };
  const out = JSON.stringify(redactValue(value));
  assert.ok(!out.includes("4111111111111111"));
  assert.ok(!out.includes('"123"'));
  assert.ok(out.includes('"type":"object"'));
});

test("CVC label up to three words before the value is masked", () => {
  assert.equal(redactText("CVC for card is 123"), "CVC for card is •••");
  assert.equal(redactText("CVC for card is one two three 123"), "CVC for card is one two three 123");
});

test("JSON-stringified CVC and expiry fields are masked", () => {
  assert.equal(
    redactText(JSON.stringify({ cvc: "123", expiry: "12/29" })),
    '{"cvc":"•••","expiry":"••/••"}',
  );
});

test("parenthesised CVC and expiry values are masked", () => {
  assert.equal(redactText("CVV (123)"), "CVV (•••)");
  assert.equal(redactText("Expiry (12/29)"), "Expiry (••/••)");
});

test("underscore and synonym card keys are redacted", () => {
  assert.deepEqual(
    redactValue({ cc_exp: "12/29", exp_date: "12/29", exp_month: "12", exp_year: "2029", ccv: "123", cvn: "123", security_code: "123", card_number: "4111111111111111" }),
    { cc_exp: "[redacted]", exp_date: "[redacted]", exp_month: "[redacted]", exp_year: "[redacted]", ccv: "[redacted]", cvn: "[redacted]", security_code: "[redacted]", card_number: "[redacted]" },
  );
});

test("exp and expires keys are masked only when the value looks like a card expiry", () => {
  assert.deepEqual(redactValue({ expires: "12/29", exp: "12 / 2029" }), { expires: "[redacted]", exp: "[redacted]" });
  const cookie = { name: "sid", expires: 1793404800.5, session: false };
  assert.deepEqual(redactValue(cookie), cookie);
  assert.deepEqual(redactValue({ expiresAt: "2026-11-01T00:00:00Z", exp: 1793404800 }), { expiresAt: "2026-11-01T00:00:00Z", exp: 1793404800 });
});

test("closing brackets in the label gap are accepted", () => {
  assert.equal(redactText("Security code (CVV): 123"), "Security code (CVV): •••");
  assert.equal(redactText("(CVC) 123"), "(CVC) •••");
  assert.equal(redactText("Expiry (MM/YY): 12/29"), "Expiry (MM/YY): ••/••");
  assert.equal(redactText("Total (AED): 245.00"), "Total (AED): 245.00");
});

// Card numbers next to more digits (#85). Every card value is built from short pieces.
const visa = "4111" + "1".repeat(12);
const visaSpaced = visa.match(/.{4}/g).join(" ");
const visaDashed = visa.match(/.{4}/g).join("-");
const amexParts = ["3782", "822463", "10005"];
const amex = amexParts.join("");
const amexSpaced = amexParts.join(" ");
const expiry = "12/" + "29";
const digitUuid = ["12345674", "1234", "4123", "8123", "abcdefabcdef"].join("-");

function passesLuhn(digits) {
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

test("a card followed by expiry or CVC digits is still masked", () => {
  const cases = [
    [`card ${visaSpaced} ${expiry}`, `card •••• 1111 ${expiry}`],
    [`card ${visa} 123`, "card •••• 1111 123"],
    [`${visaDashed} ${expiry}`, `•••• 1111 ${expiry}`],
    [`${visaDashed}-${expiry}`, `•••• 1111-${expiry}`],
    [`${amexSpaced} ${expiry}`, `•••• 0005 ${expiry}`],
    [`${amex} 1234`, "•••• 0005 1234"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactText(input), expected);
    assert.deepEqual(redactValue({ text: input }), { text: expected });
    assert.equal(safeErrorMessage(new Error(input)), expected);
  }
});

test("a card preceded by other digits is still masked", () => {
  for (const prefix of ["01", "999"]) {
    assert.ok(!passesLuhn(prefix + visa));
    assert.equal(redactText(`${prefix} ${visaSpaced}`), `${prefix} •••• 1111`);
  }
  assert.equal(redactText(`order 12345 ${visaSpaced} ${expiry}`), `order 12345 •••• 1111 ${expiry}`);
});

test("a chance Luhn match on a prefix does not uncover the card it overlaps", () => {
  let prefix;
  for (let n = 1000000; n < 1000100 && !prefix; n++) {
    if (passesLuhn(String(n) + visa.slice(0, 8))) prefix = String(n);
  }
  assert.ok(prefix);
  assert.equal(redactText(`${prefix} ${visaSpaced}`), "•••• 1111");
});

test("adjacent cards are both masked in one pass", () => {
  assert.equal(redactText(`${visa}-${amex}`), "•••• 1111-•••• 0005");
  // A candidate spanning the Visa's tail and the Amex's head passes Luhn, so the overlap masks as one span.
  const out = redactText(`${visaSpaced} ${amexSpaced}`);
  assert.equal(out, "•••• 0005");
  assert.ok(!/\d{5}/.test(out.replace(/ /g, "")));
});

test("one unbroken digit group longer than a card is never split", () => {
  assert.ok(!passesLuhn(visa + "123"));
  assert.equal(redactText(visa + "123"), visa + "123");
  assert.equal(redactText(visa + "1234"), visa + "1234");
});

test("digit groups glued to word characters are not card groups", () => {
  assert.equal(redactText(`card ${visaSpaced} 12x`), "card •••• 1111 12x");
  const glued = `pan${visaSpaced} ${expiry}`;
  assert.ok(!passesLuhn(visa.slice(4) + "12"));
  assert.equal(redactText(glued), glued);
});

test("digit-led UUIDs next to a card stay whole and the card is masked", () => {
  assert.equal(redactText(`card ${visaSpaced} ${digitUuid}`), `card •••• 1111 ${digitUuid}`);
  assert.equal(redactText(`card ${visaSpaced}-${digitUuid}`), `card •••• 1111-${digitUuid}`);
  assert.equal(redactText(`${digitUuid} ${visaSpaced} ${expiry}`), `${digitUuid} •••• 1111 ${expiry}`);
  assert.equal(redactText(`card ${visaSpaced} ${digitUuid.toUpperCase()}`), `card •••• 1111 ${digitUuid.toUpperCase()}`);
  for (const glued of [digitUuid + visa, visa + digitUuid]) assert.equal(redactText(glued), glued);
});

test("rows of small numbers are not read as cards", () => {
  const calendar = Array.from({ length: 31 }, (_, i) => String(i + 1)).join(" ");
  assert.equal(redactText(calendar), calendar);
  assert.equal(redactText("Order 1234 5678 9012 3456 placed"), "Order 1234 5678 9012 3456 placed");
});

test("long runs of separated numbers redact in linear time", () => {
  const row = Array.from({ length: 2000 }, (_, i) => String((i * 7919) % 100000)).join(" ");
  const glued = "1 ".repeat(20000) + "x";
  const started = performance.now();
  redactText(row);
  redactText(glued);
  redactText(`${row} ${visaSpaced} ${row}`);
  assert.ok(performance.now() - started < 250);
  assert.match(redactText(`${row} ${visaSpaced} ${expiry}`), /•••• 1111 12\/29$/);
});

function withCheckDigit(body) {
  for (let d = 0; d <= 9; d++) if (passesLuhn(body + d)) return body + d;
  throw new Error("no check digit");
}

test("cards split into more than six groups are still masked", () => {
  const card19 = withCheckDigit("4111" + "1".repeat(14));
  assert.equal(card19.length, 19);
  const cases = [
    [[...visa].join(" "), "•••• 1111"],
    [[...visa].join("-"), "•••• 1111"],
    [`Card number ${[...visa].join(" ")} ${expiry}`, `Card number •••• 1111 ${expiry}`],
    [visa.match(/.{2}/g).join(" "), "•••• 1111"],
    [visa.match(/.{2}/g).join("-"), "•••• 1111"],
    [card19.match(/.{1,3}/g).join(" "), `•••• ${card19.slice(-4)}`],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactText(input), expected);
    assert.deepEqual(redactValue({ label: input }), { label: expected });
    assert.equal(safeErrorMessage(new Error(input)), expected);
  }
});

test("rows of single digits shorter than a card stay unmasked", () => {
  const nine = Array.from({ length: 9 }, (_, i) => String(i + 1)).join(" ");
  assert.equal(redactText(`${nine} 10 11 12`), `${nine} 10 11 12`);
});

// Secrets in URLs. The preview and download cases follow the corpus of pill's link_tokens.rs.
const hub = "abcdefghijklmnopqrstuvwxyz234567";
const linkToken = "Q2FyZHNBcmVQdWJsaWNMaW5rAAAA-_BBBBCCCCDDDDEE";

function assertCut(cases) {
  for (const [input, expected] of cases) {
    assert.equal(redactText(input), expected, input);
    assert.equal(redactText(expected), expected, `cut again: ${input}`);
    assert.deepEqual(redactValue({ url: input, list: [input] }), { url: expected, list: [expected] });
    assert.equal(safeErrorMessage(new Error(input)), expected);
  }
}
const assertKept = texts => assertCut(texts.map(text => [text, text]));

test("a preview's _token is cut wherever it is written out", () => {
  assertCut([
    ["https://host.example/?_token=abc123", "https://host.example/?_token=[redacted]"],
    ["curl https://host:7443/f?_token=abc123&x=1", "curl https://host:7443/f?_token=[redacted]&x=1"],
    ["curl https://h/?a=1&_TOKEN=Abc#top", "curl https://h/?a=1&_TOKEN=[redacted]#top"],
    ["next=https%3A%2F%2Fa%3F_token%3Ds3cr3t%26x%3D1", "next=https%3A%2F%2Fa%3F_token%3D[redacted]%26x%3D1"],
    ["u=%5Ftoken%3Dabc%23top and %5ftoken=def", "u=%5Ftoken%3D[redacted]%23top and %5ftoken=[redacted]"],
    ["x=https://h?_token=a.b-c_d;echo", "x=https://h?_token=[redacted];echo"],
    ["$(curl https://h?_token=abc)", "$(curl https://h?_token=[redacted])"],
    ["[it](https://h?_token=abc) now", "[it](https://h?_token=[redacted]) now"],
    ["curl h?_token=abc|jq .", "curl h?_token=[redacted]|jq ."],
    ["a?_token=one\nb?_token=two\tc", "a?_token=[redacted]\nb?_token=[redacted]\tc"],
    ["a?_token=%2Babc&b", "a?_token=[redacted]&b"],
    ['{"url":"https://h?_token=abc\\u0026x=1"}', '{"url":"https://h?_token=[redacted]\\u0026x=1"}'],
    ['{"u":"https://h?x=1\\u0026_token=abc"}', '{"u":"https://h?x=1\\u0026_token=[redacted]"}'],
    ['_token="abc12345" run', '_token="[redacted]" run'],
    ["_token='abc12345' run", "_token='[redacted]' run"],
    ['bash -c "_token=\\"abc12345\\" run"', 'bash -c "_token=\\"[redacted]\\" run"'],
    ["_token=$'abc12345' run", "_token=$'[redacted]' run"],
    ["_token=abc", "_token=[redacted]"],
    ["%22_token%3Dabc %27_token=abc %20_token=abc %3b_token=abc", "%22_token%3D[redacted] %27_token=[redacted] %20_token=[redacted] %3b_token=[redacted]"],
    ["'x=1\\x26_token=abc' 'a\\n_token=abc'", "'x=1\\x26_token=[redacted]' 'a\\n_token=[redacted]'"],
    ["é_token=abc -_token=abc", "é_token=[redacted] -_token=[redacted]"],
    ["http https://h _token==abcdef0123456789 x==1", "http https://h _token==[redacted] x==1"],
    ["https://h/?_token=[redacted]tail", "https://h/?_token=[redacted]"],
  ]);
});

test("names that only end like _token, and what stands for a key, are left alone", () => {
  assertKept([
    "MAX_TOKEN=4096 make", "NEXT_TOKEN=1 MY_TOKEN=abc12345 ./run --csrf_token=off", "MAX%5ftoken=4096 x%41_token=4096",
    "'\\u0041_token=4096'", "no token here, _token= alone", 'Q="_token=" && echo "$Q"', "https://h/?_token=&x=1",
    'curl "https://h/?_token=$TOKEN&x=1" "https://h/?_token=${T}"', "https://h/?_token={token}", "https://h/?_token=***",
    "sed -E 's/_token=[^&]*/X/' log.txt", "printf '_token=%s' \"$T\"", "print(_token==other)", "https://h/?_token=[redacted]&x=1",
  ]);
});

test("sensitive query and fragment parameters are cut, by name", () => {
  const names = ["token", "_token", "access_token", "id_token", "refresh_token", "session-token", "x-amz-security-token", "one_time_token",
    "api_key", "apikey", "API-Key", "x-api-key", "private_key", "access_key", "secret_key", "client_secret", "api_secret", "oauth_token_secret",
    "secret", "password", "passwd", "pwd", "auth", "authorization", "sig", "signature", "X-Amz-Signature", "X-Amz-Credential", "x-goog-signature", "X-Goog-Credential"];
  for (const name of names) for (const mark of ["?", "?a=1&", "#", "#a=1&", "?a=1&amp;", "?a=1\\u0026", "?a=1\\\\u0026", "?a=1\\x26"]) {
    assertCut([[`https://h.example/p${mark}${name}=s3cr3t&z=2`, `https://h.example/p${mark}${name}=[redacted]&z=2`]]);
  }
  assertCut([
    ["https://h/?%74oken=abc&access%5ftoken=def", "https://h/?%74oken=[redacted]&access%5ftoken=[redacted]"],
    ["https://h/cb#access_token=abc&token_type=bearer", "https://h/cb#access_token=[redacted]&token_type=bearer"],
    ["https://h/in?next=https%3A%2F%2Fa.b%2F%3Fapi_key%3Dabc%26x%3D1&s=2", "https://h/in?next=https%3A%2F%2Fa.b%2F%3Fapi_key%3D[redacted]%26x%3D1&s=2"],
    ["https://h/in?next=a%253Ftoken%253Dabc%2526x%253D1%26y", "https://h/in?next=a%253Ftoken%253D[redacted]%2526x%253D1%26y"],
    ["(https://h/?sig=abc), then", "(https://h/?sig=[redacted]), then"],
  ]);
  assertKept(["https://h/?password=&sig=", "https://h/?token=[redacted]&x=1", "token=abc", "--password=abc"]);
});

test("a value is cut whole when it holds escapes or punctuation", () => {
  assertCut([
    ["https://h/?password=a%26b%23c%20d&x=1", "https://h/?password=[redacted]&x=1"],
    ["https://h/?password=a,b;c)d&x=1", "https://h/?password=[redacted]&x=1"],
    ["https://h/?token=$'abc12345'", "https://h/?token=$'[redacted]'"],
    ["https://h/?token==abc", "https://h/?token==[redacted]"],
    ['{"u":"https:\\/\\/h\\/?sig=ab\\/cd\\u002Bef"}', '{"u":"https:\\/\\/h\\/?sig=[redacted]"}'],
    [`https://h/?token=${visa}`, "https://h/?token=[redacted]"],
  ]);
});

test("a pairing key in t= is cut and a timestamp is not", () => {
  assertCut([
    ["https://h/?_token=abc#k=hpk_pub&t=pd_secret", "https://h/?_token=[redacted]#k=hpk_pub&t=[redacted]"],
    ["https://h/#t=PD%5fsecret", "https://h/#t=[redacted]"],
    ["https://h/#%74=pd_secret", "https://h/#%74=[redacted]"],
    ["u=https%3A%2F%2Fh%2F%23t%3Dpd_secret%26x", "u=https%3A%2F%2Fh%2F%23t%3D[redacted]%26x"],
  ]);
  assertKept(["https://youtube.com/watch?v=abc#t=120", "https://youtube.com/watch?v=abc&t=1m30s", "https://h/#t=pdf"]);
});

test("a download link's token is cut and the rest of the link kept", () => {
  assertCut([
    [`https://relay.example/d/${hub}/${linkToken}/App%20One.ipa`, `https://relay.example/d/${hub}/[redacted]/App%20One.ipa`],
    [`u=https%3A%2F%2Fr%2Fd%2F${hub}%2f${linkToken}%2Fa.zip`, `u=https%3A%2F%2Fr%2Fd%2F${hub}%2f[redacted]%2Fa.zip`],
    [`{"u":"https:\\/\\/r\\/d\\/${hub}\\/${linkToken}\\/a.zip"}`, `{"u":"https:\\/\\/r\\/d\\/${hub}\\/[redacted]\\/a.zip"}`],
    [`/d/${hub}/${"a".repeat(16)} /d/${hub}/${"b".repeat(128)}`, `/d/${hub}/[redacted] /d/${hub}/[redacted]`],
    [`/d/${hub}/${"a".repeat(16)}%5ftoken=abc`, `/d/${hub}/[redacted]%5ftoken=[redacted]`],
  ]);
  assertKept([`https://docs.example/document/d/${"x".repeat(44)}/edit`, `/d/${"a".repeat(31)}/${linkToken}`, `/d/${"a".repeat(33)}/${linkToken}`,
    `/d/${hub.toUpperCase()}/${linkToken}`, `/d/${hub}/readme.md /d/${hub}/ /d/${hub}`]);
});

test("userinfo in an address is cut and email addresses are not", () => {
  assertCut([
    ["https://user:pass@example.com/p", "https://[redacted]@example.com/p"],
    ["wss://key@h.example and FTP://u:p@h", "wss://[redacted]@h.example and FTP://[redacted]@h"],
    ["https://u:p@ss@h.example/", "https://[redacted]@h.example/"],
    ["https://bot:p-_token=abc@host/r", "https://[redacted]@host/r"],
    ["u=https%3A%2F%2Fuser%3Apass%40h.example%2Fp", "u=https%3A%2F%2F[redacted]%40h.example%2Fp"],
    ['"https:\\/\\/u:p@h\\/x"', '"https:\\/\\/[redacted]@h\\/x"'],
  ]);
  assertKept(["mailto:a@b.co", "https://example.com/u/a@b.co", "https://example.com?email=a@b.co", "https://example.com/#a@b.co", "user@example.com",
    "https://example.com a@b.co", "next=https%3A%2F%2Fexample.com&email=a@b.co", "https://[redacted]@example.com/p"]);
});

test("ordinary addresses keep every parameter", () => {
  assertKept(["http://127.0.0.1:51180/callback?code=from-history", "https://example.com/2?private=secret", "https://jira.example.com/browse?key=PROJ-1",
    "https://example.com/?q=token&author=me&design=1&tokens=5&passwords=no", "a && b == c; x = y & z"]);
  assert.equal(redactText(`https://pay.example.com/confirm?cardnumber=${visa}&cvc=123&token=abc`), "https://pay.example.com/confirm?cardnumber=•••• 1111&cvc=•••&token=[redacted]");
});

test("object keys that are addresses are cut, and none is lost", () => {
  assert.deepEqual(redactValue({ "https://h/?_token=a": 1, "https://h/?_token=b": 2, "https://h/": 3 }),
    { "https://h/?_token=[redacted]": 1, "https://h/?_token=[redacted] (2)": 2, "https://h/": 3 });
  const cut = "https://h/?_token=[redacted]", a = "https://h/?_token=a", b = "https://h/?_token=b";
  assert.deepEqual(redactValue({ [cut]: 1, [a]: 2, [b]: 3 }), { [cut]: 1, [`${cut} (2)`]: 2, [`${cut} (3)`]: 3 });
  assert.deepEqual(redactValue({ [a]: 1, [b]: 2, [cut]: 3 }), { [`${cut} (2)`]: 1, [`${cut} (3)`]: 2, [cut]: 3 });
  assert.deepEqual(redactValue({ [a]: 1, [b]: 2, [`${cut} (2)`]: 3 }), { [cut]: 1, [`${cut} (3)`]: 2, [`${cut} (2)`]: 3 });
  assert.deepEqual(redactValue({ [`${cut} (2)`]: 3, [a]: 1, [b]: 2 }), { [`${cut} (2)`]: 3, [cut]: 1, [`${cut} (3)`]: 2 });
  assert.equal(Object.keys(redactValue({ cvc: { [cut]: 1, [a]: 2, [b]: 3 } }).cvc).length, 3);
});

test("a hash router's fragment is read like any other", () => {
  assertCut([
    ["https://app.test/#/access_token=S3CR3T&token_type=bearer", "https://app.test/#/access_token=[redacted]&token_type=bearer"],
    ["https://app.test/#!access_token=S3CR3T&x=1", "https://app.test/#!access_token=[redacted]&x=1"],
    ["https://app.test/#!/id_token=S3CR3T", "https://app.test/#!/id_token=[redacted]"],
    ["u=https%3A%2F%2Fapp.test%2F%23%2Faccess_token%3DS3CR3T%26x", "u=https%3A%2F%2Fapp.test%2F%23%2Faccess_token%3D[redacted]%26x"],
    ["https://app.test/#/t=pd_S3CR3T", "https://app.test/#/t=[redacted]"],
  ]);
  assertKept(["https://app.test/a/token=abc", "https://app.test/#/route/token=abc", "https://app.test/#/t=120"]);
});

test("a cut value never takes the text joined to it", () => {
  for (const separator of [",", ";", "|", ")", "]", "}"]) {
    const links = Array.from({ length: 43 }, (_, i) => `https://h${i}.test/dl?sig=s3cr3t${i}`);
    assertCut([[links.join(separator), links.map(link => link.replace(/s3cr3t\d+/, "[redacted]")).join(separator)]]);
  }
  assertCut([
    ["https://a.test/dl?sig=abc,https://b.test/page,https://c.test/other,Total 42", "https://a.test/dl?sig=[redacted],https://b.test/page,https://c.test/other,Total 42"],
    ["https://a.test/?password=a,b;c)d,https://b.test/page,Total 42", "https://a.test/?password=[redacted],https://b.test/page,Total 42"],
    ["https://a.test/?pwd=a,b),https:\\/\\/b.test\\/", "https://a.test/?pwd=[redacted]),https:\\/\\/b.test\\/"],
  ]);
});

test("an id|secret key is cut whole", () => {
  assertCut([
    ["https://app.test/api/user?token=12|KEY", "https://app.test/api/user?token=[redacted]"],
    ["https://app.test/?access_token=123|KEY&x=1", "https://app.test/?access_token=[redacted]&x=1"],
    ["https://app.test/#api_token=1|a|b (now)", "https://app.test/#api_token=[redacted] (now)"],
    ["[https://app.test/?token=12|KEY,next]", "[https://app.test/?token=[redacted],next]"],
    ["https://app.test/?token=12| next", "https://app.test/?token=[redacted]| next"],
    ["https://app.test/?token=12|,next", "https://app.test/?token=[redacted]|,next"],
    ["https://app.test/?_token=abc|jq .", "https://app.test/?_token=[redacted]|jq ."],
  ]);
});

test("an & written as an HTML entity is one, however it is encoded", () => {
  for (const amp of ["&amp;", "&AMP;", "&#38;", "&#038;", "&#x26;", "&amp;amp;", "%26amp%3B", "%26amp;", "&amp%3B", "%26%2338%3B", "%26%23038%3B"]) {
    assertCut([
      [`https://h.test/?a=1${amp}token=S3CR3T`, `https://h.test/?a=1${amp}token=[redacted]`],
      [`https://h.test/#k=hpk_a${amp}t=pd_S3CR3T`, `https://h.test/#k=hpk_a${amp}t=[redacted]`],
    ]);
  }
  assertCut([["https://h.test/?next=https%3A%2F%2Fa.b%2F%3Fx%3D1%26amp%3Btoken%3DS3CR3T%26amp%3By%3D2", "https://h.test/?next=https%3A%2F%2Fa.b%2F%3Fx%3D1%26amp%3Btoken%3D[redacted]%26amp%3By%3D2"]]);
});

test("a quoted query value is cut whatever it holds, up to its own closing quote", () => {
  for (const name of ["password", "api_key", "token", "_token"]) for (const value of ["p@ssword!", "key:12345678", "abc1234", "x", "two words", "it's", "a,b;c", "$ecret!"]) {
    assertCut([[`https://h.test/?${name}="${value}" next`, `https://h.test/?${name}="[redacted]" next`]]);
  }
  assertCut([
    ["https://h.test/#k=hpk_a&t=\"pd_S3CR3T\"", "https://h.test/#k=hpk_a&t=\"[redacted]\""],
    ["https://h.test/#t='pd_S3CR3T'", "https://h.test/#t='[redacted]'"],
    ["https://h.test/#t=%22pd_S3CR3T%22&x=1", "https://h.test/#t=[redacted]&x=1"],
    ["https://h.test/#t==pd_S3CR3T", "https://h.test/#t==[redacted]"],
    ["https://h.test/?token='ab c'", "https://h.test/?token='[redacted]'"],
    ["https://h.test/?token=\"'abc'\"", "https://h.test/?token=\"[redacted]\""],
    ["https://h.test/?token=$'ab:c'", "https://h.test/?token=$'[redacted]'"],
    ['{"u":"https://h.test/?token=\\"a b\\"","v":"w"}', '{"u":"https://h.test/?token=\\"[redacted]\\"","v":"w"}'],
    ["n=%3Ftoken%3D%22a:b%22%26x", "n=%3Ftoken%3D%22[redacted]%22%26x"],
  ]);
});

test("placeholders, code and markup next to an empty value are left alone", () => {
  assertKept([
    ...["$VAR", "${VAR}", "{token}", "***", "%s", "[redacted]"].map(value => `https://h.test/?token="${value}"`),
    '"/a?token="+user.token+"&x=1"', "'/a?token='+t+'&x=1'", 'f("/a?token=" + t + "&x=1")', '"/a?token=".concat(t,"&x=1")', 'x?"?token=":"none"',
    'x?"/a?token="+t:"none"', '"/a?token="+t||"x"', '`${"/a?token="+t}`+"x"', `{"u":"https://h.test/?token='","v":"it's"}`,
    '["https://h.test/?token=","b"]', '{"u":"https://h.test/?token=","v":"w"}', '<a href="/x?token=" class="b">text "q"</a>', '<img src="/x?token="/> "q"',
    '"https://h.test/?token=\nabc"', "https://h.test/#t=\"120\"", "https://h.test/#t==120",
    "https://h.test/?token=${t}&x=1", "`/a?token=${encodeURIComponent(t)}`", "rg '_token=(\\w+)' src", "https://h.test/?_token=(\\w+)",
  ]);
  assertCut([["https://h.test/?token=${t}tail&x=1", "https://h.test/?token=[redacted]&x=1"]]);
});

test("a _token after a terminal colour code is cut", () => {
  assertCut([
    ["\u001b[1m_token=abc", "\u001b[1m_token=[redacted]"],
    ["\u001b[m_token=abc \u001b[1;38:5:9m_token=abc", "\u001b[m_token=[redacted] \u001b[1;38:5:9m_token=[redacted]"],
    ["\\u001b[1m_token=abc", "\\u001b[1m_token=[redacted]"],
  ]);
  assertKept(["[1m_token=4096 \u001b[1;xm_token=4096 \u001b[1mMAX_token=4096"]);
});

test("camelCase token names with a known prefix are cut, and paging tokens are not", () => {
  for (const name of ["accessToken", "authToken", "idToken", "refreshToken", "sessionToken", "csrfToken", "apiToken", "bearerToken", "previewToken", "downloadToken",
    "inviteToken", "resetToken", "verifyToken", "pairToken", "pairingToken", "oauthToken", "apiKey", "clientSecret"]) {
    assertCut([[`https://h.test/#${name}=S3CR3T&x=1`, `https://h.test/#${name}=[redacted]&x=1`]]);
  }
  assertKept(["https://h.test/?pageToken=abc&nextToken=def", "https://h.test/?tokenType=bearer"]);
});

test("a form's bracketed name is read by its last part", () => {
  assertCut([
    ["https://h.test/?user[password]=S3CR3T&x=1", "https://h.test/?user[password]=[redacted]&x=1"],
    // A browser encodes the brackets alone: the %26 is still part of the password.
    ["https://h.test/?user%5Bpassword%5D=S3CR3T%26S3CR3T&x=1", "https://h.test/?user%5Bpassword%5D=[redacted]&x=1"],
    ["https://h.test/?a=1&u[0][_token]=S3CR3T#user[api_key]=S3CR3T", "https://h.test/?a=1&u[0][_token]=[redacted]#user[api_key]=[redacted]"],
    ["https://h.test/?token[]=S3CR3T&token[0]=S3CR3T&token[1][]=S3CR3T", "https://h.test/?token[]=[redacted]&token[0]=[redacted]&token[1][]=[redacted]"],
    ["https://h.test/?next=https%3A%2F%2Fi.test%2F%3Fu%255Bpassword%255D%3DS3CR3T%26x%3D1", "https://h.test/?next=https%3A%2F%2Fi.test%2F%3Fu%255Bpassword%255D%3D[redacted]%26x%3D1"],
    ['<a href="/?a=1&amp;user[password]=S3CR3T&amp;b=2">', '<a href="/?a=1&amp;user[password]=[redacted]&amp;b=2">']
  ]);
  assertKept(["https://h.test/?auth[user]=bob&token[type]=bearer&filter[name]=x", "https://h.test/?user[password=x", "https://h.test/?user]password=x",
    "https://h.test/?user[password]", "https://h.test/?user[password]=", "https://h.test/?user[password]=[redacted]&x=1", "ok ? user[password] = 5 : 1", "user[password]=5"]);
  // Everyday names in brackets do not make a history address a sign-in's.
  const filtered = { id: 1, url: "https://h.test/issues?filter[state]=open&filter[code]=x", title: "Issues" };
  assert.deepEqual(redactNavigationHistory({ currentIndex: 0, entries: [filtered] }).entries, [filtered]);
});

test("password fields are known by any of their usual names, in an address and in a form", () => {
  for (const name of ["new_password", "user_password", "confirm-password", "newPassword", "confirmPassword", "password_confirmation", "passwordConfirm", "password2", "user_passwd", "j_pwd",
    "accountPassword", "rePassword", "repassword", "plainPassword", "passphrase", "key_passphrase", "sshPassphrase", "pass_phrase",
    "password[new]", "user[password][first]", "user[password_confirmation]", "api[key]",
    "user[password][value]", "password[0][value]", "password[new][value]", "user[api_key][Value]", "_token[value]"]) {
    assertCut([[`https://h.test/?a=1&${name}=S3CR3T&x=1`, `https://h.test/?a=1&${name}=[redacted]&x=1`]]);
    assert.deepEqual(redactValue({ name, value: "S3CR3T" }), { name, value: "[redacted]" });
  }
  // Typed by a person, so it may hold a comma.
  assertCut([["https://h.test/?new_password=a,b;c)d&x=1", "https://h.test/?new_password=[redacted]&x=1"], ["https://h.test/?password%5Bnew%5D=a,b&x=1", "https://h.test/?password%5Bnew%5D=[redacted]&x=1"],
    ["https://h.test/?passphrase=a,b;c)d&x=1", "https://h.test/?passphrase=[redacted]&x=1"], ["https://h.test/?u%5Bpassword%5D%5Bvalue%5D=a,b&x=1", "https://h.test/?u%5Bpassword%5D%5Bvalue%5D=[redacted]&x=1"]]);
  assertKept(["https://h.test/?password_hint=dog&password-reset=1&passwordless=1&passphrases=1", "https://h.test/?password[length]=12&new[user]=bob&key[id]=1",
    "https://h.test/?filter[name][value]=x&value=1&value[]=2&auth[user][value]=bob&password[values]=3"]);
  for (const name of ["password_hint", "password[length]", "new[user]", "value", "user.name.value", "auth.user", "token.type", "Reset: your password"]) assert.deepEqual(redactValue({ name, value: "abc" }), { name, value: "abc" });
});

test("a bare `pass` is an everyday word, so only a password field is masked by it", () => {
  assertKept(["https://h.test/?pass=2&x=1", "https://h.test/?user[pass]=2&pass1=3&pass[pass1]=4", "https://h.test/trip?boarding_pass=12A&pass-type=day"]);
  for (const name of ["pass", "user[pass]", "pass1", "boarding_pass"]) {
    assert.deepEqual(redactValue({ name, value: "2" }), { name, value: "2" });
    assert.deepEqual(redactValue({ name, type: "password", value: "S3CR3T" }), { name, type: "password", value: "[redacted]" });
  }
});

test("a field or cookie name with dots goes by its last part", () => {
  for (const name of ["Input.Password", "user.profile[password]", "form:password", "ctl00$Main$Password", "__Secure-next-auth.session-token", "__Secure-next-auth.session-token.0", "__Host-next-auth.csrf-token", "sb-ref-auth-token.1"]) {
    assert.deepEqual(redactValue({ name, value: "S3CR3T", domain: "h.test" }), { name, value: "[redacted]", domain: "h.test" });
    assert.deepEqual(redactValue(["name", name, "value", "S3CR3T"]), ["name", name, "value", "[redacted]"]);
  }
  // A translation's key reads the same as a form's field, so its text is hidden too.
  assert.deepEqual(redactValue([{ name: "login.password", value: "Passwort" }, { name: "login.title", value: "Anmelden" }]),
    [{ name: "login.password", value: "[redacted]" }, { name: "login.title", value: "Anmelden" }]);
});

test("a password input needs no name", () => {
  for (const type of ["password", "PASSWORD"]) {
    assert.deepEqual(redactValue({ type, value: "S3CR3T" }), { type, value: "[redacted]" });
    assert.deepEqual(redactValue(["type", type, "class", "x", "value", "S3CR3T"]), ["type", type, "class", "x", "value", "[redacted]"]);
    assert.deepEqual(redactValue({ type, value: "" }), { type, value: "" });
  }
  // The word as a value, or as the first of a list, names no field.
  for (const kept of [["type", "text", "value", "abc"], ["password", "x", "value", "abc"], ["class", "password", "value", "abc"], { type: "text", value: "password" }]) assert.deepEqual(redactValue(kept), kept);
});

test("a flat list of several fields is masked when any of them is secret, wherever it stands", () => {
  const bob = ["name", "email", "value", "bob"], hidden = ["name", "email", "value", "[redacted]"];
  for (const field of [["name", "password"], ["id", "password"], ["type", "password"], ["name", "_token"]]) {
    const own = [...field, "value", "S3CR3T"], cut = [...field, "value", "[redacted]"];
    assert.deepEqual(redactValue([...own, ...bob]), [...cut, ...hidden]);
    assert.deepEqual(redactValue([...bob, ...own]), [...hidden, ...cut]);
    // A later field of the same kind does not take its place.
    assert.deepEqual(redactValue([...own, field[0], "email", "value", "bob"]), [...cut, field[0], "email", "value", "[redacted]"]);
  }
  // The value may stand before its name, and a field may have none: split where a name repeats, this one would show.
  assert.deepEqual(redactValue(["name", "email", "value", "S3CR3T", "name", "password"]), ["name", "email", "value", "[redacted]", "name", "password"]);
  assert.deepEqual(redactValue(["name", "csrf-token", "content", "S3CR3T", "name", "author", "content", "bob"]), ["name", "csrf-token", "content", "[redacted]", "name", "author", "content", "[redacted]"]);
  assert.deepEqual(redactValue([...bob, "name", "city", "value", "x"]), [...bob, "name", "city", "value", "x"]);
});

test("a meta tag named like a secret has its content masked, and prose is kept", () => {
  for (const name of ["csrf-token", "_token"]) {
    assert.deepEqual(redactValue({ name, content: "S3CR3T" }), { name, content: "[redacted]" });
    assert.deepEqual(redactValue(["name", name, "content", "S3CR3T"]), ["name", name, "content", "[redacted]"]);
  }
  for (const kept of [{ name: "description", content: "abc" }, { name: "auth", content: "How to sign in" }, { id: "auth", content: "Overview" }, { name: "csrf-token", content: "" }, { name: "token", content: { a: 1 } }]) assert.deepEqual(redactValue(kept), kept);
});

test("text is redacted before it is cut, wherever the cut falls", () => {
  const limit = 100, spare = 60;
  for (const [secret, cut] of [["https://user:S3CR3Tpass@h.test/", "https://[redacted]@h.test/"], ["4111 1111 1111 1111", "•••• 1111"], [`_token="S3CR3TS3CR3T"`, `_token="[redacted]"`]]) {
    for (let before = 0; before <= limit + spare; before++) for (const after of [0, 5, 300]) {
      const start = `${"-".repeat(Math.max(0, before - 1))} `, whole = `${start}${secret} ${"+".repeat(after)}`;
      // All that a page sends, which may itself end inside the secret.
      const shown = redactStart(whole.slice(0, limit + spare), limit, spare);
      assert.ok(!/S3C|user:|4111/.test(shown), `${before} ${after}: ${shown}`);
      assert.ok(`${start}${cut} ${"+".repeat(after)}`.startsWith(shown), `${before} ${after}: ${shown}`);
      assert.ok(shown.length <= limit);
    }
  }
  assert.equal(redactStart("x".repeat(1000).slice(0, 160), limit, spare), "x".repeat(100));
  assert.equal(redactStart("short", limit, spare), "short"); assert.equal(redactStart("", limit, spare), "");
});

test("a text that redaction shortens a lot still shows its start", () => {
  const limit = 2000, spare = 1000, token = "S3CR3T".repeat(50);
  for (const [line, cut] of [[`GET /a?access_token=${token}&x=1\n`, "GET /a?access_token=[redacted]&x=1\n"],
    [`{"url":"https://h.test/a?X-Amz-Security-Token=${token}&x=1"},\n`, `{"url":"https://h.test/a?X-Amz-Security-Token=[redacted]&x=1"},\n`]]) {
    // Every place in a line that the text sent, or the text less its spare end, can stop.
    for (let before = 0; before <= line.length; before++) {
      const start = "-".repeat(before) + "\n", shown = redactStart((start + line.repeat(20)).slice(0, limit + spare), limit, spare);
      const whole = Math.floor((limit - start.length) / line.length);
      assert.ok((start + cut.repeat(20)).startsWith(shown), `${before}: ${shown}`);
      assert.ok(shown.startsWith(start + cut.repeat(whole)), `${before}: ${shown}`);
    }
  }
});

test("a mask is found in what a reply showed, and nowhere else", () => {
  for (const [text, mask] of [[`?_token=${"abc12345"}`, "[redacted]"], ["fb.1.1700000000004.5", "••••"], ["?cvc=123", "•••"], ["?exp=12/29", "••/••"]]) {
    assert.equal(heldMask(text), null); assert.equal(heldMask(redactText(text)), mask, text);
  }
  for (const text of ["", "a • b", "••", "[REDACTED]", "%5Bredacted%5D"]) assert.equal(heldMask(text), null);
});

test("a form field named like a secret parameter has its value masked, filled in or not", () => {
  for (const name of ["_token", "csrf_token", "password", "user[password]", "user[tokens][0][api_key]", "Authorization"]) {
    assert.deepEqual(redactValue({ name, type: "hidden", value: "S3CR3T" }), { name, type: "hidden", value: "[redacted]" });
    assert.deepEqual(redactValue({ id: name, value: "S3CR3T" }), { id: name, value: "[redacted]" });
    assert.deepEqual(redactValue(["type", "hidden", "name", name, "value", "S3CR3T"]), ["type", "hidden", "name", name, "value", "[redacted]"]);
    assert.deepEqual(redactValue({ name, value: { type: "string", value: "S3CR3T" } }), { name, value: { type: "string", value: "[redacted]" } });
    for (const value of ["", true, false, null]) assert.deepEqual(redactValue({ name, value }), { name, value });
    assert.deepEqual(redactValue(["name", name, "value", ""]), ["name", name, "value", ""]);
  }
  for (const field of [{ name: "email", value: "a@b.co" }, { name: "pageToken", value: "abc" }, { name: "token_type", value: "bearer" }, { name: "token[type]", value: "bearer" },
    { label: "Password", value: "abc" }, { name: "Reset your password", value: "abc" }, { name: "password", type: "password" }]) assert.deepEqual(redactValue(field), field);
  assert.deepEqual(redactValue(["id", "q", "value", "abc"]), ["id", "q", "value", "abc"]);
});

test("a CDP handle of a value named like a secret is kept, and what the value holds is not", () => {
  const objectId = "-5277683186396352841.1.3";
  for (const name of ["auth", "token"]) {
    const object = { type: "object", className: "Object", description: "S3CR3T", objectId, preview: { type: "object", properties: [{ name: "a", type: "string", value: "S3CR3T" }] } };
    const [property] = redactValue({ result: [{ name, configurable: true, value: object }] }).result;
    assert.equal(property.value.objectId, objectId); assert.equal(property.value.type, "object");
    assert.ok(!JSON.stringify(property).includes("S3CR3T"));
    // Not a handle: a page's own object may use the name.
    for (const value of [{ type: "object", objectId: "S3CR3T" }, { objectId: "1.2.3" }, { type: "object", objectId: 5 }]) assert.equal(redactValue({ name, value }).value.objectId, "[redacted]");
  }
});

test("cutting URL secrets twice changes nothing, over any mix of the pieces it reads", () => {
  const pieces = ["_token=", "_TOKEN%3D", "%5ftoken=", "abc12345", "[redacted]", "***", "$", '"', "'", "\\", '\\"', "&", "%26", "%", "%2", "%25", ";", ")", "|", ",", "}", " ", "\n",
    "https://", "https%3A%2F%2F", "@", "%40", ":", "/", "?", "#", "=", "é", "%3f", "%41", "\\u0026", "\\u0041", "\\n", "MAX", "-", "==", "/d/", "%2Fd%2F", hub, linkToken,
    `/d/${hub}/${linkToken}`, "d", "_", "token=", "&password=", "?sig%3D", "#t=pd_abc", "t=", "pd_", "&amp;", "%2526", "%253D", "\\/", "\\\\u0026", '_token="abcdefgh"',
    '?token="', "?password='", '?token=\\"', "?pwd=$'", "%22", "%2522", "\\u0022", "+", "+key+", "${", "${t}", "$VAR", "(", ".concat(", "#/", "#!", "amp;", "%3B", "#38;", "\u001b[1m", "accessToken=",
    "[", "]", "%5B", "%5D", "%255B", "?password[new]=", "[value]=", "?accountPassword=", "&passphrase%3D", "&api[", "key]=", "password", "?new_password=", "?user[password]=", "&user%5Bpassword%5D=", "?u%255Btoken%255D%253D", "[token]=", "?token[]=", "user", "[0]"];
  let seed = 0x5eed1234;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8;
  for (let i = 0; i < 60_000; i++) {
    let text = "";
    for (let n = next() % 9 + 1; n > 0; n--) text += pieces[next() % pieces.length];
    const once = redactUrlSecrets(text);
    assert.equal(redactUrlSecrets(once), once, JSON.stringify(text));
  }
});

test("adversarial text is cut in linear time", () => {
  const pieces = ["%25", "%", "\\", "?token=", "?token=,", ",", "?token=%", '_token="', "_token='a_token=", "_token==", "https://", "https%3a%2f%2f", "https%253a%252f%252f",
    "https://a@", "https:/", "https://https%3a%2f%2f", "&", "&amp;", "=", "%3d", "?token", "/d/", `/d/${hub}/`, "?password=)", "?t=p", "?token=[redacted]", "\\u0026token=",
    '?token="', '?token="+', "?token='a?token=\"", '?token=\\"', "?password=a,", "?password=a,b", "?token=${", "&amp", "&#0", "%26amp%3B", "#/", "#!", "\u001b[", "\u001b[1m",
    "?a[", "[", "]", "?a[b]", "[0]", "?a[password]=", "?a%5Bpassword%5D=", "?a[password]", "?password[new]=", "[password", "?password-", "?_password", "[value]", "?passwordpassword", "?passphrase"];
  const time = (piece, length) => {
    const text = piece.repeat(Math.ceil(length / piece.length));
    const started = performance.now();
    redactUrlSecrets(`${text}!`);
    return performance.now() - started;
  };
  // 400 KB each. Quadratic work on any of these would take many seconds.
  for (const piece of pieces) {
    const best = Math.min(time(piece, 400_000), time(piece, 400_000), time(piece, 400_000));
    assert.ok(best < 1000, `${JSON.stringify(piece)} took ${best} ms`);
  }
  // Quotes nested deeper and deeper, closed inside out, and each holding what is no value.
  for (const [depth, mark, quote] of [[400, () => "=", n => `${"\\".repeat(n)}"`], [250, n => `%${"25".repeat(n)}3D`, n => `%${"25".repeat(n)}22`]]) {
    const levels = Array.from({ length: depth }, (_, n) => n);
    const text = levels.map(n => `?token${mark(n)}${quote(n)},x`).join("") + "a".repeat(400_000) + levels.reverse().map(quote).join("");
    const best = Math.min(time(text, 1), time(text, 1), time(text, 1));
    assert.ok(best < 1000, `nested ${quote(1)} took ${best} ms for ${text.length} characters`);
  }
});

// One history entry, cut. A field left out stays out.
const cutEntry = entry => redactNavigationHistory({ currentIndex: 0, entries: [entry] }).entries[0];
const HIDDEN = "[redacted]";
// Each address is read as a page's own and as the one first opened, which the page then left for another.
function assertCallback(pairs) {
  for (const [address, expected] of pairs) {
    assert.deepEqual(cutEntry({ id: 1, url: address }), { id: 1, url: expected }, address);
    assert.deepEqual(cutEntry({ id: 1, userTypedURL: address, url: "https://other.test/" }), { id: 1, userTypedURL: expected, url: "https://other.test/" }, address);
  }
}
const assertNoCallback = addresses => assertCallback(addresses.map(address => [address, address]));

test("a history address with an OAuth code and state together is cut on any host and path", () => {
  assertCallback([
    ["https://app.test/?code=S3CR3T&state=S3CR3T", `https://app.test/?code=${HIDDEN}&state=${HIDDEN}`],
    ["https://app.test/done?state=S3CR3T&x=1&CODE=S3CR3T#top", `https://app.test/done?state=${HIDDEN}&x=1&CODE=${HIDDEN}#top`],
    ["https://app.test/#code=S3CR3T&state=S3CR3T", `https://app.test/#code=${HIDDEN}&state=${HIDDEN}`],
    ["https://app.test/#/code=S3CR3T&state=S3CR3T", `https://app.test/#/code=${HIDDEN}&state=${HIDDEN}`],
    ["https://app.test/#!code=S3CR3T&state=S3CR3T", `https://app.test/#!code=${HIDDEN}&state=${HIDDEN}`],
    ["https://app.test/#/done?code=S3CR3T&state=S3CR3T", `https://app.test/#/done?code=${HIDDEN}&state=${HIDDEN}`],
    ["https://app.test/?%63ode=S3CR3T&%73tate=S3CR3T", `https://app.test/?%63ode=${HIDDEN}&%73tate=${HIDDEN}`],
    ["https://app.test/?code=S3CR3T&amp;state=S3CR3T", `https://app.test/?code=${HIDDEN}&amp;state=${HIDDEN}`],
    ["https://app.test/?code=S3CR3T\\u0026state\\u003dS3CR3T", `https://app.test/?code=${HIDDEN}\\u0026state\\u003d${HIDDEN}`],
    ["https://app.test/go?next=https%3A%2F%2Fb.test%2Fx%3Fcode%3DS3CR3T%26state%3DS3CR3T%26x%3D1", `https://app.test/go?next=https%3A%2F%2Fb.test%2Fx%3Fcode%3D${HIDDEN}%26state%3D${HIDDEN}%26x%3D1`],
    ["https://app.test/go?next=%252Fx%253Fcode%253DS3CR3T%2526state%253DS3CR3T", `https://app.test/go?next=%252Fx%253Fcode%253D${HIDDEN}%2526state%253D${HIDDEN}`],
    [`https://app.test/?code=${HIDDEN}&state=S3CR3T`, `https://app.test/?code=${HIDDEN}&state=${HIDDEN}`],
  ]);
});

test("an OAuth verifier or session state marks a history address as a callback by itself", () => {
  for (const name of ["oauth_verifier", "oauth-verifier", "oauthverifier", "session_state", "session-state", "SessionState"]) {
    assertCallback([
      [`https://app.test/?${name}=S3CR3T&x=1`, `https://app.test/?${name}=${HIDDEN}&x=1`],
      [`https://app.test/?code=S3CR3T&${name}=S3CR3T`, `https://app.test/?code=${HIDDEN}&${name}=${HIDDEN}`],
      [`https://app.test/?state=S3CR3T&${name}=S3CR3T`, `https://app.test/?state=${HIDDEN}&${name}=${HIDDEN}`],
    ]);
  }
});

test("a loopback host or a callback path marks a history address with a code or state alone", () => {
  for (const base of ["http://localhost:8080/", "http://LOCALHOST/", "http://localhost./", "http://app.localhost/x", "http://127.0.0.1:51180/", "http://127.8.9.1/x", "http://[::1]:5000/",
    "http://[::ffff:127.0.0.1]:51180/done", "http://[::ffff:127.1.2.3]/done", "http://[0:0:0:0:0:ffff:7f00:1]/done",
    ...["/oauth/callback", "/oauth/callback.html", "//oauth/callback", "/x//oauth", "/%6fauth/done", "/%256fauth/done", "/a%2Foauth%2Fb", "/callback", "/Callback", "/auth/callback", "/auth", "/auth.html",
      "/oauth2/cb", "/cb", "/cb.php", "/oidc", "/sso/return", "/api/auth/callback/github", "/oauth2redirect", "/signin-callback", "/signin-oidc", "/signin_oidc", "/oidc-login", "/OidcReturn", "/v2oidc", "/myOidcReturn", "/postLoginOidc", "/signInOIDC", "/signInOIDCReturn", "/my%4Fidc", "/SSOOidc", "/SSOOidcReturn", "/SSOOIDC", "/SSOOIDC-return", "/SSOOIDC2", "/%zz/callback"].map(path => `https://app.test${path}`)]) {
    for (const name of ["code", "state"]) assertCallback([[`${base}?${name}=S3CR3T&x=1`, `${base}?${name}=${HIDDEN}&x=1`], [`${base}#${name}=S3CR3T`, `${base}#${name}=${HIDDEN}`]]);
  }
  assertNoCallback(["https://localhost.test/?code=abc", "https://notlocalhost/?code=abc", "https://127.0.0.1.test/?code=abc", "http://[::ffff:128.0.0.1]/?code=abc", "http://[::7f00:1]/?code=abc", "https://app.test/author?code=abc", "https://app.test/authors/x?state=abc",
    "https://app.test/androidcourse?code=SAVE10", "https://app.test/r/androidcirclejerk?state=abc", "https://app.test/AsteroidCollision?state=abc",
    "https://app.test/myoidcreturn?code=abc", "https://app.test/ANDROIDCourse?code=abc", "https://app.test/androIdCourse?code=abc", "https://app.test/ANDROIDCOURSE?code=abc", "https://app.test/AndrOidCourse?code=abc", "https://app.test/ssooidc?code=abc",
    "https://app.test/cbd?code=abc", "https://app.test/x?next=/callback&code=abc", "https://callback.test/x?code=abc"]);
});

test("an app's own scheme marks a history address by its name or by a callback in place of a host", () => {
  for (const base of ["com.example.app:/done", "com.example.app:/", "com.example.app://done", "com.example.app:done", "COM.Example.App:/done", "myapp://callback", "myapp://Callback/", "myapp://oauth-return/x",
    "myapp://auth", "myapp:/callback", "myapp:callback", "myapp://x/callback", "myapp://localhost/x", "view-source:http://127.0.0.1:51180/", "View-Source:https://app.test/cb", "view-source:/callback",
    "view-source:view-source:http://127.0.0.1:51180/", "view-source:View-Source:view-source:https://app.test/cb",
    "com.example.app:", "COM.Example.App:", "myapp://%63allback", "myapp://%2563allback/x", "myapp://%6Cocalhost/x", "myapp://myOidcReturn", "localhost:", "app.localhost:",
    "view-source:com.example.app:", "view-source:com.example.app:/done", "view-source:com.example.app:done", "View-Source:view-source:com.example.app://done", "view-source:myapp://auth", "view-source:myapp:cb",
    "view-source:myapp://%63allback", "view-source:localhost:8080/", "view-source:view-source:/callback"]) {
    for (const name of ["code", "state"]) assertCallback([[`${base}?${name}=S3CR3T&x=1`, `${base}?${name}=${HIDDEN}&x=1`], [`${base}#${name}=S3CR3T`, `${base}#${name}=${HIDDEN}`]]);
    assert.equal(cutEntry({ title: `${base}?code=S3CR3T` }).title, `${base}?code=${HIDDEN}`);
  }
  assertNoCallback(["myapp://done?code=abc", "myapp:/done?code=abc", "myapp:done?state=abc", "myapp://author/x?code=abc", "chrome-extension://abcdefghijklmnop/x.html?state=open", "file:///srv/x.html?state=open",
    "view-source:https://shop.example/cart?code=SAVE10", "view-source:view-source:https://shop.example/cart?code=SAVE10", "view-source:myapp://done?code=abc", "view-source:myapp:?code=abc",
    "view-source:shop.example:8080/cart?code=SAVE10", "view-source:chrome-extension://abcdefghijklmnop/x.html?state=open", "view-source:file:///srv/x.html?state=open", "myapp:?code=abc", "myapp://d%6fne?code=abc",
    "app.test:8080?code=abc", "https://callback/x?code=abc", "https:/callback.test/x?code=abc"]);
});

test("a callback value is cut whole, and what is not one is kept", () => {
  assertCallback([
    // Whole, not down to the last four digits a card number keeps.
    ["http://127.0.0.1/callback?code=4111111111111111", `http://127.0.0.1/callback?code=${HIDDEN}`],
    ["https://app.test/cb?code=4/0Ab%2FS3CR3T.x_y-z~!*$S3CR3T%26S3CR3T=", `https://app.test/cb?code=${HIDDEN}`],
    ["https://app.test/cb?code=a,S3CR3T;S3CR3T|S3CR3T)S3CR3T&x=1", `https://app.test/cb?code=${HIDDEN}&x=1`],
    ["https://app.test/cb?code==S3CR3T&x=1", `https://app.test/cb?code==${HIDDEN}&x=1`],
    ["https://app.test/cb#code='S3CR3T'&x=1", `https://app.test/cb#code='${HIDDEN}'&x=1`],
    ["https://app.test/cb?code=S3CR3T&iss=https%3A%2F%2Fidp.test&scope=a%20b&state=S3CR3T", `https://app.test/cb?code=${HIDDEN}&iss=https%3A%2F%2Fidp.test&scope=a%20b&state=${HIDDEN}`],
    ["https://app.test/cb?error=access_denied&error_description=No&state=S3CR3T", `https://app.test/cb?error=access_denied&error_description=No&state=${HIDDEN}`],
    ["https://app.test/cb?code=&state=S3CR3T", `https://app.test/cb?code=&state=${HIDDEN}`],
  ]);
  assertNoCallback(["https://app.test/cb?code=&state=", "https://app.test/cb?code&state", "https://app.test/cb?response_type=code&error=x", "https://app.test/cb?postcode=123&estate=x&statement=y",
    "https://app.test/code=abc/state=def/callback", "http://localhost/"]);
});

test("ordinary history addresses keep their code and state", () => {
  assertNoCallback(["https://github.com/pill-tech/pill/issues?state=open", "https://shop.example/cart?code=SAVE10", "https://example.com/1?private=secret", "https://example.com/cart?code=&state=open",
    "https://example.com/cart?code=SAVE10&state=", "about:blank", "", "not an address ?code=abc"]);
  const redirected = { id: 2, userTypedURL: "https://shop.example/promo?code=SAVE10", url: "https://shop.example/checkout", title: "Checkout?code=SAVE10" };
  assert.deepEqual(cutEntry(redirected), redirected);
});

test("what a page took out of its own address is cut from the one first opened", () => {
  const scrubbed = (userTypedURL, url) => cutEntry({ userTypedURL, url }).userTypedURL;
  for (const [typed, url, expected] of [
    ["https://app.test/done?code=S3CR3T", "https://app.test/done", `https://app.test/done?code=${HIDDEN}`],
    ["https://app.test/done?code=S3CR3T", "https://app.test/done?code=", `https://app.test/done?code=${HIDDEN}`],
    ["https://app.test//done?code=S3CR3T&x=1", "https://app.test/done?x=1", `https://app.test//done?code=${HIDDEN}&x=1`],
    ["https://app.test/d%6fne#state=S3CR3T", "https://app.test/done", `https://app.test/d%6fne#state=${HIDDEN}`],
    ["https://app.test:443/%zz?code=S3CR3T", "https://app.test/%zz", `https://app.test:443/%zz?code=${HIDDEN}`],
    // With or without the last slash, and typed as http: but opened over https:.
    ["https://app.test/done/?code=S3CR3T", "https://app.test/done", `https://app.test/done/?code=${HIDDEN}`],
    ["https://app.test/done?code=S3CR3T", "https://app.test/done//", `https://app.test/done?code=${HIDDEN}`],
    ["http://app.test/done?code=S3CR3T", "https://app.test/done", `http://app.test/done?code=${HIDDEN}`],
    ["http://app.test:80/done/?state=S3CR3T", "https://app.test/done?x=1", `http://app.test:80/done/?state=${HIDDEN}`],
    ["myapp:/done?code=S3CR3T", "myapp:/done", `myapp:/done?code=${HIDDEN}`],
    ["myapp://done?code=S3CR3T", "myapp://done/", `myapp://done?code=${HIDDEN}`],
    ["myapp://Done/x?code=S3CR3T", "myapp://done/x", `myapp://Done/x?code=${HIDDEN}`],
    ["myapp://d%6Fne:80/x?code=S3CR3T", "myapp://done:80/x", `myapp://d%6Fne:80/x?code=${HIDDEN}`],
    ["view-source:view-source:https://app.test/done?code=S3CR3T", "view-source:https://app.test/done", `view-source:view-source:https://app.test/done?code=${HIDDEN}`],
    ["view-source:https://app.test/done?code=S3CR3T", "https://app.test/done", `view-source:https://app.test/done?code=${HIDDEN}`],
    ["view-source:myapp:/done?code=S3CR3T", "myapp:/done", `view-source:myapp:/done?code=${HIDDEN}`],
  ]) assert.equal(scrubbed(typed, url), expected, typed);
  for (const [typed, url] of [
    ["https://app.test/list?state=open", "https://app.test/list?state=open&page=2"],
    ["https://app.test/list?state=open", "https://app.test/list?state=closed"],
    ["https://app.test/list?state=open", "https://app.test/other"],
    ["https://app.test/list?state=open", "http://app.test/list"],
    ["https://app.test/list?state=open", "https://b.test/list"],
    ["http://app.test/list?state=open", "https://b.test/list"],
    ["http://app.test/list?state=open", "https://app.test/list/all"],
    ["http://app.test:8080/list?state=open", "https://app.test/list"],
    ["http://app.test/list?state=open", "https://app.test/list?state=open"],
    ["myapp:/list?state=open", "https://myapp/list"],
    ["myapp://list/a?state=open", "myapp://list/A"],
    ["myapp://list:80/?state=open", "myapp://list:81/"],
    ["https://app.test/list?state=open", "https://app.test:8443/list"],
    ["https://app.test/list?state=open", "chrome-error://chromewebdata/"],
    ["https://app.test/list?state=open", ""],
  ]) assert.equal(scrubbed(typed, url), typed, `${typed} ${url}`);
  // A code and state are a callback whatever the page kept.
  assert.equal(scrubbed("https://app.test/done?code=S3CR3T&state=S3CR3T", "https://app.test/done?state=x"), `https://app.test/done?code=${HIDDEN}&state=${HIDDEN}`);
});

test("a history title that is a callback address, or stands by one, is cut", () => {
  for (const [title, expected] of [
    ["127.0.0.1:51180/callback?code=S3CR3T", `127.0.0.1:51180/callback?code=${HIDDEN}`],
    ["127.0.0.1:51180/?code=S3CR3T", `127.0.0.1:51180/?code=${HIDDEN}`],
    ["localhost:8080/?code=S3CR3T", `localhost:8080/?code=${HIDDEN}`],
    ["[::1]:8080/?state=S3CR3T", `[::1]:8080/?state=${HIDDEN}`],
    ["app.test/oauth/callback?code=S3CR3T", `app.test/oauth/callback?code=${HIDDEN}`],
    ["https://app.test/cb?code=S3CR3T", `https://app.test/cb?code=${HIDDEN}`],
    ["Signed in ?code=S3CR3T&state=S3CR3T", `Signed in ?code=${HIDDEN}&state=${HIDDEN}`],
  ]) assert.equal(cutEntry({ title }).title, expected);
  for (const title of ["shop.example/cart?code=SAVE10", "Issues ?state=open", "Sign in callback", "code=abc state=def", ""]) assert.equal(cutEntry({ title }).title, title);
  const title = "Loading app.test/done?code=S3CR3T now", cut = `Loading app.test/done?code=${HIDDEN} now`;
  assert.equal(cutEntry({ title, url: "https://app.test/done" }).title, title);
  assert.equal(cutEntry({ title, url: "https://app.test/cb?code=S3CR3T" }).title, cut);
  assert.equal(cutEntry({ title, url: "https://app.test/done", userTypedURL: "https://app.test/done?code=S3CR3T" }).title, cut);
});

test("a history title with plain spaces in its query or fragment is still an address", () => {
  for (const [title, expected] of [
    ["127.0.0.1:51180/callback?code=S3CR3T&scope=openid email", `127.0.0.1:51180/callback?code=${HIDDEN}&scope=openid email`],
    ["https://app.test/callback?scope=openid email&code=S3CR3T", `https://app.test/callback?scope=openid email&code=${HIDDEN}`],
    ["https://app.test/callback?code=S3CR3T&error_description=user cancelled", `https://app.test/callback?code=${HIDDEN}&error_description=user cancelled`],
    ["app.test/callback#code=S3CR3T&scope=a b", `app.test/callback#code=${HIDDEN}&scope=a b`],
  ]) {
    for (const entry of [{ title }, { title, userTypedURL: "", url: "https://app.test/home" }]) {
      const once = cutEntry(entry);
      assert.equal(once.title, expected); assert.deepEqual(cutEntry(once), once);
    }
  }
  for (const title of ["Sign in callback?code=1", "Loading app.test/callback?code=1 now", "foo/callback bar?code=1", " app.test/callback?code=1", "shop.example/cart?code=SAVE10&note=two words"]) {
    assert.equal(cutEntry({ title }).title, title);
  }
});

test("a title still showing what the page took out of its own address is cut, with nothing typed", () => {
  for (const [title, url, expected] of [
    ["app.test/done?code=S3CR3T", "https://app.test/done", `app.test/done?code=${HIDDEN}`],
    ["https://app.test/done?code=S3CR3T", "https://app.test/done", `https://app.test/done?code=${HIDDEN}`],
    ["app.test:8080/done?code=S3CR3T", "http://app.test:8080/done", `app.test:8080/done?code=${HIDDEN}`],
    ["app.test/done?code=S3CR3T&scope=a b", "http://app.test/done?scope=a%20b", `app.test/done?code=${HIDDEN}&scope=a b`],
    ["app.test:443/done?state=S3CR3T", "https://app.test/done", `app.test:443/done?state=${HIDDEN}`],
    ["app.test/done/?code=S3CR3T", "https://app.test/done", `app.test/done/?code=${HIDDEN}`],
    ["http://app.test/done?code=S3CR3T", "https://app.test/done", `http://app.test/done?code=${HIDDEN}`],
  ]) {
    for (const typed of [{}, { userTypedURL: "" }]) {
      const once = cutEntry({ ...typed, url, title });
      assert.deepEqual(once, { ...typed, url, title: expected }); assert.deepEqual(cutEntry(once), once);
    }
  }
  for (const [title, url] of [
    ["shop.example/cart?code=SAVE10", "https://shop.example/cart?code=SAVE10"],
    ["shop.example/promo?code=SAVE10", "https://shop.example/checkout"],
    ["shop.example/promo?code=SAVE10", "https://b.test/promo"],
    ["https://shop.example/promo?code=SAVE10", "http://shop.example/promo"],
    ["shop.example/promo?code=SAVE10", "chrome-extension://shop.example/promo"],
    ["shop.example/promo?code=SAVE10", "not an address"],
    ["Checkout?code=SAVE10", "https://shop.example/checkout"],
    ["Loading app.test/done?code=abc now", "https://app.test/done"],
  ]) assert.equal(cutEntry({ userTypedURL: "", url, title }).title, title, `${title} ${url}`);
});

test("a cut history is a copy, and what is no history comes back as it is", () => {
  const history = { currentIndex: 1, extra: { a: 1 }, entries: [
    { id: 1, url: "https://app.test/", userTypedURL: "https://app.test/", title: "App", transitionType: "typed" }, null, "x", ["https://app.test/cb?code=abc"],
    { id: 2, url: "https://app.test/cb", userTypedURL: "https://app.test/cb?code=S3CR3T", title: "App", transitionType: "link" }, { id: 3, url: null, userTypedURL: 4 }] };
  const before = structuredClone(history);
  for (const entry of history.entries) if (entry) Object.freeze(entry);
  Object.freeze(history.entries); Object.freeze(history);
  const cut = redactNavigationHistory(history);
  assert.deepEqual(history, before);
  before.entries[4].userTypedURL = `https://app.test/cb?code=${HIDDEN}`;
  assert.deepEqual(cut, before);
  assert.deepEqual(redactNavigationHistory(cut), cut);
  for (const other of [undefined, null, "x", 3, {}, { entries: null }, { entries: "x" }, []]) assert.equal(redactNavigationHistory(other), other);
});

test("what stands beside a history is cut by its current entry, and the rest is kept", () => {
  const typed = "https://app.test/done?code=S3CR3T", cut = `https://app.test/done?code=${HIDDEN}`, url = "https://app.test/done", title = "Signed in ?code=S3CR3T";
  const target = { targetId: "t", url, title };
  const beside = (target, entry) => historyEnvelope({}, target, { currentIndex: 0, entries: [entry] }).target;
  assert.deepEqual(beside(target, { url, userTypedURL: typed }), { ...target, title: `Signed in ?code=${HIDDEN}` });
  assert.deepEqual(beside({ url: typed, title }, { url, userTypedURL: "" }), { url: cut, title: `Signed in ?code=${HIDDEN}` });
  assert.deepEqual(beside(target, { url: "https://app.test/cb?code=S3CR3T", userTypedURL: "" }), { ...target, title: `Signed in ?code=${HIDDEN}` });
  // A space in the title's path, so the title is no address.
  assert.equal(beside({ url: "https://app.test/my%20app/callback", title: "app.test/my app/callback?code=S3CR3T" },
    { url: "https://app.test/my%20app/callback", userTypedURL: "https://app.test/my%20app/callback?code=S3CR3T" }).title, `app.test/my app/callback?code=${HIDDEN}`);
  // The tab moved on between the two reads: either address can show what the title held.
  for (const [now, entry] of [[url, "https://b.test/"], ["https://b.test/", url]]) {
    assert.equal(beside({ url: now, title: "app.test/done?code=S3CR3T" }, { url: entry }).title, `app.test/done?code=${HIDDEN}`);
  }
  // Nothing marks these as a sign-in's.
  for (const entry of [undefined, null, "x", {}, { url: 4 }, { url, userTypedURL: url }, { url: "https://b.test/", userTypedURL: "https://b.test/" }]) assert.deepEqual(beside(target, entry), target);
  const open = { url: "https://app.test/list?state=open", title: "Issues ?state=open" };
  assert.deepEqual(beside(open, { url: open.url, userTypedURL: open.url }), open);
  assert.deepEqual(beside({ targetId: "t" }, { url, userTypedURL: typed }), { targetId: "t" });

  const change = Object.freeze({ from: typed, to: typed, entryId: 3 }), info = { navigationChange: change, blocked: false, hint: "text", none: null, count: 2, list: ["a"], other: { a: 1 } };
  const { info: out } = historyEnvelope(info, target, { currentIndex: 0, entries: [{ url }] });
  assert.deepEqual(out, { ...info, navigationChange: { ...change, to: cut } });
  assert.deepEqual(historyEnvelope({ navigationChange: change, missing: { to: undefined } }, target).info, { navigationChange: change, missing: { to: undefined } });
  for (const history of [null, "x", {}, { entries: null }, { entries: "x", currentIndex: 0 }, { entries: [], currentIndex: 0 }, { entries: [null, { url }], currentIndex: 5 }]) assert.deepEqual(historyEnvelope({}, target, history).target, target);
});

test("what stands beside a history is cut by an older entry once the tab has moved on from it", () => {
  const typed = "https://app.test/done?code=S3CR3T", cut = `https://app.test/done?code=${HIDDEN}`, url = "https://app.test/done", next = { url: "https://app.test/home", userTypedURL: "" };
  const beside = (target, ...entries) => historyEnvelope({ navigationChange: { to: target.url } }, target, { currentIndex: entries.length - 1, entries });
  // The page took the code out of its address, then left, both after the target was read. It may have been opened by a link.
  for (const userTypedURL of [typed, ""]) {
    for (const entries of [[{ url, userTypedURL }, next], [next, { url, userTypedURL }, next, next]]) {
      assert.deepEqual(beside({ url: typed, title: "Signed in ?code=S3CR3T" }, ...entries),
        { info: { navigationChange: { to: cut } }, target: { url: cut, title: `Signed in ?code=${HIDDEN}` } });
    }
  }
  // Back to an earlier page, which leaves the one it was on ahead of the current entry.
  assert.equal(historyEnvelope({}, { url: typed }, { currentIndex: 0, entries: [next, { url, userTypedURL: typed }] }).target.url, cut);
  // It left after the target was read, and had cleaned its address before.
  assert.equal(beside({ url, title: "Signed in ?code=S3CR3T" }, { url, userTypedURL: typed }, next).target.title, `Signed in ?code=${HIDDEN}`);

  // An address some entry still has was not cleaned, whatever else was opened at its path.
  const list = { url: "https://app.test/list", userTypedURL: "" }, open = { url: "https://app.test/list?state=open", userTypedURL: "" }, shown = { url: open.url, title: "Issues ?state=open" };
  for (const entries of [[list, open], [list, open, next], [open, list, open]]) assert.deepEqual(beside(shown, ...entries).target, shown);
  // Nor does a sign-in at another address, before the page the tab has left.
  assert.deepEqual(beside(shown, { url, userTypedURL: typed }, open, next).target, shown);
  const source = { ...shown, url: `view-source:${open.url}` };
  assert.deepEqual(beside(source, list, open).target, source);
  // A sign-in at the same address earlier says nothing of the page the tab is still on.
  const again = { url, title: "Issues ?state=open" };
  assert.deepEqual(beside(again, { url, userTypedURL: typed }, { url, userTypedURL: "" }).target, again);
});

test("callback parameters outside a navigation history are left alone", () => {
  for (const url of ["http://127.0.0.1:51180/callback?code=from-history", "https://app.test/cb?code=abc&state=def"]) {
    assertKept([url]);
    assert.deepEqual(redactValue({ url, userTypedURL: url }), { url, userTypedURL: url });
  }
});

test("cutting a history twice changes nothing, over any mix of the pieces it reads", () => {
  const pieces = ["code=", "state=", "%63ode%3D", "session_state=", "oauth-verifier=", "abc", HIDDEN, "${t}", "$'", '"', "'", "\\", '\\"', "&", "%26", "%2526", "&amp;", "\\u0026", "?", "%3F", "#", "#/", "#!", "=", "%3D",
    ",", ";", "|", ")", " ", "%", "%25", "/", "//", "cb", "/oauth/", "%6f", "https://a.test/", "http://localhost/", "https%3A%2F%2F", "&state=open", "?code=x"];
  const hosts = ["https://a.test/x", "https://a.test/cb", "http://127.0.0.1/", "http://a.test/x/", "a.test/x", "a.test:/x", "app://cb", "view-source:", "view-source:a.test:", "view-source:app:", "https://a.test/SSOOidc", ""];
  let seed = 0x5eed4321;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8;
  const address = () => {
    let text = hosts[next() % hosts.length];
    for (let n = next() % 8; n > 0; n--) text += pieces[next() % pieces.length];
    return text;
  };
  for (let i = 0; i < 20_000; i++) {
    const entry = { userTypedURL: address(), url: address(), title: address() }, once = cutEntry(entry);
    assert.deepEqual(cutEntry(once), once, JSON.stringify(entry));
  }
});

test("an adversarial history is cut in linear time", () => {
  const pieces = ["?code=", "?code=a", "?code=a,", "?code=,", "&state=a&code=b", "?code=[redacted]", "?code=${t}", '?code="', "?code='a?state=\"", "%3Fstate%3Da", "?state=a%3Fstate%3D", "%3Fcode%3Da%3Fstate%3Db", "%25", "%",
    "\\", "/", "//", "/oauth", "oaut", "a.", "localhost.", "&amp;", "#/", "#!", "%2F", "127.", "oidc", "aoidc", "OOIDC", "a:/", "view-source:", "view-source:a"];
  // 400 KB each, in and out of a query. Quadratic work would take many seconds.
  for (const piece of pieces) {
    const text = piece.repeat(Math.ceil(400_000 / piece.length));
    for (const base of ["https://a.test/x?state=1&x=", ""]) {
      const entry = { userTypedURL: base + text, url: "https://a.test/x", title: base + text };
      const time = () => { const started = performance.now(); cutEntry(entry); return performance.now() - started; };
      let took = time();
      if (took >= 1000) took = Math.min(took, time(), time());
      assert.ok(took < 1000, `${JSON.stringify(base + piece)} took ${took} ms`);
    }
  }
});

test("the text in a field's own shadow root is masked, and the page's is not", () => {
  const text = nodeValue => ({ nodeId: 9, nodeName: "#text", nodeValue });
  const host = (shadowRootType, ...children) => ({ nodeName: "INPUT", nodeValue: "", attributes: ["name", "field1"], shadowRoots: [{ nodeName: "#document-fragment", nodeValue: "", shadowRootType, children }] });
  const inner = { nodeName: "DIV", nodeValue: "", attributes: ["pseudo", "-webkit-datetime-edit-month-field", "aria-valuetext", "April", "aria-label", ""], children: [text("hunter-typed"), text("")] };
  const masked = redactValue({ root: { children: [text("Order 42"), host("user-agent", inner, host("open", text("8362")))] } });
  const [page, field] = masked.root.children, [part, nested] = field.shadowRoots[0].children;
  assert.equal(page.nodeValue, "Order 42");
  assert.deepEqual(part, { ...inner, attributes: ["pseudo", "-webkit-datetime-edit-month-field", "aria-valuetext", "[redacted]", "aria-label", ""], children: [{ nodeName: "#text", nodeValue: "[redacted]" }, { nodeName: "#text", nodeValue: "" }] }, "without ids to ask for it alone");
  assert.equal(page.nodeId, 9);
  assert.equal(nested.shadowRoots[0].children[0].nodeValue, "[redacted]", "all below it");
  assert.equal(inner.children[0].nodeValue, "hunter-typed", "the reply itself is not changed");
  for (const type of ["open", "closed"]) assert.deepEqual(redactValue(host(type, text("Pay now"))), host(type, text("Pay now")));
});

test("roots of fields within one another are each read once", () => {
  let reads = 0, node = { get nodeName() { reads++; return "#text"; }, nodeValue: "hunter-typed" };
  redactValue(node);
  const once = reads;
  for (let i = 0; i < 50; i++) node = { shadowRootType: "user-agent", attributes: ["class", "a", "title", "hunter-typed"], children: [node] };
  reads = 0;
  const masked = JSON.stringify(redactValue(node));
  assert.equal(reads, once);
  assert.doesNotMatch(masked, /hunter/);
});
