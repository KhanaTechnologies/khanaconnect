/**
 * Starts the real server on this computer with made-up shops, for tests.
 * No database (memoryMongo), no email and no calls to other companies: those are fakes.
 */
const crypto = require('crypto');
const path = require('path');

const root = process.env.KC_ROOT || path.join(__dirname, '../..');
Object.assign(process.env, {
  ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  GA_SERVICE_ACCOUNT_JSON: JSON.stringify({
    project_id: 'test',
    client_email: 'test@example.com',
    private_key: 'not a key',
  }),
  WHATSAPP_APP_SECRET: 'test webhook secret',
  DOTENV_CONFIG_PATH: path.join(__dirname, 'no-such-file'), // never the real settings
  PORT: '0',
});
for (const name of ['CONNECTION_STRING', 'secret', 'NODE_ENV', 'API_URL', 'RENDER']) delete process.env[name];

const mongo = require('./memoryMongo');
mongo.install();
const { Types } = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const mails = [];
require('nodemailer').createTransport = () => ({
  sendMail: async (mail) => (mails.push(mail), { messageId: 'test' }),
  verify: async () => true,
  close() {},
});
const outside = [];
require('axios').defaults.adapter = async (config) => {
  outside.push(config.url);
  throw new Error(`test: no calls to ${config.url}`);
};

const load = (rel) => require(path.join(root, rel));
const id = (n) => new Types.ObjectId(String(n).padStart(24, '0'));
const DAY = 24 * 60 * 60 * 1000;
const PASSWORD = 'a test password';
const passwordHash = bcrypt.hashSync(PASSWORD, 4);

/** Two shops and Khana itself. Emails are stored as older versions of the server did: without a fingerprint. */
function seed({ shoppers = 12 } = {}) {
  const { encrypt } = load('helpers/encryption');
  const M = {
    Client: load('models/client'),
    TeamMember: load('models/teamMember'),
    Customer: load('models/customer'),
    B2BBuyer: load('models/B2BBuyer'),
    Order: load('models/order').Order,
    OrderItem: load('models/orderItem').OrderItem,
    Product: load('models/product'),
    WishList: load('models/wishList'),
    Campaign: load('models/Campaign'),
    VotingCampaign: load('models/VotingCampaign'),
    ProductBundle: load('models/ProductBundle'),
    CustomerSegment: load('models/CustomerSegment'),
    TrackingEvent: load('models/TrackingEvent'),
  };
  mongo.clear();
  mails.length = 0;

  const now = Date.now();
  const all = { dashboard: true, orders: true, sales: true, products: true, bookings: true, preorder: true, voting: true, staff: true, categories: true, services: true, b2b: true, newsletter: true, email_center: true, email_builder: true };
  const shop = (clientID, n, extra = {}) => ({
    _id: id(n),
    clientID,
    companyName: `${clientID} (test)`,
    businessEmail: encrypt(`${clientID.toLowerCase()}@example.com`),
    businessEmailPassword: encrypt('SECRET mail password'),
    password: passwordHash,
    merchant_id: 1000 + n,
    merchant_key: encrypt(`key${n}`),
    passphrase: encrypt(`phrase${n}`),
    return_url: 'https://shop.example.com',
    cancel_url: 'https://shop.example.com',
    notify_url: 'https://shop.example.com',
    token: 'storefront token',
    sessionToken: 'session token',
    metaAds: {
      enabled: true, pixelId: encrypt('123456'), accessToken: encrypt('SECRET ad token'), pageId: '77', pageName: 'The page', pageAccessToken: encrypt('SECRET page token'),
      instagramUserId: '88', instagramLoginAccessToken: encrypt('SECRET instagram token'), adAccountId: '99', campaigns: [],
    },
    googleAds: { enabled: true, refreshToken: encrypt('SECRET google token') },
    role: 'client',
    permissions: all,
    subscription: { status: 'active', plan: 'growth', paidUntil: new Date(now + 30 * DAY) },
    ...extra,
  });
  mongo.seed(M.Client, [shop('SHOP_A', 1), shop('SHOP_B', 2), shop('KHANA', 3, { role: 'admin' })]);

  const member = (n, clientID, name, orgRole, permissions = all) => ({
    _id: id(n), clientID, email: encrypt(`${name}@example.com`), firstName: name, lastName: 'Test', passwordHash, orgRole, permissions, status: 'active', createdAt: new Date(now - DAY),
  });
  mongo.seed(M.TeamMember, [
    member(11, 'SHOP_A', 'owner', 'owner'),
    member(12, 'SHOP_A', 'worker', 'member'),
    member(13, 'SHOP_A', 'viewer', 'member', { ...all, readOnly: true }),
    member(14, 'SHOP_B', 'other', 'owner'),
    member(15, 'KHANA', 'khana', 'owner'),
  ]);

  mongo.seed(M.Product, [1, 2, 3].map((n) => ({
    _id: id(100 + n), clientID: 'SHOP_A', productName: `Product ${n}`, description: 'x', price: n * 100, countInStock: 5 * n * n, category: id(90), images: [], status: 'published', variants: [], createdAt: new Date(now - 90 * DAY), updatedAt: new Date(now - 90 * DAY),
  })));

  const line = (n) => ({ _id: new Types.ObjectId(), productId: id(100 + n), productName: `Product ${n}`, quantity: n, price: n * 100, category: 'Things' });
  const shopper = (n, clientID, over = {}) => ({
    _id: id(1000 + n), clientID, customerFirstName: `Shopper${n}`, customerLastName: 'Test',
    emailAddress: encrypt(`shopper${n}@example.com`), phoneNumber: encrypt('27820000000'), passwordHash, isVerified: true,
    cart: n % 3 === 0 ? [line(1)] : [], orderHistory: n % 2 ? [{ _id: id(5000 + n), orderId: `O${n}`, orderDate: new Date(now - n * DAY), totalAmount: n * 100, products: [line(1), line(2)] }] : [],
    wishlist: [], totalOrders: n % 2 ? n : 0, totalSpent: n * 100, lastActivity: new Date(now - n * 10 * DAY), customerSince: new Date(now - 200 * DAY),
    preferences: { notificationPreferences: { cartReminders: true, promotions: true, restockAlerts: true } },
    cartReminder: { reminderType: 'day', isActive: true, lastSent: n % 4 === 0 ? new Date(now - 10 * DAY) : null, nextReminder: new Date(now - DAY) },
    createdAt: new Date(now - 200 * DAY), updatedAt: new Date(now - 100 * DAY), ...over,
  });
  mongo.seed(M.Customer, [
    ...Array.from({ length: shoppers }, (_, i) => shopper(i + 1, 'SHOP_A')),
    { ...shopper(1, 'SHOP_B'), _id: id(900) }, // the same address at another shop is another person
  ]);

  const orders = [];
  const items = [];
  for (let n = 1; n <= shoppers; n += 1) {
    items.push({ _id: id(3000 + n), product: id(101 + (n % 3)), quantity: 1 + (n % 2) });
    orders.push({
      _id: id(2000 + n), clientID: 'SHOP_A', customer: id(1000 + n), orderItems: [id(3000 + n)], address: 'x', phone: '1', postalCode: '1', deliveryType: 'x', deliveryPrice: 0,
      status: n % 2 ? 'pending' : 'delivered', totalPrice: n * 100, finalPrice: n * 100, paid: n % 5 !== 0, dateOrdered: new Date(now - (n % 20) * DAY - 1000), deletedAt: null, orderType: 'retail',
    });
  }
  mongo.seed(M.OrderItem, items);
  mongo.seed(M.Order, orders);
  mongo.seed(M.WishList, [{ _id: id(400), clientID: 'SHOP_A', customerID: String(id(1002)), name: 'Mine', items: [{ _id: id(401), product: id(101) }] }]);
  mongo.seed(M.Campaign, [{ _id: id(500), campaignId: 'CAMP1', clientId: 'SHOP_A', name: 'Launch', campaignType: 'interest', status: 'active', isDeleted: false, startDate: new Date(now - DAY), endDate: new Date(now + DAY) }]);
  mongo.seed(M.ProductBundle, [{ _id: id(600), clientID: 'SHOP_A', name: 'Set', productIds: [id(101), id(102)], discountPercent: 10, isActive: true }]);
  mongo.seed(M.CustomerSegment, ['cart_abandoned', 'wishlist_savers', 'high_value', 'inactive_60', 'product_buyers', 'service_bookers', 'custom'].map((preset, n) => (
    { _id: id(700 + n), clientID: 'SHOP_A', name: preset, preset, updatedAt: new Date(now - n * DAY) }
  )));
  return M;
}

