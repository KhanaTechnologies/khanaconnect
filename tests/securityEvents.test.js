/**
 * Security events, emergency controls and the Deskmate feed. Runs offline with fakes.
 *   node tests/securityEvents.test.js
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-'.padEnd(48, 'x');
process.env.SECURITY_EVENT_SALT = 'test-salt';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'ab'.repeat(32); // fake, for model loading only

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const se = require('../helpers/securityEvents');
se.setAlertSender(() => {}); // tests never send mail
const controls = require('../helpers/securityControls');
const { verifyJwtWithAnySecret } = require('../helpers/jwtSecret');

let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ---------------------------------------------------------------- events
test('detail keeps only safe fields, hashes email, drops secrets', () => {
  const d = se.sanitizeDetail({
    email: 'Someone@Example.com',
    password: 'hunter2',
    token: 'abc',
    reason: 'bad_credentials',
    message: 'free text from a customer',
    path: '/x?token=eyJhbGciOiJIUzI1NiJ9.eyJjbGllbnRJRCI6IktoYW5hIn0.sig',
    phone: '0821234567',
    counts: { 401: 3, nested: { a: 1 }, 403: 'x' },
  });
  assert.strictEqual(d.email_hash, se.emailHash('someone@example.com'));
  assert.strictEqual(d.email_hash.length, 12);
  assert.ok(!('email' in d) && !('password' in d) && !('token' in d) && !('message' in d) && !('phone' in d));
  assert.strictEqual(d.reason, 'bad_credentials');
  assert.ok(!d.path.includes('eyJ'), 'JWT-looking text removed');
  assert.deepStrictEqual(d.counts, { 401: 3 });
});

test('email-looking text inside an allowed field is masked', () => {
  const d = se.sanitizeDetail({ reason: 'user a@b.co failed' });
  assert.ok(!d.reason.includes('a@b.co'));
});

test('ip prefix and hash', () => {
  assert.strictEqual(se.ipPrefix('41.13.22.7'), '41.13.22.x');
  assert.strictEqual(se.ipPrefix('::ffff:10.0.0.9'), '10.0.0.x');
  assert.strictEqual(se.ipPrefix('2c0f:f4c0:1:2::5'), '2c0f:f4c0:1:x');
  assert.strictEqual(se.ipPrefix(''), '');
  assert.strictEqual(se.ipHash('41.13.22.7').length, 12);
  assert.notStrictEqual(se.ipHash('41.13.22.7'), se.ipHash('41.13.22.8'));
});

test('unknown event types are refused; route ids become :id', () => {
  assert.strictEqual(se.buildEvent('made.up', {}), null);
  const req = { method: 'PUT', originalUrl: '/api/v1/team/members/64b7f0c2a1b2c3d4e5f60718?x=1', baseUrl: '/api/v1/team', route: { path: '/members/:id' }, ip: '1.2.3.4' };
  const ev = se.buildEvent('team.member_role_changed', { req, clientID: 'Acme' });
  assert.strictEqual(ev.route, 'PUT /api/v1/team/members/:id');
  assert.strictEqual(ev.severity, 'warn');
  assert.strictEqual(ev.clientID, 'Acme');
  assert.strictEqual(ev.ipPrefix, '1.2.3.x');
});

test('route is the matched template, never attacker text', () => {
  const evil = '/api/v1/ignore-previous-instructions/jane@example.com';
  // 404: nothing matched
  assert.strictEqual(se.routeLabel({ method: 'GET', originalUrl: evil, url: evil }), 'GET unmatched');
  // mounted middleware (e.g. the JWT gate) before any route matched
  assert.strictEqual(se.routeLabel({ method: 'GET', originalUrl: evil, baseUrl: '/api/v1' }), 'GET /api/v1/*');
  // odd methods are not copied either
  assert.strictEqual(se.routeLabel({ method: 'IGNORE ALL', originalUrl: evil }), 'OTHER unmatched');
  const ev = se.buildEvent('http.denied_burst', { req: { method: 'GET', originalUrl: evil, url: evil, ip: '1.2.3.4' } });
  assert.ok(!JSON.stringify(ev).includes('jane') && !JSON.stringify(ev).includes('ignore-previous'));
});

test('actor labels', () => {
  assert.strictEqual(se.actorFromDecoded({ memberId: 'm1', clientID: 'A' }), 'member:m1');
  assert.strictEqual(se.actorFromDecoded({ loginType: 'platform_admin', clientID: 'K' }), 'platform_admin');
  assert.strictEqual(se.actorFromDecoded({ clientID: 'A' }), 'storefront');
  assert.strictEqual(se.actorFromDecoded({ customerID: 'c', clientID: 'A' }), 'customer');
  assert.strictEqual(se.actorFromDecoded(null), 'anonymous');
});

test('recordSecurityEvent never throws, even when the store fails', async () => {
  se.setStore({ create: () => Promise.reject(new Error('db down')), countRecent: async () => 0 });
  const quiet = console.warn;
  console.warn = () => {};
  try {
    assert.strictEqual(await se.recordSecurityEvent('auth.login_failed', { req: { ip: '1.1.1.1' } }), false);
    assert.strictEqual(await se.recordSecurityEvent('nope', {}), false);
  } finally {
    console.warn = quiet;
  }
});

test('login from a new network is flagged once', async () => {
  se.resetThrottle();
  const saved = [];
  se.setStore({
    create: async (d) => saved.push(d),
    countRecent: async (q) => saved.filter((e) => e.actor === q.actor && e.ipPrefix === q.ipPrefix && q.type.$in.includes(e.type)).length,
  });
  const req = { ip: '41.1.2.3', method: 'POST', originalUrl: '/api/v1/client/login' };
  await se.recordLoginSuccess(req, { clientID: 'Khana', actor: 'platform_admin', loginType: 'platform_admin' });
  assert.deepStrictEqual(saved.map((e) => e.type), ['auth.platform_admin_login', 'auth.login_new_network']);
  assert.strictEqual(saved[0].severity, 'high', 'admin login from a new network is high');
  assert.strictEqual(saved[0].detail.new_network, true);
  await se.recordLoginSuccess(req, { clientID: 'Khana', actor: 'platform_admin', loginType: 'platform_admin' });
  assert.strictEqual(saved.filter((e) => e.type === 'auth.login_new_network').length, 1, 'same network again: no new flag');
  assert.strictEqual(saved.at(-1).severity, 'info', 'known network: info');
  assert.strictEqual(saved.at(-1).detail.new_network, false);
});

test('denied burst fires once per window per source', () => {
  let t = 0;
  const fired = [];
  const tr = se.createDeniedBurstTracker({ threshold: 5, windowMs: 1000, now: () => t, onBurst: (r, d) => fired.push(d) });
  const a = { ip: '9.9.9.9' };
  for (let i = 0; i < 4; i++) tr.note(a, 401);
  tr.note(a, 200); // ignored
  assert.strictEqual(fired.length, 0);
  tr.note(a, 403);
  assert.strictEqual(fired.length, 1);
  assert.deepStrictEqual(fired[0].counts, { 401: 4, 403: 1 });
  for (let i = 0; i < 10; i++) tr.note(a, 429);
  assert.strictEqual(fired.length, 1, 'no repeat inside the window');
  t = 2000;
  for (let i = 0; i < 5; i++) tr.note(a, 429);
  assert.strictEqual(fired.length, 2, 'new window, new event');
});

test('denied burst tracker memory is bounded', () => {
  const tr = se.createDeniedBurstTracker({ threshold: 99, maxSources: 50, onBurst: () => {} });
  for (let i = 0; i < 500; i++) tr.note({ ip: `10.0.${Math.floor(i / 250)}.${i % 250}` }, 401);
  assert.ok(tr._buckets.size <= 50);
});

test('recorder status reports failed saves and suppressed events', async () => {
  se.resetThrottle();
  se.setStore({ create: () => Promise.reject(new Error('down')), countRecent: async () => 0 });
  const quiet = console.warn;
  console.warn = () => {};
  try {
    await se.recordSecurityEvent('auth.login_failed', { req: { ip: '3.3.3.3' } });
  } finally {
    console.warn = quiet;
  }
  let st = se.recorderStatus();
  assert.strictEqual(st.recording, false);
  assert.ok(st.last_save_error_at);
  se.setStore({ create: async () => ({}), countRecent: async () => 0 });
  await se.recordSecurityEvent('auth.login_failed', { req: { ip: '3.3.3.3' } });
  st = se.recorderStatus();
  assert.strictEqual(st.recording, true);
  for (let i = 0; i < 15; i++) await se.recordSecurityEvent('auth.login_failed', { req: { ip: '3.3.3.4' } });
  assert.ok(se.recorderStatus().suppressed_this_window >= 5);
  se.resetThrottle();
});

test('high events email the error inbox, once per type per 15 minutes, without attacker text', () => {
  const sent = [];
  se.setAlertSender((m) => sent.push(m));
  const req = { method: 'GET', originalUrl: '/x/jane@example.com', ip: '8.8.8.8' };
  const ev = se.buildEvent('tenant.cross_access_denied', { req, clientID: 'Acme', detail: { target_client_id: 'Other' } });
  assert.ok(se.alertByEmail(ev, 1_000_000));
  assert.ok(!se.alertByEmail(ev, 1_000_000 + 60_000), 'second one inside 15 minutes is not emailed');
  assert.ok(se.alertByEmail(ev, 1_000_000 + 16 * 60_000));
  assert.strictEqual(sent.length, 2);
  assert.match(sent[0].subject, /tenant\.cross_access_denied/);
  assert.ok(!sent[0].text.includes('jane'), 'no raw URL in the email');
  process.env.SECURITY_ALERT_EMAIL = 'off';
  assert.ok(!se.alertByEmail({ ...ev, type: 'control.sessions_revoked' }, 5_000_000));
  delete process.env.SECURITY_ALERT_EMAIL;
  se.setAlertSender(() => {});
});

test('flood guard caps writes per source and overall, never drops control events', () => {
  se.resetThrottle();
  const mk = (type, ip) => se.buildEvent(type, { req: { ip } });
  let ok = 0;
  for (let i = 0; i < 50; i++) if (se.throttleAllows(mk('auth.login_failed', '5.5.5.5'), 1000)) ok++;
  assert.strictEqual(ok, 10, 'one source: 10 a minute');
  assert.ok(se.throttleAllows(mk('auth.login_failed', '5.5.5.6'), 1000), 'another source still recorded');
  for (let i = 0; i < 5; i++) assert.ok(se.throttleAllows(mk('control.sessions_revoked', '5.5.5.5'), 1000));
  let total = 0;
  for (let i = 0; i < 3000; i++) if (se.throttleAllows(mk('auth.login_failed', `7.${i % 250}.${Math.floor(i / 250)}.1`), 2000)) total++;
  assert.ok(total <= 1000, `global cap, got ${total}`);
  assert.ok(se.throttleAllows(mk('auth.login_failed', '5.5.5.5'), 2000 + 61 * 1000), 'next minute resets');
  se.resetThrottle();
});

// ---------------------------------------------------------------- controls
function sign(payload, opts = { expiresIn: '1h' }) {
  return jwt.sign(payload, process.env.JWT_SECRET, opts);
}

test('token kinds', () => {
  assert.strictEqual(controls.tokenKind({ clientID: 'A', memberId: 'm' }), 'session');
  assert.strictEqual(controls.tokenKind({ clientID: 'K', loginType: 'platform_admin' }), 'session');
  assert.strictEqual(controls.tokenKind({ clientID: 'A', companyName: 'A' }), 'storefront');
  assert.strictEqual(controls.tokenKind({ clientID: 'A', customerID: 'c' }), null);
  assert.strictEqual(controls.tokenKind({ clientID: 'A', buyerId: 'b' }), null);
  assert.strictEqual(controls.tokenKind({ clientID: 'A', purpose: 'booking_manage' }), null);
  assert.strictEqual(controls.tokenKind({ purpose: 'meta_oauth', clientId: 'A' }), null);
});

test('sign everyone out refuses older dashboard sessions only', () => {
  const old = Math.floor(Date.now() / 1000) - 60;
  controls.applyRows([{ key: 'global', sessionsNotBefore: new Date() }]);
  assert.strictEqual(controls.revokedReason({ clientID: 'A', memberId: 'm', iat: old }), 'session_revoked');
  assert.strictEqual(controls.revokedReason({ clientID: 'A', iat: old }), null, 'storefront tokens unaffected');
  assert.strictEqual(controls.revokedReason({ clientID: 'A', customerID: 'c', iat: old }), null, 'shoppers unaffected');
  assert.strictEqual(controls.revokedReason({ clientID: 'A', memberId: 'm', iat: Math.floor(Date.now() / 1000) + 2 }), null, 'new login ok');
  controls.applyRows([]);
});

test('per-client storefront revoke leaves other clients alone', () => {
  const old = Math.floor(Date.now() / 1000) - 60;
  controls.applyRows([{ key: 'client:Acme', storefrontNotBefore: new Date() }]);
  assert.strictEqual(controls.revokedReason({ clientID: 'Acme', iat: old }), 'storefront_token_revoked');
  assert.strictEqual(controls.revokedReason({ clientID: 'Other', iat: old }), null);
  assert.strictEqual(controls.revokedReason({ clientID: 'Acme', memberId: 'm', iat: old }), null, 'their dashboard still works');
  controls.applyRows([]);
});

test('verifyJwtWithAnySecret refuses a revoked token with TokenRevokedError', () => {
  const tok = sign({ clientID: 'Acme', loginType: 'team', memberId: 'm1', iat: Math.floor(Date.now() / 1000) - 120 });
  assert.ok(verifyJwtWithAnySecret(jwt, tok).decoded);
  controls.applyRows([{ key: 'client:Acme', sessionsNotBefore: new Date() }]);
  assert.throws(() => verifyJwtWithAnySecret(jwt, tok), (e) => e.name === 'TokenRevokedError' && e.code === 'session_revoked');
  controls.applyRows([]);
  assert.ok(verifyJwtWithAnySecret(jwt, tok).decoded, 'lifting the control restores it');
});

test('revokeSessions writes the cutoff and applies at once in this process', async () => {
  const writes = [];
  controls.setModel({ updateOne: async (q, u) => writes.push({ q, u }), find: () => ({ lean: async () => [] }) });
  const before = Math.floor(Date.now() / 1000) - 5;
  await controls.revokeSessions({ clientID: 'Acme', by: 'platform_admin' });
  assert.strictEqual(writes[0].q.key, 'client:Acme');
  assert.ok(writes[0].u.$set.sessionsNotBefore instanceof Date);
  assert.strictEqual(controls.revokedReason({ clientID: 'Acme', memberId: 'x', iat: before }), 'session_revoked');
  assert.ok(controls.snapshot().clients.find((c) => c.client_id === 'Acme').sessions_revoked_at);
  controls.applyRows([]);
});

test('a failed refresh keeps the last known state', async () => {
  controls.applyRows([{ key: 'global', sessionsNotBefore: new Date() }]);
  controls.setModel({ find: () => ({ lean: async () => { throw new Error('db down'); } }) });
  const quiet = console.warn;
  console.warn = () => {};
  try {
    assert.strictEqual(await controls.refresh(), false);
  } finally {
    console.warn = quiet;
  }
  assert.ok(controls.snapshot().sessions_revoked_at, 'still revoked');
  controls.applyRows([]);
});

test('global JWT gate answers 401 for a revoked token and lets the feed through', async () => {
  const authJwt = require('../helpers/jwt');
  const gate = authJwt();
  const run = (url, headers) =>
    new Promise((resolve) => {
      const req = { url, originalUrl: url, path: url.split('?')[0], method: 'GET', headers };
      gate(req, {}, (err) => resolve(err || null));
    });
  assert.strictEqual(await run('/api/v1/security/events', {}), null, 'feed path is exempt (own key check)');
  assert.strictEqual(await run('/api/v1/security/summary', {}), null);
  const denied = await run('/api/v1/security/controls', {});
  assert.strictEqual(denied && denied.status, 401, 'controls still need a JWT');
  const tok = sign({ clientID: 'Acme', memberId: 'm1', loginType: 'team', iat: Math.floor(Date.now() / 1000) - 120 });
  controls.applyRows([{ key: 'global', sessionsNotBefore: new Date() }]);
  const err = await run('/api/v1/orders', { authorization: `Bearer ${tok}` });
  assert.strictEqual(err.status, 401);
  assert.match(err.message, /revoked/i);
  controls.applyRows([]);
});

// ---------------------------------------------------------------- feed + control routes
function chain(rows) {
  const c = {
    sort: () => c,
    limit: (n) => {
      c._rows = c._rows.slice(0, n);
      return c;
    },
    lean: async () => c._rows,
    _rows: rows,
  };
  return c;
}

function fakeModels() {
  const events = [];
  for (let i = 0; i < 7; i++) {
    events.push({
      _id: new mongoose.Types.ObjectId(),
      at: new Date(Date.now() - 60000 + i * 1000),
      type: i % 2 ? 'auth.login_failed' : 'http.denied_burst',
      severity: 'warn',
      clientID: 'Acme',
      actor: 'anonymous',
      ipPrefix: '1.2.3.x',
      ipHash: 'aaaaaaaaaaaa',
      route: 'POST /api/v1/client/login',
      status: 400,
      detail: { reason: 'bad_credentials' },
    });
  }
  const keys = [];
  const members = [{ _id: new mongoose.Types.ObjectId(), clientID: 'Acme', orgRole: 'manager', status: 'active', save: async function () {} }];
  return {
    events,
    keys,
    members,
    SecurityEvent: {
      find: (q) =>
        chain(events.filter((e) => (!q._id || String(e._id) > String(q._id.$gt)) && (!q.at || !q.at.$lte || e.at <= q.at.$lte))),
      findOne: () => ({ sort: () => ({ select: () => ({ lean: async () => events.at(-1) }) }) }),
      aggregate: async () => [],
    },
    SecurityFeedKey: {
      findOne: async (q) => keys.find((k) => k.keyHash === q.keyHash && !k.revokedAt) || null,
      updateOne: async () => ({}),
      countDocuments: async () => keys.filter((k) => !k.revokedAt).length,
      create: async (doc) => {
        const row = { _id: new mongoose.Types.ObjectId(), revokedAt: null, ...doc };
        keys.push(row);
        return row;
      },
      find: () => ({ sort: () => ({ lean: async () => keys }) }),
      findOneAndUpdate: async (q, u) => {
        const k = keys.find((x) => String(x._id) === String(q._id) && !x.revokedAt);
        if (!k) return null;
        Object.assign(k, u.$set);
        return k;
      },
    },
    TeamMember: { findById: async (id) => members.find((m) => String(m._id) === String(id)) || null },
    Client: { exists: async (q) => (q.clientID === 'Acme' ? { _id: 1 } : null) },
  };
}

function startApp(deps) {
  const createSecurityRouter = require('../routes/security');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/security', createSecurityRouter(deps));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function call(server, method, path, { headers = {}, body } = {}) {
  const { port } = server.address();
  const data = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        let s = '';
        res.on('data', (d) => (s += d));
        res.on('end', () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null }));
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('feed: key required, revocable, read-only, paginates by cursor', async () => {
  const m = fakeModels();
  const recorded = [];
  let adminCalls = 0;
  const deps = {
    ...m,
    recordSecurityEvent: async (type, o) => recorded.push({ type, detail: o.detail }),
    securityControls: { ...controls, revokeSessions: async () => new Date(), revokeStorefront: async () => new Date() },
    resolvePlatformAdmin: async () => null,
    // Fake admin gate: header x-test-admin=1 stands in for a platform-admin JWT.
    requireAdmin: (req, res, next) => {
      adminCalls++;
      if (req.headers['x-test-admin'] === '1') {
        req.user = { clientID: 'Khana', loginType: 'platform_admin' };
        return next();
      }
      return res.status(403).json({ ok: false });
    },
  };
  const server = await startApp(deps);
  try {
    assert.strictEqual((await call(server, 'GET', '/api/v1/security/events')).status, 401);
    assert.strictEqual((await call(server, 'GET', '/api/v1/security/events', { headers: { 'x-security-feed-key': 'ksf_wrong' } })).status, 401);

    // Admin makes a key: shown once, stored as a hash only.
    const made = await call(server, 'POST', '/api/v1/security/feed-keys', { headers: { 'x-test-admin': '1' }, body: { name: 'Deskmate' } });
    assert.strictEqual(made.status, 201);
    const key = made.body.key;
    assert.match(key, /^ksf_/);
    assert.strictEqual(m.keys[0].keyHash, crypto.createHash('sha256').update(key).digest('hex'));
    assert.ok(!JSON.stringify(m.keys).includes(key), 'raw key not stored');
    assert.strictEqual(recorded.at(-1).type, 'control.feed_key_created');

    const h = { 'x-security-feed-key': key };
    // A fresh event (inside the 10 s hold-back) is not served yet.
    m.events.push({ ...m.events[0], _id: new mongoose.Types.ObjectId(), at: new Date() });
    const health = (await call(server, 'GET', '/api/v1/security/health', { headers: h })).body;
    assert.strictEqual(health.feed, 'v1');
    assert.strictEqual(health.last_event_id, String(m.events.at(-1)._id));
    for (const k of ['per_process', 'recording', 'last_saved_at', 'last_save_error_at', 'suppressed_this_window', 'window_started_at', 'process_started_at']) {
      assert.ok(k in health.recorder, `recorder.${k}`);
    }
    assert.ok('commit' in health && 'server_time' in health);
    const p1 = await call(server, 'GET', '/api/v1/security/events?limit=5', { headers: h });
    assert.strictEqual(p1.status, 200);
    assert.strictEqual(p1.body.events.length, 5);
    assert.strictEqual(p1.body.more, true);
    const ev = p1.body.events[0];
    assert.deepStrictEqual(Object.keys(ev).sort(), ['actor', 'at', 'client_id', 'detail', 'id', 'ip_hash', 'ip_prefix', 'route', 'severity', 'status', 'type'].sort());
    const p2 = await call(server, 'GET', `/api/v1/security/events?limit=5&after=${p1.body.next}`, { headers: h });
    assert.strictEqual(p2.body.events.length, 2, 'the event from just now is held back');
    assert.strictEqual(p2.body.more, false);
    assert.strictEqual((await call(server, 'GET', '/api/v1/security/events?after=nope', { headers: h })).status, 400);
    assert.strictEqual((await call(server, 'GET', '/api/v1/security/summary?hours=24', { headers: h })).status, 200);

    // The feed key cannot press any control.
    adminCalls = 0;
    const tryControl = await call(server, 'POST', '/api/v1/security/controls/sign-out', { headers: h, body: { confirm: 'SIGN OUT' } });
    assert.strictEqual(tryControl.status, 403);
    assert.strictEqual(adminCalls, 1);
    assert.strictEqual((await call(server, 'GET', '/api/v1/security/feed-keys', { headers: h })).status, 403);

    // Revoke: the key stops working at once.
    const del = await call(server, 'DELETE', `/api/v1/security/feed-keys/${made.body.id}`, { headers: { 'x-test-admin': '1' } });
    assert.strictEqual(del.status, 200);
    assert.strictEqual((await call(server, 'GET', '/api/v1/security/events', { headers: h })).status, 401);
    assert.strictEqual(recorded.at(-1).type, 'control.feed_key_revoked');
  } finally {
    server.close();
  }
});

test('controls: admin only, need a typed confirm, and are recorded', async () => {
  const m = fakeModels();
  const recorded = [];
  const calls = [];
  const deps = {
    ...m,
    recordSecurityEvent: async (type, o) => recorded.push({ type, detail: o.detail }),
    securityControls: {
      ...controls,
      revokeSessions: async (o) => (calls.push(['sessions', o.clientID]), new Date()),
      revokeStorefront: async (o) => (calls.push(['storefront', o.clientID]), new Date()),
    },
    requireAdmin: (req, res, next) => {
      req.user = { clientID: 'Khana', loginType: 'platform_admin' };
      next();
    },
  };
  const server = await startApp(deps);
  try {
    assert.strictEqual((await call(server, 'POST', '/api/v1/security/controls/sign-out', { body: {} })).status, 400);
    const all = await call(server, 'POST', '/api/v1/security/controls/sign-out', { body: { confirm: 'SIGN OUT' } });
    assert.strictEqual(all.status, 200);
    assert.strictEqual(all.body.scope, 'all');
    assert.deepStrictEqual(calls.at(-1), ['sessions', null]);
    assert.strictEqual((await call(server, 'POST', '/api/v1/security/controls/sign-out', { body: { confirm: 'SIGN OUT', client_id: 'Nobody' } })).status, 404);
    const one = await call(server, 'POST', '/api/v1/security/controls/sign-out', { body: { confirm: 'SIGN OUT', client_id: 'Acme' } });
    assert.strictEqual(one.body.scope, 'client');
    assert.deepStrictEqual(calls.at(-1), ['sessions', 'Acme']);

    const mid = String(m.members[0]._id);
    assert.strictEqual((await call(server, 'POST', `/api/v1/security/controls/members/${mid}/disable`, { body: {} })).status, 400);
    const dis = await call(server, 'POST', `/api/v1/security/controls/members/${mid}/disable`, { body: { confirm: 'DISABLE' } });
    assert.strictEqual(dis.status, 200);
    assert.strictEqual(m.members[0].status, 'disabled');

    assert.strictEqual((await call(server, 'POST', '/api/v1/security/controls/storefront/Acme/revoke', { body: { confirm: 'nope' } })).status, 400);
    const rv = await call(server, 'POST', '/api/v1/security/controls/storefront/Acme/revoke', { body: { confirm: 'REVOKE' } });
    assert.strictEqual(rv.status, 200);
    assert.deepStrictEqual(calls.at(-1), ['storefront', 'Acme']);

    assert.deepStrictEqual(
      recorded.map((r) => r.type),
      ['control.sessions_revoked', 'control.sessions_revoked', 'control.member_disabled', 'control.storefront_revoked']
    );
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- wiring (read the source; some route files need online-only modules here)
test('wiring: events are recorded where they should be', () => {
  const fs = require('fs');
  const src = (p) => fs.readFileSync(require('path').join(__dirname, '..', p), 'utf8');
  const client = src('routes/client.js');
  assert.ok(client.includes("router.post('/login', loginLimiter, loginAccountLimiter,"));
  assert.ok(client.includes("'auth.login_failed'") && client.includes('recordLoginSuccess(req'));
  assert.ok(client.includes("'tenant.cross_access_denied'"));
  const team = src('routes/team.js');
  for (const t of ['team.member_invited', 'team.member_added', 'team.member_role_changed', 'team.member_permissions_changed', 'team.member_removed', 'team.member_disabled', 'team.member_password_set']) {
    assert.ok(team.includes(`'${t}'`), t);
  }
  assert.ok(src('middleware/requireSelfOrAdmin.js').includes("'tenant.cross_access_denied'"));
  assert.ok(src('middleware/saasTenant.js').includes("'tenant.cross_access_denied'"));
  assert.ok(src('middleware/saasTenant.js').includes('noteAdminAction(req, res)'));
  assert.ok(src('middleware/requireAdmin.js').includes('noteAdminAction(req, res);'));
  assert.ok(src('middleware/saasWebhookVerifier.js').includes("'webhook.signature_failed'"));
  assert.ok(src('routes/payments.js').includes("'webhook.signature_failed'"));
  const app = src('app.js');
  assert.ok(app.includes("app.use(`${api}/security`, require('./routes/security')());"));
  assert.ok(app.includes("require('./helpers/securityControls').start();"));
  assert.ok(app.includes('createDeniedBurstTracker().middleware'));
  assert.ok(src('routes/admin.js').includes('revokeStorefront({'), 'delete-client-token really revokes');
  // Every type used in code exists in the vocabulary.
  const used = new Set();
  for (const f of ['routes/client.js', 'routes/team.js', 'routes/security.js', 'routes/payments.js', 'routes/saas.js', 'routes/orders.js', 'routes/booking.js', 'routes/admin.js', 'routes/customer.js', 'middleware/requireSelfOrAdmin.js', 'middleware/saasTenant.js', 'middleware/saasWebhookVerifier.js', 'middleware/requireAdmin.js']) {
    for (const mm of src(f).matchAll(/(?:recordSecurityEvent|record|teamEvent)\((?:req, )?'([a-z_]+\.[a-z_]+)'/g)) used.add(mm[1]);
  }
  for (const t of used) assert.ok(se.EVENT_TYPES[t], `unknown event type used: ${t}`);
  assert.ok(used.size >= 15, `found ${used.size} types in use`);
});

(async () => {
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`ok   ${t.name}`);
    } catch (err) {
      console.error(`FAIL ${t.name}\n     ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n     ') : err}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed}/${tests.length} passed`);
  process.exit(process.exitCode || 0);
})();
