/**
 * Offline tests for the mojibake repair used on the pricing config.
 * No database, no network:  node tests/fixMojibake.test.js
 */
const assert = require('assert');
const { fixMojibake, fixMojibakeDeep, repairConfigText } = require('../helpers/fixMojibake');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}\n${err.stack}`);
    process.exitCode = 1;
  }
}

// What the live public pricing endpoint returned on 1 Dec 2026.
const LIVE_STARTUP =
  'Starter suits new businesses getting online. When you need more pages or are ready to transact online, Launch or Growth is the next step. Request an estimate â€” we will recommend a tier after a quick scope chat.';
const LIVE_BUILDER =
  'No. We partner with your business to set up and run a connected system â€” website, bookings or orders, customers, and WhatsApp/email â€” not a one-off brochure page.';

test('repairs the em dashes in the live FAQ answers', () => {
  assert.strictEqual(
    fixMojibake(LIVE_STARTUP),
    'Starter suits new businesses getting online. When you need more pages or are ready to transact online, Launch or Growth is the next step. Request an estimate — we will recommend a tier after a quick scope chat.'
  );
  assert.strictEqual(
    fixMojibake(LIVE_BUILDER),
    'No. We partner with your business to set up and run a connected system — website, bookings or orders, customers, and WhatsApp/email — not a one-off brochure page.'
  );
});

test('repairs other common sequences', () => {
  assert.strictEqual(fixMojibake('cafÃ©'), 'café'); // cafÃ© -> café
  assert.strictEqual(fixMojibake('itâ€™s'), 'it’s'); // itâ€™s -> it’s
  assert.strictEqual(fixMojibake('â€œquotedâ€\u009d'), '“quoted”');
  assert.strictEqual(fixMojibake('R1Â 999'), 'R1 999'); // non-breaking space
});

test('repairs text that was mangled twice', () => {
  const once = 'â€”';
  const twice = [...Buffer.from(once, 'utf8')]
    .map((b) => String.fromCharCode(b))
    .join('')
    .replace(/\u0080/g, '€');
  assert.notStrictEqual(twice, once);
  assert.strictEqual(fixMojibake(`a ${twice} b`), 'a — b');
});

test('leaves correct text alone', () => {
  for (const s of [
    'Request an estimate — we will recommend a tier',
    'Crème brûlée, Señor, naïve, À la carte',
    'R1,799/mo',
    'Khana is not registered for VAT.',
    '',
    'Ã alone',
  ]) {
    assert.strictEqual(fixMojibake(s), s);
  }
  assert.strictEqual(fixMojibake(null), null);
  assert.strictEqual(fixMojibake(42), 42);
});

test('fixMojibakeDeep walks FAQ arrays and keeps non-strings', () => {
  const faqs = [{ question: 'Q', answer: LIVE_STARTUP, sortOrder: 4 }];
  const fixed = fixMojibakeDeep(faqs);
  assert.ok(fixed[0].answer.includes('estimate — we'));
  assert.strictEqual(fixed[0].sortOrder, 4);
  assert.ok(faqs[0].answer.includes('â€'), 'input not mutated');
});

test('repairConfigText fixes a saved config and reports the change', () => {
  const modified = [];
  const doc = {
    vatNote: 'Not registered for VAT.',
    faqs: [{ question: 'Which plan is right for a startup?', answer: LIVE_STARTUP, sortOrder: 4 }],
    tiers: [{ id: 'starter', highlights: ['Up to 5-page website'] }],
    markModified: (k) => modified.push(k),
  };
  assert.strictEqual(repairConfigText(doc), true);
  assert.ok(doc.faqs[0].answer.includes('estimate — we'));
  assert.deepStrictEqual(modified, ['faqs']);
  assert.strictEqual(repairConfigText(doc), false, 'second pass finds nothing');
});

console.log(`\n${passed} passed`);
