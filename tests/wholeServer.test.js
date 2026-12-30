/**
 * Starts the real server with two made-up shops and checks, over HTTP, who may see and change what,
 * that people are found by email without reading the whole shop, and that reports stay correct and
 * do not need more reads when a shop grows. No database, email or outside calls: all fakes.
 *
 *   node tests/wholeServer.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const T = require('./support/testApi');

const say = console.log;
for (const name of ['log', 'warn', 'error', 'info']) console[name] = () => {};
process.stdout.write = ((write) => (text, ...rest) => (/^\d+\.\d+\.\d+\.\d+ - /.test(text) ? true : write.call(process.stdout, text, ...rest)))(process.stdout.write);

const { tokens, id } = T;
let api;
let M;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const login = (email, password = T.PASSWORD, clientID = 'SHOP_A') => api.call('POST', '/client/login', { body: { clientID, email, password } });
const shopperLogin = (emailAddress, password = T.PASSWORD) => api.call('POST', '/customer/login', { token: tokens.storefront(), body: { emailAddress, password } });
const register = (emailAddress, more = {}) =>
  api.call('POST', '/customer/registration', { token: tokens.storefront(), body: { customerFirstName: 'New', customerLastName: 'Person', emailAddress, password: 'secret1', ...more } });
const raw = (Model, _id) => T.mongo.docs(Model).find((d) => String(d._id) === String(_id));

// ------------------------------------------------------------ finding people by email
test('records from before the fingerprint are found, and the next search reads one record', async () => {
  assert.strictEqual((await shopperLogin('Shopper7@Example.com')).status, 200);
  const again = await shopperLogin('shopper9@example.com');
  assert.strictEqual(again.status, 200);
  assert(again.reads.docs <= 3, `read ${again.reads.docs} records`);
  assert.strictEqual((await login('WORKER@example.com')).status, 200);
});
test('a wrong password and an unknown address are refused in the same words', async () => {
  const wrong = await shopperLogin('shopper7@example.com', 'nope');
  const unknown = await shopperLogin('nobody@example.com');
  assert.deepStrictEqual([wrong.status, wrong.json], [unknown.status, unknown.json]);
  assert.strictEqual(wrong.status, 401);
});
test('an address can be used once per shop', async () => {
  assert.strictEqual((await register('shopper2@example.com')).status, 409);
  assert.strictEqual((await register('fresh@example.com')).status, 201);
  assert.strictEqual((await register('FRESH@example.com')).status, 409);
});
test('after a change of address only the new one works', async () => {
  const change = await api.call('PUT', `/customer/${id(1003)}`, { token: tokens.shopper(3), body: { emailAddress: 'moved@example.com' } });
  assert.strictEqual(change.status, 200);
  assert.strictEqual((await shopperLogin('moved@example.com')).status, 200);
  assert.strictEqual((await shopperLogin('shopper3@example.com')).status, 401);
  assert.strictEqual((await register('shopper3@example.com')).status, 201, 'the old address is free again');
});
test('the fingerprint never leaves the server', async () => {
  await shopperLogin('shopper1@example.com');
  assert(raw(M.Customer, id(1001)).emailHash, 'it is stored');
  for (const url of ['/customer', `/customer/${id(1001)}`, '/team/members']) {
    const answer = await api.call('GET', url, { token: tokens.owner() });
    assert.strictEqual(answer.status, 200, url);
    assert(!/emailHash|passwordHash/.test(answer.text), url);
  }
});

// ------------------------------------------------------------ who may change what
test('nobody can move a record to another shop or make themself more than they are', async () => {
  const owner = { token: tokens.owner() };
  await api.call('PUT', `/campaigns/${id(500)}`, { ...owner, body: { name: 'Mine', clientId: 'SHOP_B', client_id: 'SHOP_B' } });
  assert.deepStrictEqual([raw(M.Campaign, id(500)).name, raw(M.Campaign, id(500)).clientId], ['Mine', 'SHOP_A']);
  await api.call('PUT', `/revenue/bundles/${id(600)}`, { ...owner, body: { name: 'Mine', clientID: 'SHOP_B' } });
  assert.deepStrictEqual([raw(M.ProductBundle, id(600)).name, raw(M.ProductBundle, id(600)).clientID], ['Mine', 'SHOP_A']);

  await api.call('PUT', '/client/SHOP_A', { ...owner, body: { companyName: 'Renamed', role: 'admin', clientID: 'KHANA', 'subscription.plan': 'pro', subscription: { plan: 'pro' }, permissions: {} } });
  const shop = raw(M.Client, id(1));
  assert.deepStrictEqual([shop.companyName, shop.role, shop.clientID, shop.subscription.plan], ['Renamed', 'client', 'SHOP_A', 'growth']);
  assert.strictEqual(shop.permissions.orders, true);

  const before = raw(M.Customer, id(1002));
  await api.call('PUT', `/customer/${id(1002)}`, { token: tokens.shopper(2), body: { customerFirstName: 'Ann', passwordHash: 'x', isVerified: false, totalSpent: 1e6, clientID: 'SHOP_B' } });
  const after = raw(M.Customer, id(1002));
  assert.strictEqual(after.customerFirstName, 'Ann');
  for (const field of ['passwordHash', 'isVerified', 'totalSpent', 'clientID']) assert.strictEqual(after[field], before[field], field);
});
test('a shop, its shoppers and its team stay out of what is not theirs', async () => {
  for (const [method, url, token] of [
    ['GET', `/customer/${id(1002)}`, tokens.shopper(1)],
    ['PUT', `/customer/${id(1002)}`, tokens.shopper(1)],
    ['GET', '/customer', tokens.shopper(1)],
    ['PUT', '/client/SHOP_A', tokens.otherOwner()],
    ['PUT', '/client/SHOP_A', tokens.viewer()],
    ['GET', '/client/SHOP_A/ad-integrations', tokens.otherOwner()],
    ['GET', '/admin/clients', tokens.owner()],
    ['PUT', `/admin/clients/${id(1)}`, tokens.owner()],
    ['PUT', `/campaigns/${id(500)}`, tokens.otherOwner()],
    ['PUT', `/revenue/bundles/${id(600)}`, tokens.otherOwner()],
  ]) {
    const answer = await api.call(method, url, { token, body: method === 'PUT' ? { companyName: 'X', title: 'X', name: 'X', customerFirstName: 'X' } : undefined });
    assert([401, 403, 404].includes(answer.status), `${method} ${url} gave ${answer.status}`);
  }
  assert(!JSON.stringify([raw(M.Client, id(1)).companyName, raw(M.Campaign, id(500)).name, raw(M.ProductBundle, id(600)).name, raw(M.Customer, id(1002)).customerFirstName]).includes('"X"'));
  assert.strictEqual((await api.call('GET', '/customer')).status, 401, 'no token');
});
test('only someone who manages the team can change the shop password', async () => {
  const before = raw(M.Client, id(1)).password;
  assert.strictEqual((await api.call('PUT', '/client/SHOP_A', { token: tokens.worker(), body: { password: 'another one' } })).status, 403);
  assert.strictEqual(raw(M.Client, id(1)).password, before);
  assert.strictEqual((await api.call('PUT', '/client/SHOP_A', { token: tokens.owner(), body: { password: 'another one' } })).status, 200);
  assert.match(raw(M.Client, id(1)).password, /^\$2/);
});

// ------------------------------------------------------------ stored secrets
test('no answer holds a stored password or token', async () => {
  const answers = [
    ['sign in', await login('worker@example.com')],
    ['owner', await api.call('GET', '/client/SHOP_A', { token: tokens.owner() })],
    ['storefront', await api.call('GET', '/client/SHOP_A', { token: tokens.storefront() })],
    ['ad settings', await api.call('GET', '/client/SHOP_A/ad-integrations', { token: tokens.owner() })],
    ['ad settings saved', await api.call('PUT', '/client/SHOP_A/ad-integrations/google', { token: tokens.owner(), body: { refreshToken: '[set]' } })],
    ['TikTok saved', await api.call('PUT', '/client/SHOP_A/ad-integrations/tiktok', { token: tokens.owner(), body: { pixelId: '1', accessToken: 'SECRET typed' } })],
    ['Pinterest saved', await api.call('PUT', '/client/SHOP_A/ad-integrations/pinterest', { token: tokens.owner(), body: { adAccountId: '1', accessToken: 'SECRET typed' } })],
    ['Khana, all shops', await api.call('GET', '/admin/clients', { token: tokens.khana() })],
    ['Khana, one shop', await api.call('GET', `/admin/clients/${id(1)}`, { token: tokens.khana() })],
  ];
  for (const [name, answer] of answers) {
    assert.strictEqual(answer.status, 200, name);
    assert(!/SECRET|session token|storefront token|\$2[aby]\$/.test(answer.text), name);
  }
  assert(!('passphrase' in answers[0][1].json.client), 'a worker does not get the payment passphrase');
  const { tiktokAds, pinterestAds } = Object.assign({}, answers[5][1].json, answers[6][1].json);
  assert.deepStrictEqual([tiktokAds.pixelId, tiktokAds.accessToken, pinterestAds.adAccountId, pinterestAds.accessToken], ['1', '[set]', '1', '[set]']);
});
test('saving a form that shows three fields of a connection keeps the rest', async () => {
  const khana = { token: tokens.khana() };
  const shown = (await api.call('GET', `/admin/clients/${id(1)}`, khana)).json;
  const body = { companyName: 'Saved', metaAds: { pixelId: '654321', accessToken: shown.metaAds.accessToken, enabled: true }, googleAds: { enabled: false } };
  assert.strictEqual((await api.call('PUT', `/admin/clients/${id(1)}`, { ...khana, body })).status, 200);
  let shop = await M.Client.findOne({ clientID: 'SHOP_A' });
  assert.deepStrictEqual(
    [shop.metaAds.pixelId, shop.metaAds.accessToken, shop.metaAds.pageName, shop.metaAds.pageAccessToken, shop.metaAds.adAccountId],
    ['654321', 'SECRET ad token', 'The page', 'SECRET page token', '99']
  );
  assert.strictEqual(shop.googleAds.refreshToken, 'SECRET google token');
  await api.call('PUT', `/admin/clients/${id(1)}`, { ...khana, body: { metaAds: { accessToken: 'typed again' } } });
  shop = await M.Client.findOne({ clientID: 'SHOP_A' });
  assert.strictEqual(shop.metaAds.accessToken, 'typed again');
  assert(!raw(M.Client, id(1)).metaAds.accessToken.includes('typed'), 'stored encrypted');
});

// ------------------------------------------------------------ a shopper's cart
test('a cart is read in the same number of reads however full it is, also with a product that is gone', async () => {
  const own = raw(M.Customer, id(1006));
  const line = (n) => ({ _id: id(800 + n), productId: id(100 + n), productName: `Product ${n}`, quantity: n, price: n * 100 });
  const read = async (cart) => {
    own.cart = cart;
    return api.call('GET', `/customer/${id(1006)}/cart`, { token: tokens.shopper(6) });
  };
  const one = await read([line(1)]);
  const four = await read([1, 2, 3, 99].map(line));
  assert.deepStrictEqual(four.json.cart.map((c) => [c.product && c.product.productName, c.quantity, c.isOnSale]), [['Product 1', 1, false], ['Product 2', 2, false], ['Product 3', 3, false], [null, 99, null]]);
  assert.strictEqual(four.reads.calls, one.reads.calls);
  assert.deepStrictEqual((await read([])).json.cart, []);
});

// ------------------------------------------------------------ reports
test('the sales report lists the best sellers', async () => {
  const { json } = await api.call('GET', '/orders/analytics/sales?period=all', { token: tokens.owner() });
  const best = json.salesData.topProducts;
  assert.strictEqual(best.length, 3);
  assert(best[0].revenue >= best[1].revenue && best[1].revenue >= best[2].revenue);
});
test('a shopper report starts with the newest order', async () => {
  const [first] = T.mongo.docs(M.Order);
  const make = (n, daysAgo) => ({ ...first, _id: id(2900 + n), customer: id(1004), finalPrice: n, dateOrdered: new Date(Date.now() - daysAgo * 864e5) });
  T.mongo.seed(M.Order, [make(1, 40), make(2, 30), make(3, 20), make(4, 10), make(5, 5), make(6, 1)]);
  const { json } = await api.call('GET', `/orders/analytics/customer/${id(1004)}`, { token: tokens.owner() });
  assert.strictEqual(json.analytics.recentOrders.length, 5);
  const dates = json.analytics.recentOrders.map((o) => o.date);
  assert.deepStrictEqual(dates, [...dates].sort().reverse());
});
test('customer groups count the right people', async () => {
  const { json } = await api.call('GET', '/revenue/segments', { token: tokens.owner() });
  const count = Object.fromEntries(json.segments.map((s) => [s.preset, s.memberCount]));
  const shoppers = T.mongo.docs(M.Customer).filter((c) => c.clientID === 'SHOP_A');
  assert.strictEqual(count.wishlist_savers, 1);
  assert.strictEqual(count.inactive_60, shoppers.filter((c) => c.lastActivity < Date.now() - 60 * 864e5).length);
  assert(count.cart_abandoned > 0 && count.cart_abandoned <= shoppers.filter((c) => c.cart.length).length);
});
test('reports need the same number of reads for a small and a large shop', async () => {
  const urls = ['/orders/analytics/sales?period=all', '/revenue/metrics/cart-recovery', '/revenue/value-summary', '/revenue/segments', '/revenue/overview', '/revenue/campaign-attribution'];
  const count = async () => {
    const out = [];
    for (const url of urls) {
      const answer = await api.call('GET', url, { token: tokens.owner() });
      assert.strictEqual(answer.status, 200, url);
      out.push(answer.reads.calls);
    }
    return out;
  };
  const small = await count();
  M = T.seed({ shoppers: 120 });
  assert.deepStrictEqual(await count(), small);
});

// ------------------------------------------------------------ rooms
test('a room is free or taken by the hour and by the night', async () => {
  const Resource = T.load('models/resource');
  const Booking = T.load('models/booking');
  const room = new Resource({ name: 'Room', type: 'room', clientID: 'SHOP_A', capacity: 2, costPerHour: 1, basePrice: 1, operatingHours: { Monday: { start: '08:00', end: '17:00' }, Sunday: { closed: true } } });
  const at = (day, time) => new Date(`${day}T${time}`);
  T.mongo.seed(Booking, [
    { _id: id(801), clientID: 'SHOP_A', resourceId: room._id, status: 'confirmed', bookingType: 'service', date: at('2027-03-01', '00:00'), time: '10:00', endTime: '11:00' },
    { _id: id(802), clientID: 'SHOP_A', resourceId: room._id, status: 'cancelled', bookingType: 'service', date: at('2027-03-01', '00:00'), time: '13:00', endTime: '14:00' },
    { _id: id(803), clientID: 'SHOP_A', resourceId: room._id, status: 'confirmed', bookingType: 'accommodation', date: at('2027-03-02', '14:00'), accommodation: { checkIn: at('2027-03-02', '14:00'), checkOut: at('2027-03-04', '10:00') } },
  ]);
  const free = (day, time, minutes = 60) => room.isAvailable(day, time, minutes);
  assert.strictEqual(await free('2027-03-01', '09:00'), true, 'ends as the next one starts');
  assert.strictEqual(await free('2027-03-01', '09:30'), false, 'runs into the next one');
  assert.strictEqual(await free('2027-03-01', '10:15', 15), false, 'inside another one');
  assert.strictEqual(await free('2027-03-01', '13:00'), true, 'the other one was cancelled');
  assert.strictEqual(await free('2027-03-01', '16:30'), false, 'after closing time');
  assert.strictEqual(await free('2027-03-03', '12:00'), false, 'a guest is staying');
  assert.strictEqual(await free('2027-03-04', '10:00'), true, 'the guest has left');
  assert.strictEqual(await free('2027-03-07', '12:00'), false, 'closed on Sunday');
});

// ------------------------------------------------------------ the way in
test('a signed webhook is accepted and a changed one is not', async () => {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [], note: 'ü' });
  const signature = `sha256=${crypto.createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(body).digest('hex')}`;
  const send = (text) => api.call('POST', '/saas/webhooks/whatsapp', { body: text, headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature } });
  assert.strictEqual((await send(body)).status, 200);
  assert([401, 403].includes((await send(body.replace('ü', 'u'))).status));
});
test('broken input is refused and does not stop the server', async () => {
  const send = (body) => api.call('POST', '/client/login', { body, headers: { 'content-type': 'application/json' } });
  assert.strictEqual((await send('{"clientID":')).status, 400);
  assert([400, 401, 404].includes((await send('{"clientID":{"$ne":null},"email":{"$ne":null},"password":"x"}')).status));
  assert.strictEqual((await api.call('GET', '/campaigns/not-an-id', { token: tokens.owner() })).status, 400);
  assert.strictEqual((await api.call('GET', '/nothing-here', { token: tokens.owner() })).status, 404);
  assert.strictEqual((await login('worker@example.com')).status, 200);
});
test('guessing passwords from one address is stopped', async () => {
  const seen = [];
  for (let n = 0; n < 40 && !seen.includes(429); n += 1) {
    seen.push((await api.call('POST', '/client/login', { ip: '10.9.9.9', body: { clientID: 'SHOP_A', email: 'worker@example.com', password: `no${n}` } })).status);
  }
  assert(seen.includes(429), seen.join(' '));
});

(async () => {
  api = await T.start();
  let failed = 0;
  for (const [name, fn] of tests) {
    M = T.seed();
    try {
      await fn();
      say(`ok   ${name}`);
    } catch (error) {
      failed += 1;
      say(`FAIL ${name}\n     ${String(error.stack).split('\n').slice(0, 14).join('\n     ')}`);
    }
  }
  if (T.outside.length) say(`note: ${T.outside.length} calls to other companies were stopped`);
  say(`${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
