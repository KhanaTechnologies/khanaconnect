#!/usr/bin/env node
/**
 * Runs the real khanaconnect API (../app.js) on a throwaway in-memory MongoDB, seeded with one
 * demo client, so the site and `npm run e2e` can be tested against real handlers.
 *
 *   npm run dev:api            (from boilerplate/; needs the API repo's node_modules installed)
 *
 * Safety: the API's .env is NOT loaded (DOTENV_CONFIG_PATH points at an empty file), so no
 * production database, WhatsApp, email or PayFast credentials are used. PayFast runs in
 * sandbox mode with PayFast's public sandbox merchant. All data is gone when this exits.
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const API_REPO = path.resolve(process.env.KHANA_API_REPO || path.join(__dirname, '../..'));
const PORT = Number(process.env.API_PORT || 3000);
const SITE = (process.env.SITE_URL || 'http://localhost:3001').replace(/\/+$/, '');
const fromApi = (id) => require(require.resolve(id, { paths: [API_REPO] }));

async function seed(uri, secret) {
  const mongoose = fromApi('mongoose');
  const jwt = fromApi('jsonwebtoken');
  const bcrypt = fromApi('bcryptjs');
  await mongoose.connect(uri, { dbName: 'KhanaConnect_ProdDB' }); // same dbName app.js uses, inside the throwaway server
  const model = (name) => require(path.join(API_REPO, 'models', name));
  const Client = model('client');
  const Category = model('category');
  const Product = model('product');
  const Service = model('service');
  const Staff = model('staff');

  const clientID = 'demo-shop';
  const companyName = 'Demo Shop';
  // PayFast's published sandbox merchant (https://developers.payfast.co.za/docs#step_1_form_fields)
  const merchant_id = 10000100;
  const token = jwt.sign({ clientID, companyName, merchant_id, role: 'client' }, secret);
  await Client.create({
    clientID,
    companyName,
    merchant_id,
    merchant_key: '46f0cd694581a',
    passphrase: 'jt7NOE43FZPn',
    password: await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 8),
    token,
    return_url: `${SITE}/checkout/success`,
    cancel_url: `${SITE}/checkout/cancel`,
    notify_url: `http://localhost:${PORT}/api/v1/payments/payfast/notify`,
    role: 'client',
    subscription: { status: 'active', paidUntil: new Date(Date.now() + 365 * 864e5) },
    deliveryOptions: [
      { type: 'Collection', price: 0 },
      { type: 'Courier', price: 99 },
    ],
  });

  const cat = await Category.create({ name: 'Skincare', clientID });
  await Product.create([
    { productName: 'Rooibos Face Oil', slug: 'rooibos-face-oil', description: 'Light daily oil.', price: 249, costPrice: 90, countInStock: 20, category: cat._id, clientID, isFeatured: true },
    {
      productName: 'Shea Body Butter', slug: 'shea-body-butter', description: 'Rich whipped butter.', price: 180, countInStock: 15, category: cat._id, clientID,
      variants: [{ name: 'Size', values: [{ value: '100ml', price: 180, stock: 10 }, { value: '250ml', price: 320, stock: 0 }] }],
    },
    { productName: 'Unreleased Serum', slug: 'unreleased-serum', description: 'Draft, must not show.', price: 999, countInStock: 5, category: cat._id, clientID, status: 'draft' },
  ]);
  await Staff.create({ name: 'Thandi', role: 'Therapist', email: 'thandi@demo-shop.test', phone: '0820000003', clientID });
  await Service.create([
    { name: 'Facial', price: 450, duration: 60, clientID },
    { name: 'Manicure', price: 250, duration: 45, clientID },
  ]);
  await mongoose.disconnect();
  return token;
}

async function main() {
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri();
  const secret = crypto.randomBytes(32).toString('hex');
  const token = await seed(uri, secret);

  const emptyEnv = path.join(os.tmpdir(), 'khana-local-api.env');
  fs.writeFileSync(emptyEnv, '');
  const api = spawn(process.execPath, ['app.js'], {
    cwd: API_REPO,
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      DOTENV_CONFIG_PATH: emptyEnv,
      NODE_ENV: 'development',
      PORT: String(PORT),
      CONNECTION_STRING: uri,
      JWT_SECRET: secret,
      PAYFAST_SANDBOX: 'true',
      JOB_SCHEDULER_DISABLED: 'true',
      BASE_URL: `http://localhost:${PORT}`,
    },
  });

  console.log(`
  Local API (in-memory DB, sandbox PayFast, no .env): http://localhost:${PORT}/api/v1
  Demo storefront token: ${token}

  Site:  VITE_API_BASE_URL=http://localhost:${PORT}/api/v1 VITE_STOREFRONT_TOKEN=<token> npm run dev -- --port 3001
         (the API's CORS allow-list in app.js includes http://localhost:3001, not :5180)
  E2E:   E2E_API=http://localhost:${PORT}/api/v1 E2E_TOKEN=<token> npm run e2e
`);

  const stop = async () => {
    api.kill();
    await mongo.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  api.on('exit', async (code) => {
    await mongo.stop();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
