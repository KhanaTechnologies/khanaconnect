/**
 * Offline checks for the December 2026 security sweep.
 * node tests/securitySweep.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const jwt = require('jsonwebtoken');

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.secret = 'legacy-secret-that-was-in-git-history';
delete process.env.JWT_ACCEPT_LEGACY_SECRET;
delete process.env.JWT_SECRET_PREVIOUS;

const ROOT = path.join(__dirname, '..');
const abs = (p) => path.join(ROOT, p);

let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function stubModule(rel, exportsObj) {
  const file = require.resolve(abs(rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
}

// ---------------------------------------------------------------- JWT secrets
const { verifyJwtWithAnySecret, getJwtSecret } = require(abs('helpers/jwtSecret'));

test('tokens signed with the leaked legacy `secret` are rejected', () => {
  const forged = jwt.sign({ clientID: 'victim', loginType: 'platform_admin' }, process.env.secret);
  assert.throws(() => verifyJwtWithAnySecret(jwt, forged));
});

test('JWT_ACCEPT_LEGACY_SECRET=true re-enables the legacy secret (emergency bridge only)', () => {
  process.env.JWT_ACCEPT_LEGACY_SECRET = 'true';
  try {
    const old = jwt.sign({ clientID: 'c1' }, process.env.secret);
    assert.strictEqual(verifyJwtWithAnySecret(jwt, old).decoded.clientID, 'c1');
  } finally {
    delete process.env.JWT_ACCEPT_LEGACY_SECRET;
  }
});

test('JWT_SECRET signs; ENCRYPTION_KEY and JWT_SECRET_PREVIOUS still verify', () => {
  assert.strictEqual(getJwtSecret(), process.env.JWT_SECRET);
  const a = jwt.sign({ clientID: 'c1' }, process.env.ENCRYPTION_KEY);
  assert.ok(verifyJwtWithAnySecret(jwt, a));
  process.env.JWT_SECRET_PREVIOUS = 'p'.repeat(40);
  try {
    const b = jwt.sign({ clientID: 'c1' }, process.env.JWT_SECRET_PREVIOUS);
    assert.ok(verifyJwtWithAnySecret(jwt, b));
  } finally {
    delete process.env.JWT_SECRET_PREVIOUS;
  }
});

test('algorithm stays pinned to HS256 (alg:none refused)', () => {
  const none = jwt.sign({ clientID: 'c1' }, null, { algorithm: 'none' });
  assert.throws(() => verifyJwtWithAnySecret(jwt, none));
});

test('signing falls back to ENCRYPTION_KEY when JWT_SECRET is missing', () => {
  const saved = process.env.JWT_SECRET;
  delete process.env.JWT_SECRET;
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.strictEqual(getJwtSecret(), process.env.ENCRYPTION_KEY);
  } finally {
    console.warn = warn;
    process.env.JWT_SECRET = saved;
  }
});

// ---------------------------------------------------------------- SSRF guard
const { isPublicIp, assertSafeUrlShape, safeLookup } = require(abs('helpers/safeOutboundUrl'));

test('private, loopback, link-local and metadata addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
    assert.strictEqual(isPublicIp(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '41.0.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
    assert.strictEqual(isPublicIp(ip), true, ip);
  }
});

test('unsafe URL shapes are refused', () => {
  for (const u of ['file:///etc/passwd', 'ftp://x.com/a', 'http://127.0.0.1/a', 'http://169.254.169.254/latest',
    'http://[::1]/a', 'https://user:pw@example.com/a', 'https://example.com:8080/a', 'http://localhost/a',
    'http://api.internal/a', 'not a url', 'http://169.254.169.254/x/public/uploads/signatures/a.png']) {
    assert.throws(() => assertSafeUrlShape(u), /./, u);
  }
  assert.ok(assertSafeUrlShape('https://res.cloudinary.com/demo/image/upload/a.jpg'));
});

test('the socket lookup refuses a hostname that resolves to loopback', async () => {
  await new Promise((resolve, reject) => {
    safeLookup('localhost', {}, (err) => {
      try {
        assert.ok(err, 'expected an error');
        assert.strictEqual(err.code, 'UNSAFE_URL');
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });
});

// ---------------------------------------------------------------- hashed one-time tokens
const { newRawToken, hashToken, tokenLookupValues } = require(abs('helpers/tokenHash'));

test('stored invite/reset tokens are hashed and a stored hash is not a working token', () => {
  const raw = newRawToken();
  const stored = hashToken(raw);
  assert.ok(stored.startsWith('sha256:'));
  assert.ok(tokenLookupValues(raw).includes(stored));
  // someone who read the database tries the stored value as the link token
  assert.strictEqual(tokenLookupValues(stored), null);
  assert.strictEqual(tokenLookupValues(stored.slice(7)).includes(stored), false);
  assert.strictEqual(tokenLookupValues(''), null);
  assert.strictEqual(tokenLookupValues({ $ne: null }), null);
});

// ---------------------------------------------------------------- requireSelfOrAdmin
const sessions = new Map();
let platformAdminIds = new Set();
stubModule('helpers/teamAuth.js', {
  resolveSessionFromToken: async (decoded) => sessions.get(decoded.sid) || null,
});
stubModule('middleware/requireAdmin.js', {
  resolvePlatformAdmin: async (decoded) => (platformAdminIds.has(decoded.sid) ? { clientID: decoded.clientID } : null),
  requireAdmin: (_req, _res, next) => next(),
});
const { requireSelfOrAdmin } = require(abs('middleware/requireSelfOrAdmin'));

async function runSelfOrAdmin(claims, targetClientId) {
  const token = jwt.sign(claims, process.env.JWT_SECRET);
  const req = { headers: { authorization: `Bearer ${token}` }, params: { clientId: targetClientId } };
  const res = fakeRes();
  let nextCalled = false;
  await requireSelfOrAdmin('clientId')(req, res, () => {
    nextCalled = true;
  });
  return { nextCalled, res, req };
}

test('a team member cannot reach another business', async () => {
  sessions.set('m1', { member: { _id: 'm1' }, client: { clientID: 'A' } });
  const r = await runSelfOrAdmin({ clientID: 'A', sid: 'm1', memberId: 'm1' }, 'B');
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
  const own = await runSelfOrAdmin({ clientID: 'A', sid: 'm1', memberId: 'm1' }, 'A');
  assert.strictEqual(own.nextCalled, true);
});

test("a storefront/shopper token of Khana's admin client is not treated as platform admin", async () => {
  // admin client's public storefront token: session exists (isApiToken) but no member, not platform admin
  sessions.set('shop', { member: null, client: { clientID: 'KHANA', role: 'admin' }, isApiToken: true });
  const r = await runSelfOrAdmin({ clientID: 'KHANA', sid: 'shop' }, 'B');
  assert.strictEqual(r.nextCalled, false);
  assert.strictEqual(r.res.statusCode, 403);
});

test('a real platform-admin session may open another business', async () => {
  sessions.set('owner', { member: { _id: 'o' }, client: { clientID: 'KHANA', role: 'admin' }, platformAdmin: true });
  platformAdminIds = new Set(['owner']);
  const r = await runSelfOrAdmin({ clientID: 'KHANA', sid: 'owner', memberId: 'o' }, 'B');
  assert.strictEqual(r.nextCalled, true);
  assert.strictEqual(r.req.isPlatformAdmin, true);
});

// ---------------------------------------------------------------- run
(async () => {
  for (const t of tests) {
    try {
      await t.fn();
      passed += 1;
      console.log(`  ok  ${t.name}`);
    } catch (err) {
      console.error(`  FAIL ${t.name}\n       ${err && err.stack}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed}/${tests.length} passed`);
})();
