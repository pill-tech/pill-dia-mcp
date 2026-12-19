import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { redactText, redactValue, safeErrorMessage } from "../src/redact.js";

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