const sign = (claims) => jwt.sign({ isActive: true, ...claims }, process.env.JWT_SECRET, { expiresIn: '1h' });
const member = (n, clientID) => sign({ clientID, loginType: 'team', memberId: String(id(n)) });
const tokens = {
  owner: () => member(11, 'SHOP_A'),
  worker: () => member(12, 'SHOP_A'),
  viewer: () => member(13, 'SHOP_A'),
  otherOwner: () => member(14, 'SHOP_B'),
  khana: () => member(15, 'KHANA'),
  storefront: () => sign({ clientID: 'SHOP_A' }),
  shopper: (n) => sign({ clientID: 'SHOP_A', customerID: String(id(1000 + n)) }),
};

/** @returns {Promise<{call: Function, stop: Function}>} */
async function start() {
  const http = require('http');
  const listen = http.Server.prototype.listen;
  const ready = new Promise((resolve) => {
    http.Server.prototype.listen = function patched(...args) {
      http.Server.prototype.listen = listen;
      this.once('listening', () => resolve(this));
      return listen.apply(this, args);
    };
  });
  load('app.js');
  const server = await ready;
  const base = `http://127.0.0.1:${server.address().port}`;
  let visitor = 0;

  /** Every call comes from another address, so the rate limits stay out of the way unless `ip` is given. */
  async function call(method, url, { token, body, headers = {}, ip } = {}) {
    visitor += 1;
    mongo.reads.calls = 0;
    mongo.reads.docs = 0;
    const started = process.hrtime.bigint();
    const res = await fetch(base + (url.startsWith('/') && !url.startsWith('/~') ? `/api/v1${url}` : url.slice(2)), {
      method,
      headers: {
        'x-forwarded-for': ip || `10.${(visitor >> 16) & 255}.${(visitor >> 8) & 255}.${visitor & 255}`,
        ...(body !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, headers: res.headers, text, json, reads: { ...mongo.reads }, ms: Number(process.hrtime.bigint() - started) / 1e6 };
  }
  return { call, stop: () => server.close() };
}

module.exports = { start, seed, tokens, id, mails, outside, mongo, PASSWORD, load };
