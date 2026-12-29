/**
 * Offline checks for the monthly totals Deskmate reads per client: who can make a report key, that a key
 * opens its own client's totals and nothing else, that no customer is named, and that a part that can't
 * be read is reported as missing instead of 0.
 * No database, no network, no Meta: node tests/clientReport.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const abs = (p) => path.join(__dirname, '..', p);
function stubModule(rel, exportsObj) {
  const file = require.resolve(abs(rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
const query = (value) => {
  const q = Promise.resolve(value);
  return Object.assign(q, { lean: () => q, select: () => q, sort: () => q, limit: () => q });
};

const clients = [
  { clientID: 'KHANA', role: 'admin', companyName: 'Khana' },
  { clientID: 'SHOP', role: 'client', companyName: 'A Shop', metaAds: { adAccountId: '123' } },
  { clientID: 'SALON', role: 'client', companyName: 'A Salon', metaAds: {} },
];
stubModule('models/client.js', {
  findOne: (f) => query(clients.find((c) => c.clientID === f.clientID) || null),
  find: () => query(clients),
});

const keys = [];
stubModule('models/ReportKey.js', {
  create: async (d) => {
    const row = { _id: String(keys.length + 1).padStart(24, 'a'), createdAt: new Date(), revokedAt: null, lastUsedAt: null, ...d };
    keys.push(row);
    return row;
  },
  find: () => query(keys),
  findOne: (f) => query(keys.find((k) => k.keyHash === f.keyHash) || null),
  updateOne: async (f, u) => Object.assign(keys.find((k) => k._id === f._id), u.$set),
  findOneAndUpdate: (f, u) => {
    const row = keys.find((k) => k._id === f._id);
    return query(row ? Object.assign(row, u.$set) : null);
  },
});

const asked = { shop: [], site: [], ads: [] };
let broken = {};
stubModule('helpers/valueReport.js', {
  buildValueReport: async (clientID, from, to) => {
    asked.shop.push([clientID, from.toISOString(), to.toISOString()]);
    if (broken.shop) throw new Error('mongodb: secret detail');
    return { orders: { count: 34, revenue: 11900.456 }, bookings: { count: 52 }, recoveredCarts: { count: 2, revenue: 800, remindersSent: 9 }, customerEmail: 'someone@example.com' };
  },
});
stubModule('models/TrackingEvent.js', {
  aggregate: (stages) => {
    asked.site.push(stages[0].$match);
    return { option: async () => (broken.site ? Promise.reject(new Error('too slow')) : [{ visits: 640, pageViews: 1900 }]) };
  },
});
stubModule('services/saas/MetaAdsService.js', {
  getInsights: async (clientID, { month }) => {
    asked.ads.push([clientID, month]);
    if (broken.ads) throw new Error('token EAAB-secret expired');
    const row = { spend: 450.5, reach: 8200, impressions: 15000, clicks: 96, results: 14, resultLabel: 'WhatsApp chats' };
    return { currency: 'ZAR', account: broken.adsEmpty ? null : row, campaigns: [{ name: 'Gel sets', campaignId: '99', ...row }], adAccountId: '123', warnings: ['x'] };
  },
});
const emails = [];
require(abs('helpers/failureEmail.js')).sendErrorEmail = async (m) => {
  emails.push(m);
  return { ok: true };
};
stubModule('helpers/teamAuth.js', {
  resolveSessionFromToken: async (d) => ({
    client: clients.find((c) => c.clientID === d.clientID),
    member: d.memberId ? { _id: d.memberId } : null,
    platformAdmin: d.clientID === 'KHANA' && d.memberId === 'owner',
    isApiToken: !d.memberId,
  }),
});

const authJwt = require(abs('helpers/jwt.js'));
const { monthRange } = require(abs('services/clientReportService.js'));

// The same layers as app.js, in the same order.
const app = express();
app.use(express.json());
app.use('/api/v1', authJwt());
app.use('/api/v1/report-keys', require(abs('routes/reportKeys.js')));
app.use('/api/v1/client-report', require(abs('routes/clientReport.js')));
app.all('/api/v1/orders', (_req, res) => res.json({ secret: 'orders' }));
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ ok: false, message: err.message }));

let base = '';
function call(method, url, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
    const req = http.request(base + url, { method, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, body: JSON.parse(text || '{}') }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
const login = (claims) => jwt.sign(claims, process.env.JWT_SECRET);
const owner = () => login({ clientID: 'KHANA', memberId: 'owner', loginType: 'team' });
const read = (token, month) => call('GET', `/api/v1/client-report?month=${month}`, { token });

const now = new Date();
const monthKey = (back) => {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
let SHOP = '';
let SALON = '';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('only the Khana owner can make, see or switch off report keys', async () => {
  const others = [
    undefined,
    login({ clientID: 'KHANA', memberId: 'staff', loginType: 'team' }),
    login({ clientID: 'KHANA' }), // public storefront token
    login({ clientID: 'SHOP', memberId: 'owner' }),
  ];
  for (const token of others) {
    for (const [m, u, body] of [['GET', ''], ['POST', '', { clientId: 'SHOP' }], ['DELETE', `/${'a'.repeat(24)}`]]) {
      const r = await call(m, `/api/v1/report-keys${u}`, { token, body });
      assert.ok([401, 403].includes(r.status), `${m} ${r.status}`);
    }
  }
  assert.strictEqual(keys.length, 0);
});

test('a key belongs to one client, is shown once and is stored only as a hash', async () => {
  for (const clientId of ['NOBODY', '', { $ne: '' }]) {
    assert.strictEqual((await call('POST', '/api/v1/report-keys', { token: owner(), body: { clientId } })).status, 404);
  }
  const made = await call('POST', '/api/v1/report-keys', { token: owner(), body: { clientId: 'SHOP' } });
  assert.strictEqual(made.status, 201);
  SHOP = made.body.data.token;
  SALON = (await call('POST', '/api/v1/report-keys', { token: owner(), body: { clientId: 'SALON' } })).body.data.token;
  assert.match(SHOP, /^krk_[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(keys).includes(SHOP.slice(4)));
  const list = await call('GET', '/api/v1/report-keys', { token: owner() });
  assert.deepStrictEqual(list.body.data.keys.map((k) => k.companyName), ['A Shop', 'A Salon']);
  assert.ok(!list.text.includes('krk_') && !list.text.includes('sha256'));
});

test('a key reads its own client, and opens nothing else', async () => {
  const last = monthKey(1);
  const r = await read(SHOP, last);
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.headers['cache-control'], 'no-store');
  assert.strictEqual(r.body.data.client, 'A Shop');
  assert.deepStrictEqual(r.body.data.shop, { orders: 34, sales: 11900.46, bookings: 52, recoveredCarts: 2, recoveredSales: 800 });
  assert.deepStrictEqual(r.body.data.site, { visits: 640, pageViews: 1900 });
  assert.strictEqual(r.body.data.ads.campaigns[0].name, 'Gel sets');
  assert.strictEqual(r.body.data.ads.results, 14);
  assert.deepStrictEqual(r.body.data.missing, []);
  assert.strictEqual(asked.site[0].clientID, 'SHOP');
  assert.deepStrictEqual(asked.ads, [['SHOP', last]]);
  assert.ok(!/example\.com|adAccount|campaignId|"123"/.test(r.text), 'totals only');

  await call('GET', `/api/v1/client-report?month=${last}&clientID=SALON&clientId=SALON`, { token: SHOP });
  assert.ok(asked.shop.every(([id]) => id === 'SHOP'), 'the client comes from the key, not from the address');
  for (const [m, u] of [['GET', '/orders'], ['GET', '/report-keys'], ['POST', '/client-report'], ['DELETE', '/client-report'], ['GET', '/client-report/other']]) {
    const x = await call(m, `/api/v1${u}`, { token: SHOP, body: m === 'POST' ? {} : undefined });
    assert.ok([401, 403, 404].includes(x.status), `${m} ${u} ${x.status}`);
  }
});

test('no key, a made-up key, a login, a posting key, an expired and a switched off key are refused', async () => {
  const expired = `krk_${'b'.repeat(64)}`;
  keys.push({ _id: 'x', client_id: 'SHOP', keyHash: require(abs('helpers/tokenHash.js')).hashToken(expired), expiresAt: new Date(Date.now() - 1000) });
  for (const token of ['', 'krk_x', `krk_${'0'.repeat(64)}`, owner(), `kpk_${'0'.repeat(64)}`, expired]) {
    assert.strictEqual((await read(token, monthKey(1))).status, 401);
  }
  const made = await call('POST', '/api/v1/report-keys', { token: owner(), body: { clientId: 'SHOP' } });
  assert.strictEqual((await read(made.body.data.token, monthKey(1))).status, 200);
  assert.strictEqual((await call('DELETE', `/api/v1/report-keys/${made.body.data.id}`, { token: owner() })).status, 200);
  assert.strictEqual((await read(made.body.data.token, monthKey(1))).status, 401);
});

test('asking twice asks Meta once', async () => {
  const before = asked.ads.length;
  await Promise.all([read(SHOP, monthKey(2)), read(SHOP, monthKey(2))]);
  await read(SHOP, monthKey(2));
  assert.strictEqual(asked.ads.length, before + 1);
});

test('a part that fails is missing, not 0, says nothing of why, and is tried again', async () => {
  broken = { ads: true, site: true };
  const r = await read(SHOP, monthKey(3));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.ads, null);
  assert.strictEqual(r.body.data.site, null);
  assert.deepStrictEqual(r.body.data.missing.sort(), ['ads', 'site']);
  assert.strictEqual(r.body.data.shop.orders, 34);
  assert.ok(!/EAAB|expired|slow/.test(r.text));
  broken = { adsEmpty: true };
  assert.deepStrictEqual((await read(SHOP, monthKey(3))).body.data.missing, ['ads']);
  broken = {};
  assert.deepStrictEqual((await read(SHOP, monthKey(3))).body.data.missing, []);
});

test('a client without an ad account has no ads, and that is not an error', async () => {
  const before = asked.ads.length;
  const r = await read(SALON, monthKey(1));
  assert.strictEqual(r.body.data.ads, null);
  assert.deepStrictEqual(r.body.data.missing, []);
  assert.strictEqual(asked.ads.length, before);
});

test('only this month and the 13 before it', async () => {
  for (const month of ['', '2026', '2026-13', '2026-1', '../orders', monthKey(-1), monthKey(14)]) {
    assert.strictEqual((await read(SHOP, encodeURIComponent(month))).status, 400, month);
  }
  assert.strictEqual((await call('GET', '/api/v1/client-report?month[$ne]=1', { token: SHOP })).status, 400);
  const r = (await read(SHOP, monthKey(0))).body.data;
  assert.strictEqual(r.soFar, true);
  assert.ok(new Date(r.to) <= new Date());
  const dec = monthRange('2026-12', new Date('2027-01-05T08:00:00Z'));
  assert.deepStrictEqual([dec.from.toISOString(), dec.to.toISOString(), dec.soFar], ['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', false]);
  assert.strictEqual(emails.length, 0);
});

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const warn = console.warn;
  const warned = [];
  console.warn = (...m) => (String(m[0]).startsWith('[client report]') ? warned.push(m.join(' ')) : warn(...m));
  let passed = 0;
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
  if (warned.some((m) => /EAAB|secret/.test(m))) {
    console.error('  FAIL a log line holds an error text');
    process.exitCode = 1;
  }
  server.close();
  console.log(`\n${passed}/${tests.length} passed`);
})();
