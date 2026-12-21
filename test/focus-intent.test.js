import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFocusIntent, FOCUS_INTENT_TTL_MS } from '../src/focus-intent.js';

test('focus intent covers a guard while a focus runs and for a short while after it returns', async () => {
  let time = 100;
  const intent = createFocusIntent({ now: () => time });
  assert.equal(intent.covers(0), false, 'no focus yet');
  let release;
  const running = intent.run(() => new Promise(resolve => { release = resolve; }));
  assert.equal(intent.covers(time + 1_000), true, 'in flight covers any guard');
  time = 200; release({ focused: true });
  assert.deepEqual(await running, { focused: true });
  assert.equal(intent.covers(150), true, 'returned after the guard started');
  assert.equal(intent.covers(200), true);
  assert.equal(intent.covers(250), false, 'a guard that started after the focus restores as usual');
  time = 200 + FOCUS_INTENT_TTL_MS; assert.equal(intent.covers(150), true);
  time += 1; assert.equal(intent.covers(150), false, 'short-lived');
});

test('a focus that throws leaves no marker behind and is not counted in flight', async () => {
  let time = 0;
  const intent = createFocusIntent({ now: () => time });
  time = 10;
  await assert.rejects(intent.run(async () => { throw new Error('Unknown Dia tab: t9'); }), /Unknown Dia tab/);
  assert.equal(intent.covers(0), false);
});
