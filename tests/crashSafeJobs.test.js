/**
 * Checks that a job which runs again (after a crash, or a retry) does no harm: a newsletter is
 * not sent twice and a client is not charged twice. Also the email rule for pledges.
 * Nothing is sent: the newsletter sender is a fake.
 *
 *   node tests/crashSafeJobs.test.js
 *
 * That uses small stand-ins for the database. To run the same checks, and a few for things
 * happening at the same moment, on a real MongoDB on this computer (a replica set):
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:27017 node tests/crashSafeJobs.test.js
 * It makes its own database and removes it afterwards. It refuses any other address.
 */

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');

process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const mongoose = require('mongoose');

const root = path.join(__dirname, '..');
const load = (rel) => require(path.join(root, rel));
const DB_URL = process.env.TEST_MONGODB_URL;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { log: console.log, warn: console.warn };

// ---------------------------------------------------------------- stand-ins for the database
const at = (doc, key) => key.split('.').reduce((value, part) => value?.[part], doc);
function matches(doc, filter) {
  return Object.entries(filter).every(([key, want]) => {
    const value = at(doc, key);
    if (want && typeof want === 'object' && '$ne' in want) return value !== want.$ne;
    if (want && typeof want === 'object' && '$lt' in want) return value < want.$lt;
    if (want && typeof want === 'object' && '$nin' in want) return !want.$nin.includes(value);
    return String(value) === String(want);
  });
}
function put(doc, fields) {
  for (const [key, value] of Object.entries(fields)) {
    const parts = key.split('.');
    const last = parts.pop();
    let target = doc;
    for (const part of parts) target = target[part] = target[part] || {};
    target[last] = value;
  }
}
/** Enough of a mongoose model for the code under test. Reads give copies, as a database does. */
class FakeModel {
  constructor(defaults = {}) {
    this.defaults = defaults;
    this.docs = [];
    this.failNextUpdate = false;
  }

  hydrate(doc) {
    if (!doc) return null;
    const copy = structuredClone(doc);
    const save = async () => Object.assign(doc, structuredClone({ ...copy }));
    return Object.defineProperties(copy, {
      save: { value: save },
      markModified: { value: () => {} },
    });
  }

  query(run) {
    const query = { then: (ok, bad) => Promise.resolve().then(run).then(ok, bad) };
    for (const name of ['select', 'lean', 'session', 'sort']) query[name] = () => query;
    return query;
  }

  findOne(filter) {
    return this.query(() => this.hydrate(this.docs.find((doc) => matches(doc, filter))));
  }

  find(filter) {
    return this.query(() => this.docs.filter((doc) => matches(doc, filter)).map((doc) => this.hydrate(doc)));
  }

  change(filter, update) {
    if (this.failNextUpdate && this.failNextUpdate(update)) {
      this.failNextUpdate = false;
      throw new Error('the database went away');
    }
    const doc = this.docs.find((d) => matches(d, filter));
    const before = this.hydrate(doc);
    if (doc) put(doc, { updatedAt: new Date(), ...update.$set });
    return before;
  }

  updateOne(filter, update) {
    return this.query(() => {
      const found = this.change(filter, update) ? 1 : 0;
      return { matchedCount: found, modifiedCount: found };
    });
  }

  updateMany(filter, update) {
    return this.query(() => {
      const found = this.docs.filter((doc) => matches(doc, filter));
      found.forEach((doc) => put(doc, { updatedAt: new Date(), ...update.$set }));
      return { matchedCount: found.length, modifiedCount: found.length };
    });
  }

  findOneAndUpdate(filter, update) {
    return this.query(() => this.change(filter, update));
  }

  async create(input) {
    const list = [].concat(input).map((fields) => {
      const doc = { _id: String(new mongoose.Types.ObjectId()), updatedAt: new Date(), ...structuredClone(this.defaults), ...structuredClone(fields) };
      this.docs.push(doc);
      return this.hydrate(doc);
    });
    return Array.isArray(input) ? list : list[0];
  }
}

