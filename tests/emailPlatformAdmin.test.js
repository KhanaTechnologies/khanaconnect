/**
 * Who may read and send in the Email Center. Real dashboardAuth, teamAuth and requireAdmin; only the models are fakes.
 * node tests/emailPlatformAdmin.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.secret = 'legacy-secret-that-was-in-git-history';
delete process.env.JWT_ACCEPT_LEGACY_SECRET;
delete process.env.JWT_SECRET_PREVIOUS;

const abs = (p) => path.join(__dirname, '..', p);
function stubModule(rel, exportsObj) {
  const file = require.resolve(abs(rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}

const active = { subscription: { status: 'active', paidUntil: new Date(Date.now() + 864e5) } };
const clients = {
  KHANA: { clientID: 'KHANA', role: 'admin', permissions: { email_center: false, products: true }, ...active },
  SHOP: { clientID: 'SHOP', role: 'client', permissions: { email_center: true }, ...active },
  NOMAIL: { clientID: 'NOMAIL', role: 'client', permissions: { email_center: false }, ...active },
};
const row = (id, clientID, permissions) => ({
  _id: id, clientID, orgRole: 'manager', status: 'active', permissions: { dashboard: true, ...permissions },
});
const members = [
  row('s-manager', 'SHOP', {}),
  row('s-viewer', 'SHOP', { readOnly: true }),
  row('n-manager', 'NOMAIL', {}),
];
stubModule('models/client.js', { findOne: async (q) => clients[q.clientID] || null });
stubModule('models/teamMember.js', { findById: async (id) => members.find((m) => m._id === String(id)) || null });

const { createDashboardAuth } = require(abs('helpers/dashboardAuth'));
const app = express();
app.all('/email', createDashboardAuth('email_center'), (req, res) => res.json({ clientId: req.clientId }));
app.all('/newsletter', createDashboardAuth(['email_builder', 'newsletter', 'email_center']), (req, res) => res.json({}));
app.all('/products', createDashboardAuth('products'), (req, res) => res.json({}));

function call(method, url, claims, secret = process.env.JWT_SECRET) {
  const token = jwt.sign(claims, secret);
  return new Promise((resolve, reject) => {
    http.request({ method, port: server.address().port, path: url, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject).end();
  });
}
const status = async (...a) => (await call(...a)).status;
const platform = (clientID) => ({ clientID, loginType: 'platform_admin' });
const member = (memberId, clientID) => ({ clientID, loginType: 'team', memberId });

const tests = {
  "Khana's Client ID login can read and send, for Khana only": async () => {
    for (const url of ['/email', '/newsletter']) {
      for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        assert.strictEqual(await status(method, url, platform('KHANA')), 200, `${method} ${url}`);
      }
    }
    assert.strictEqual((await call('POST', '/email', platform('KHANA'))).body.clientId, 'KHANA');
  },
  "a normal client can't use a platform login claim to send": async () => {
    assert.strictEqual(await status('POST', '/email', platform('SHOP')), 403);
    assert.strictEqual(await status('GET', '/email', platform('NOMAIL')), 403);
  },
  'website, shopper, trade buyer and one-purpose tokens stay out': async () => {
    for (const claims of [
      { clientID: 'KHANA' }, { clientID: 'SHOP' }, { ...platform('KHANA'), customerID: 'c1' },
      { ...platform('KHANA'), buyerId: 'b1' }, { ...platform('KHANA'), purpose: 'meta_oauth' },
    ]) {
      for (const method of ['GET', 'POST']) assert.strictEqual(await status(method, '/email', claims), 403, JSON.stringify(claims));
    }
  },
  'team members keep their own rules': async () => {
    assert.strictEqual(await status('POST', '/email', member('s-manager', 'SHOP')), 200);
    assert.strictEqual(await status('GET', '/email', member('s-viewer', 'SHOP')), 200);
    assert.strictEqual(await status('POST', '/email', member('s-viewer', 'SHOP')), 403);
    assert.strictEqual(await status('GET', '/email', member('n-manager', 'NOMAIL')), 403);
  },
  'other modules are unchanged for the Client ID login: read only': async () => {
    assert.strictEqual(await status('GET', '/products', platform('KHANA')), 200);
    assert.strictEqual(await status('POST', '/products', platform('KHANA')), 403);
  },
  'a platform login signed with the leaked old secret is refused': async () => {
    assert.strictEqual(await status('GET', '/email', platform('KHANA'), process.env.secret), 403);
  },
};

const server = app.listen(0, '127.0.0.1', async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL  ${name}\n`, err.message);
    }
  }
  server.close();
  process.exit(failed ? 1 : 0);
});
