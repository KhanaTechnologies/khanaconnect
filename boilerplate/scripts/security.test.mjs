// node --experimental-strip-types --no-warnings scripts/security.test.mjs
import assert from 'node:assert';
import { assertPayfastAction } from '../src/api/payfast.ts';

for (const ok of ['https://www.payfast.co.za/eng/process', 'https://sandbox.payfast.co.za/eng/process']) {
  assert.doesNotThrow(() => assertPayfastAction(ok, 'POST'), ok);
}
for (const bad of [
  'https://evil.example/eng/process',
  'http://www.payfast.co.za/eng/process',
  'https://www.payfast.co.za.evil.example/eng/process',
  'https://www.payfast.co.za:8443/eng/process',
  'javascript:alert(1)',
  'http://localhost:4010/_payfast/process', // only allowed by `npm run dev` (import.meta.env.DEV)
  '/eng/process',
]) {
  assert.throws(() => assertPayfastAction(bad, 'POST'), /Unexpected payment page/, bad);
}
assert.throws(() => assertPayfastAction('https://www.payfast.co.za/eng/process', 'GET'));
console.log('security: payfast action checks passed');