function useStandIns() {
  const stub = (rel, exportsObj) => {
    const file = require.resolve(path.join(root, rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
  };
  stub('models/client.js', new FakeModel());
  stub('models/NewsletterDraft.js', new FakeModel({ isDeleted: false, status: 'draft', recipientCount: 0 }));
  stub('models/SaasTransaction.js', new FakeModel({ metadata: {} }));
  stub('models/SaasUsageEvent.js', new FakeModel({ status: 'queued', metadata: {} }));
  stub('models/SaasBillingAccount.js', new FakeModel({ total_spent: 0 }));
  stub('services/saas/PricingService.js', {
    getActiveRule: async () => ({ _id: 'rule' }),
    computeCredits: () => 5,
    computeWhatsAppCredits: async () => ({ credits: 2, monthCount: 0, unitRate: 2, volumeApplied: true }),
  });
  mongoose.startSession = async () => ({
    withTransaction: async (fn) => fn(),
    startTransaction() {},
    async commitTransaction() {},
    async abortTransaction() {},
    async endSession() {},
  });
}

// ---------------------------------------------------------------- the checks
async function main() {
  if (DB_URL) {
    const host = new URL(DB_URL).hostname;
    assert(['127.0.0.1', 'localhost', '[::1]'].includes(host), 'the test database must be on this computer');
    const dbName = `crash_safe_test_${process.pid}_${Date.now()}`;
    await mongoose.connect(DB_URL, { dbName, serverSelectionTimeoutMS: 5000 });
  } else {
    useStandIns();
  }

  const NewsletterService = load('helpers/newsletterService.js');
  const Client = load('models/client.js');
  const NewsletterDraft = load('models/NewsletterDraft.js');
  const SaasBillingAccount = load('models/SaasBillingAccount.js');
  const SaasTransaction = load('models/SaasTransaction.js');
  const SaasUsageEvent = load('models/SaasUsageEvent.js');
  const BillingService = load('services/saas/BillingService.js');
  const {
    processNewsletterCampaign,
    markInterruptedCampaigns,
    markInterruptedCampaignsAfterStart,
    wasInterrupted,
    INTERRUPTED_MESSAGE,
  } = load('jobs/handlers/processNewsletterCampaign.js');
  const { processSaasUsageBilling } = load('jobs/handlers/processSaasUsageBilling.js');
  if (DB_URL) {
    await Promise.all([SaasUsageEvent.init(), SaasBillingAccount.init(), SaasTransaction.init()]);
    const price = { service: 'whatsapp', message_type: 'marketing', cost_per_unit: 2, markup_percentage: 0 };
    await load('models/SaasPricingRule.js').create({ ...price, updated_by: 'test' });
  }

  let sends = 0;
  let onSend = async () => {};
  NewsletterService.sendNewsletter = async () => {
    await onSend();
    sends += 1;
    return { totalSent: 3, totalRecipients: 3 };
  };

  let failed = 0;
  let count = 0;
  const check = async (what, fn) => {
    sends = 0;
    onSend = async () => {};
    count += 1;
    console.log = () => {};
    console.warn = () => {};
    try {
      await fn(`shop${count}`);
      quiet.log(`  ok  ${what}`);
    } catch (err) {
      failed += 1;
      quiet.log(`  FAIL  ${what}\n        ${String(err.message).split('\n').slice(0, 6).join('\n        ')}`);
    } finally {
      Object.assign(console, quiet);
    }
  };

  let clients = 0;
  const addClient = (clientID) => {
    if (!DB_URL) return Client.create({ clientID });
    const unique = { merchant_id: (clients += 1), merchant_key: clientID, passphrase: clientID, token: clientID };
    return Client.collection.insertOne({ clientID, companyName: 'Test shop', role: 'client', ...unique });
  };

  // ---- newsletters
  const campaign = async (clientID, status) => {
    await addClient(clientID);
    const draft = await NewsletterDraft.create({ clientID, subject: 'Hi', html: '<p>Hi</p>', status, agendaJobId: 'j1' });
    const now = () => NewsletterDraft.findOne({ _id: draft._id }).lean();
    return { job: { clientID, draftId: String(draft._id) }, now };
  };

  await check('a scheduled newsletter is sent and marked as sent', async (shop) => {
    const { job, now } = await campaign(shop, 'scheduled');
    onSend = async () => assert.strictEqual((await now()).status, 'sending');
    await processNewsletterCampaign(job);
    const draft = await now();
    assert.deepStrictEqual([sends, draft.status, draft.recipientCount, draft.agendaJobId], [1, 'sent', 3, '']);
    assert(draft.sentAt);
  });

  await check('a job that finds its newsletter half sent does not send it again, and says why', async (shop) => {
    const { job, now } = await campaign(shop, 'sending');
    await processNewsletterCampaign(job); // no error, or the scheduler would try again
    const draft = await now();
    assert.deepStrictEqual([sends, draft.status, draft.lastSendError], [0, 'failed', INTERRUPTED_MESSAGE]);
  });

  await check('a job that runs again after its newsletter was sent does nothing', async (shop) => {
    const { job, now } = await campaign(shop, 'sent');
    await processNewsletterCampaign(job);
    assert.deepStrictEqual([sends, (await now()).status], [0, 'sent']);
  });

  await check('Send Now still sends, also when the last try was interrupted or already sent', async (shop) => {
    const { job, now } = await campaign(shop, 'sending'); // the route marks it as sending first
    await processNewsletterCampaign(job, { sendNow: true });
    assert.deepStrictEqual([sends, (await now()).status], [1, 'sent']);
  });

  await check('a newsletter that could not start is tried again and then sent', async (shop) => {
    const { job, now } = await campaign(shop, 'scheduled');
    onSend = async () => {
      throw new Error('Rate limit exceeded');
    };
    await assert.rejects(() => processNewsletterCampaign(job), /Rate limit/);
    const draft = await now();
    assert.deepStrictEqual([draft.status, draft.lastSendError], ['failed', 'Rate limit exceeded']);
    onSend = async () => {};
    await processNewsletterCampaign({ ...job, _attempt: 2 });
    assert.deepStrictEqual([sends, (await now()).status, (await now()).lastSendError], [1, 'sent', '']);
  });

  await check('two runs at the same moment send it once', async (shop) => {
    const { job, now } = await campaign(shop, 'scheduled');
    onSend = () => wait(30);
    await Promise.all([processNewsletterCampaign(job), processNewsletterCampaign(job), processNewsletterCampaign(job, { sendNow: true })]);
    assert.deepStrictEqual([sends, (await now()).status], [1, 'sent']);
  });

  if (!DB_URL) {
    await check('when only saving "sent" fails, the retry does not send again', async (shop) => {
      const { job, now } = await campaign(shop, 'scheduled');
      NewsletterDraft.failNextUpdate = (update) => update.$set.status === 'sent';
      await assert.rejects(() => processNewsletterCampaign(job), /went away/);
      await processNewsletterCampaign({ ...job, _attempt: 2 });
      assert.deepStrictEqual([sends, (await now()).status], [1, 'failed']);
    });
  }

  await check('after a start, only newsletters that were being sent before it are marked as cut off', async (shop) => {
    const old = {};
    for (const status of ['sending', 'draft', 'scheduled', 'sent', 'failed']) old[status] = await campaign(shop, status);
    await wait(5);
    const startedAt = new Date();
    await wait(5);
    const newer = await campaign(shop, 'sending');
    assert.strictEqual(await markInterruptedCampaigns(startedAt), 1);
    const cut = await old.sending.now();
    assert.deepStrictEqual([cut.status, cut.lastSendError, wasInterrupted(cut)], ['failed', INTERRUPTED_MESSAGE, true]);
    assert.strictEqual(cut.agendaJobId, 'j1', 'Send Now needs it to cancel a waiting job');
    for (const status of ['draft', 'scheduled', 'sent', 'failed']) {
      const draft = await old[status].now();
      assert.deepStrictEqual([draft.status, wasInterrupted(draft)], [status, false]);
    }
    assert.strictEqual((await newer.now()).status, 'sending');
    assert.strictEqual(sends, 0);
    await processNewsletterCampaign(newer.job, { sendNow: true });
  });

  await check('a crashed job that comes back after that still does not send it, but Send Now does', async (shop) => {
    const { job, now } = await campaign(shop, 'sending');
    await wait(5);
    await markInterruptedCampaigns(new Date());
    await processNewsletterCampaign(job);
    assert.deepStrictEqual([sends, wasInterrupted(await now())], [0, true]);
    await processNewsletterCampaign(job, { sendNow: true });
    assert.deepStrictEqual([sends, (await now()).status, wasInterrupted(await now())], [1, 'sent', false]);
  });

  await check('a newsletter this server is sending is left alone', async (shop) => {
    const { job, now } = await campaign(shop, 'scheduled');
    onSend = async () => {
      await wait(5);
      assert.strictEqual(await markInterruptedCampaigns(new Date()), 0);
      assert.strictEqual((await now()).status, 'sending');
    };
    await processNewsletterCampaign(job);
    assert.deepStrictEqual([sends, (await now()).status], [1, 'sent']);
  });

  await check('the check after a start runs by itself, after a wait', async (shop) => {
    const { now } = await campaign(shop, 'sending');
    await wait(5);
    markInterruptedCampaignsAfterStart({ waitMs: 60 });
    await wait(20);
    assert.strictEqual((await now()).status, 'sending');
    await wait(150);
    assert.strictEqual((await now()).status, 'failed');
  });

  // ---- charges
  const account = async (clientID, included = 3, purchased = 100) => {
    await addClient(clientID);
    await SaasBillingAccount.create({
      client_id: clientID,
      included_credit_balance: included,
      purchased_credit_balance: purchased,
      credit_balance: included + purchased,
      pools_migrated: true,
    });
  };
  const usage = async (clientID, ref) => {
    const job = { clientId: clientID, service: 'whatsapp', messageType: 'marketing', units: 1, sourceRef: ref, metadata: { to: 'x' } };
    await SaasUsageEvent.create({ client_id: clientID, service: 'whatsapp', message_type: 'marketing', source_ref: ref });
    return job;
  };
  const money = async (clientID) => {
    const acct = await SaasBillingAccount.findOne({ client_id: clientID }).lean();
    const rows = await SaasTransaction.find({ client_id: clientID }).lean();
    const sum = (type) => rows.filter((r) => r.type === type).reduce((total, r) => total + r.credits, 0);
    return {
      balance: acct.credit_balance,
      spent: acct.total_spent,
      charges: rows.filter((r) => r.type === 'deduction').length,
      taken: sum('deduction'),
      refunded: sum('refund'),
    };
  };
  const eventOf = (clientID, ref) => SaasUsageEvent.findOne({ client_id: clientID, source_ref: ref }).lean();

  await check('a charge that runs again takes the credits once and gives the same answer', async (shop) => {
    await account(shop);
    const job = await usage(shop, 'wamid.1');
    const first = await BillingService.chargeUsage(job); // the server stops here, before the event is saved
    const { billedCredits } = await processSaasUsageBilling(job);
    await processSaasUsageBilling(job);
    const price = first.deductedCredits;
    assert(price > 0);
    assert.strictEqual(billedCredits, price);
    assert.deepStrictEqual(await money(shop), { balance: 103 - price, spent: price, charges: 1, taken: price, refunded: 0 });
    const event = await eventOf(shop, 'wamid.1');
    assert.deepStrictEqual([event.status, event.metadata.billedCredits], ['processed', price]);
  });

  await check('another message, and another client with the same reference, are charged', async (shop) => {
    await account(shop);
    await account(`${shop}b`);
    await processSaasUsageBilling(await usage(shop, 'm1'));
    await processSaasUsageBilling(await usage(shop, 'm2'));
    await processSaasUsageBilling(await usage(`${shop}b`, 'm1'));
    assert.deepStrictEqual([(await money(shop)).charges, (await money(`${shop}b`)).charges], [2, 1]);
  });

  await check('running again also works when the first charge used the last credits', async (shop) => {
    await account(shop, 0, 50);
    const job = await usage(shop, 'last');
    const { deductedCredits } = await BillingService.chargeUsage(job);
    const left = { credit_balance: 0, included_credit_balance: 0, purchased_credit_balance: 0 };
    await SaasBillingAccount.updateOne({ client_id: shop }, { $set: left });
    assert.strictEqual((await processSaasUsageBilling(job)).billedCredits, deductedCredits);
    await assert.rejects(async () => processSaasUsageBilling(await usage(shop, 'next')), /Insufficient credits/);
  });

  await check('a refund gives the credits back once, and running the charge again does not take them', async (shop) => {
    await account(shop);
    const job = await usage(shop, 'r1');
    await processSaasUsageBilling(job);
    await BillingService.refundUsage({ clientId: shop, sourceRef: 'r1', reason: 'not delivered' });
    await BillingService.refundUsage({ clientId: shop, sourceRef: 'r1', reason: 'not delivered' });
    await processSaasUsageBilling(job);
    const after = await money(shop);
    assert.deepStrictEqual([after.balance, after.spent, after.charges], [103, 0, 1]);
    assert.strictEqual(after.refunded, after.taken);
  });

  await check('a message that failed before billing costs nothing', async (shop) => {
    await account(shop);
    const job = await usage(shop, 'v1');
    const refund = await BillingService.refundUsage({ clientId: shop, sourceRef: 'v1', reason: 'not delivered' });
    assert.strictEqual(refund.voided, true);
    await processSaasUsageBilling(job);
    assert.deepStrictEqual(await money(shop), { balance: 103, spent: 0, charges: 0, taken: 0, refunded: 0 });
  });

  await check('a message that failed between the charge and saving the event is paid back once', async (shop) => {
    await account(shop);
    const job = await usage(shop, 'v2');
    await BillingService.chargeUsage(job); // the server stops here
    await BillingService.refundUsage({ clientId: shop, sourceRef: 'v2', reason: 'not delivered' });
    await processSaasUsageBilling(job);
    await processSaasUsageBilling(job);
    const after = await money(shop);
    assert.deepStrictEqual([after.balance, after.spent, after.charges], [103, 0, 1]);
    assert.strictEqual(after.refunded, after.taken);
  });

  await check('a message that fails while it is being charged is paid back', async (shop) => {
    await account(shop);
    const job = await usage(shop, 'v3');
    const { chargeUsage } = BillingService;
    BillingService.chargeUsage = async (args) => {
      const charge = await chargeUsage.call(BillingService, args);
      await BillingService.refundUsage({ clientId: shop, sourceRef: 'v3', reason: 'not delivered' });
      return charge;
    };
    try {
      assert.strictEqual((await processSaasUsageBilling(job)).billedCredits, 0);
    } finally {
      BillingService.chargeUsage = chargeUsage;
    }
    assert.deepStrictEqual([(await money(shop)).balance, (await money(shop)).spent], [103, 0]);
  });

  await check("Khana's own account still pays nothing, with one record per message", async () => {
    await addClient('Khana');
    const job = await usage('Khana', 'k1');
    await processSaasUsageBilling(job);
    await processSaasUsageBilling(job);
    const after = await money('Khana');
    assert.deepStrictEqual([after.balance, after.charges, after.taken], [0, 1, 0]);
  });

  if (DB_URL) {
    await check('the same charge 10 times at the same moment is taken once', async (shop) => {
      await account(shop);
      const job = await usage(shop, 'same');
      const all = await Promise.all(Array.from({ length: 10 }, () => processSaasUsageBilling(job)));
      const price = all[0].billedCredits;
      assert(price > 0 && all.every((r) => r.billedCredits === price));
      assert.deepStrictEqual(await money(shop), { balance: 103 - price, spent: price, charges: 1, taken: price, refunded: 0 });
    });

    await check('a free charge 10 times at the same moment is recorded once', async (shop) => {
      await account(shop);
      const PricingService = load('services/saas/PricingService.js');
      const { computeWhatsAppCredits } = PricingService;
      PricingService.computeWhatsAppCredits = async () => ({ credits: 0, monthCount: 0, unitRate: 0, volumeApplied: true });
      try {
        const job = await usage(shop, 'free');
        await Promise.all(Array.from({ length: 10 }, () => processSaasUsageBilling(job)));
      } finally {
        PricingService.computeWhatsAppCredits = computeWhatsAppCredits;
      }
      assert.deepStrictEqual(await money(shop), { balance: 103, spent: 0, charges: 1, taken: 0, refunded: 0 });
    });

    await check('60 different charges, 5 at a time, are all taken', async (shop) => {
      await account(shop, 300, 700);
      const jobs = await Promise.all(Array.from({ length: 60 }, (_, i) => usage(shop, `many${i}`)));
      const worker = async () => {
        for (let job = jobs.pop(); job; job = jobs.pop()) await processSaasUsageBilling(job);
      };
      await Promise.all(Array.from({ length: 5 }, worker));
      const after = await money(shop);
      assert.strictEqual(after.charges, 60);
      assert.strictEqual(after.balance, Number((1000 - after.taken).toFixed(4)));
      assert.strictEqual(after.spent, Number(after.taken.toFixed(4)));
    });
  }

  // ---- pledges
  await check('a pledge accepts longer email endings and still refuses bad addresses', async () => {
    const PreorderPledge = load('models/PreorderPledge.js');
    const problem = async (email) => {
      const pledge = new PreorderPledge({ customerInfo: { name: 'A', email } });
      const { errors = {} } = await pledge.validate().then(() => ({}), (err) => err);
      return errors['customerInfo.email'];
    };
    for (const ok of ['a@shop.africa', 'a.b@x.online', 'a_b@my-shop.store', 'a@b.co.za', 'a@b.com']) assert(!(await problem(ok)), ok);
    for (const bad of ['', 'a', 'a@b', 'a b@c.com', 'a@b.c', 'a@.com', 'a..b@c.com', '<b>@c.com', 'a@b.com, c@d.com']) {
      assert(await problem(bad), `should be refused: ${bad}`);
    }
  });

  if (DB_URL) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  console.log(failed ? `${failed} of ${count} checks FAILED` : `all ${count} checks passed${DB_URL ? ' on a real database' : ''}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  Object.assign(console, quiet);
  console.error(err);
  process.exit(1);
});
