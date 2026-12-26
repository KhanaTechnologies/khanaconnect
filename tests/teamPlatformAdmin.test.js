/**
 * Who may open Dashboard -> Team. Real routes/team.js, teamAuth and requireAdmin; only the models are fakes.
 * node tests/teamPlatformAdmin.test.js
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

const clients = {
  KHANA: { clientID: 'KHANA', role: 'admin', companyName: 'Khana', permissions: {} },
  SHOP: { clientID: 'SHOP', role: 'client', companyName: 'Shop', permissions: {} },
};
const row = (id, clientID, orgRole, extra = {}) => ({
  _id: id, clientID, orgRole, status: 'active', email: `${id}@example.test`, permissions: {}, ...extra,
});
const members = [
  row('k-owner', 'KHANA', 'owner'),
  row('k-admin', 'KHANA', 'admin'),
  row('k-manager', 'KHANA', 'manager'),
  row('k-member', 'KHANA', 'member'),
  row('k-viewer', 'KHANA', 'manager', { permissions: { readOnly: true } }),
  row('s-owner', 'SHOP', 'owner'),
];

stubModule('models/client.js', { findOne: async (q) => clients[q.clientID] || null });
stubModule('models/teamMember.js', {
  findById: async (id) => members.find((m) => m._id === String(id)) || null,
  find: (q) => ({ sort: async () => members.filter((m) => m.clientID === q.clientID) }),
});
stubModule('helpers/teamSeats.js', { getTeamSeatUsage: async () => ({ used: 1 }), assertTeamSeatAvailable: async () => {} });
stubModule('services/saas/WhatsAppInboxService.js', { listMyPriorityChats: async () => [], teamCanAssign: async () => false });
stubModule('helpers/dashboardNotices.js', { listVisibleNotices: async () => [], dismissNotice: async () => ({}) });

const app = express();
app.use(express.json());
app.use('/team', require(abs('routes/team')));

function get(url, claims, secret = process.env.JWT_SECRET) {
  const token = jwt.sign(claims, secret);
  return new Promise((resolve, reject) => {
    http.get({ port: server.address().port, path: url, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
}

const platform = (clientID) => ({ clientID, loginType: 'platform_admin' });
const member = (id, clientID, orgRole) => ({ clientID, loginType: 'team', memberId: id, orgRole });

const tests = {
  "Khana's Client ID login can open Team and sees only Khana's members": async () => {
    const list = await get('/team/members', platform('KHANA'));
    assert.strictEqual(list.status, 200);
    assert.ok(list.body.members.length && list.body.members.every((m) => m.clientID === 'KHANA'));
    assert.deepStrictEqual(list.body.assignableRoles, ['admin', 'manager', 'member']);
    assert.strictEqual((await get('/team/me', platform('KHANA'))).body.canManageTeam, true);
  },
  'owner, admin and manager can open Team; member and view-only cannot': async () => {
    for (const [id, role, status] of [
      ['k-owner', 'owner', 200], ['k-admin', 'admin', 200], ['k-manager', 'manager', 200],
      ['k-member', 'member', 403], ['k-viewer', 'manager', 403],
    ]) assert.strictEqual((await get('/team/members', member(id, 'KHANA', role))).status, status, id);
  },
  "a normal client can't use a platform login claim": async () => {
    assert.strictEqual((await get('/team/members', platform('SHOP'))).status, 403);
  },
  "Khana's storefront, shopper, trade buyer and one-purpose tokens stay out": async () => {
    for (const extra of [
      {}, { ...platform('KHANA'), customerID: 'c1' }, { ...platform('KHANA'), buyerId: 'b1' },
      { ...platform('KHANA'), purpose: 'meta_oauth' },
    ]) assert.strictEqual((await get('/team/members', { clientID: 'KHANA', ...extra })).status, 403, JSON.stringify(extra));
  },
  'a platform login signed with the leaked old secret is refused': async () => {
    assert.strictEqual((await get('/team/members', platform('KHANA'), process.env.secret)).status, 401);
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
