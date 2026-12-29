/**
 * Checks for the job scheduler (config/agenda.js): jobs saved by Agenda 5 still run, and run
 * once; retries, cancelling, repeat jobs and restarts work. Nothing is sent: every job is a fake.
 *
 * The first part needs no database:  node tests/jobScheduler.test.js
 * The rest needs a MongoDB on this computer, and is skipped without one:
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:27017 node tests/jobScheduler.test.js
 * It makes its own database and removes it afterwards. It refuses any other address.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DB_NAME = `scheduler_test_${process.pid}_${Date.now()}`;
process.env.MONGODB_DB_NAME = DB_NAME;
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
delete process.env.JOB_SCHEDULER_DISABLED;
delete process.env.AGENDA_COLLECTION;
delete process.env.AGENDA_LOCK_MS;

const root = path.join(__dirname, '..');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(25);
  }
  assert.fail(`waited too long for: ${what}`);
}

// ---------------------------------------------------------------- fake jobs
let ran = []; // [what, data]
let onRun = async () => {};
const fake = (what) => async (data) => {
  ran.push([what, data]);
  await onRun(what, data);
};
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
stub('jobs/handlers/processEventBatch.js', { processEventBatch: fake('events') });
stub('jobs/handlers/deliverOutboundEmail.js', { deliverOutboundEmail: fake('email') });
stub('jobs/handlers/processSaasUsageBilling.js', {
  processSaasUsageBilling: fake('usage'),
  markSaasUsageBillingFailed: async (data) => ran.push(['usage gave up', data]),
});
stub('jobs/handlers/processB2bWarehouseLowStock.js', { processB2bWarehouseLowStock: fake('low stock') });
stub('jobs/handlers/processWhatsAppAutoReply.js', { processWhatsAppAutoReply: fake('auto reply') });
stub('jobs/handlers/processWhatsAppBroadcast.js', { processWhatsAppBroadcast: fake('broadcast') });
stub('helpers/expireProductSales.js', { expireEndedProductSales: fake('sales end') });
stub('helpers/expireUnpaidOrders.js', { expireAbandonedUnpaidOrders: fake('unpaid orders') });
stub('jobs/handlers/processCrmTaskReminders.js', { processCrmTaskReminders: fake('crm') });
stub('jobs/handlers/processNewsletterCampaign.js', { processNewsletterCampaign: fake('newsletter') });
stub('jobs/handlers/processScheduledSocialPost.js', { processScheduledSocialPost: fake('social post') });
stub('jobs/handlers/processWhatsAppWindowCloseAlerts.js', { processWhatsAppWindowCloseAlerts: fake('window alert') });
stub('jobs/handlers/processMonthlyIncludedCredits.js', { processMonthlyIncludedCredits: fake('monthly credits') });
stub('jobs/handlers/processMonthlyValueReports.js', { processMonthlyValueReports: fake('monthly report') });
stub('services/saas/WhatsAppService.js', { safeNotify: async (kind, opts, more) => fake('notify retry')({ kind, opts, ...more }) });

const scheduler = require('../config/agenda');
const { JOB_NAMES, startJobScheduler, stopJobScheduler, getAgenda, cancelJobs } = scheduler;
const times = (what, match = () => true) => ran.filter(([w, d]) => w === what && match(d)).length;

const INTERVALS = {
  [JOB_NAMES.B2B_WAREHOUSE_LOW_STOCK]: '6 hours',
  [JOB_NAMES.PRODUCT_SALES_EXPIRE]: '1 hour',
  [JOB_NAMES.UNPAID_ORDERS_EXPIRE]: '30 minutes',
  [JOB_NAMES.CRM_TASK_REMINDERS]: '15 minutes',
  [JOB_NAMES.WHATSAPP_WINDOW_ALERT]: '15 minutes',
  [JOB_NAMES.MONTHLY_INCLUDED_CREDITS]: '1 day',
  [JOB_NAMES.MONTHLY_VALUE_REPORTS]: '6 hours',
};
const REPEATS = Object.keys(INTERVALS);

// ---------------------------------------------------------------- without a database
async function offline() {
  // Agenda would read a missing filter as "every job of this type", so it must never get there.
  for (const bad of [undefined, null, {}, { postId: undefined }, { postId: '' }, { postId: null }, { postId: { $ne: 1 } }]) {
    await assert.rejects(() => cancelJobs(JOB_NAMES.SOCIAL_POST, bad), /needs a job type/, JSON.stringify(bad));
  }
  await assert.rejects(() => cancelJobs(undefined, { postId: '1' }), /needs a job type/);
  await assert.rejects(() => cancelJobs('all', { postId: '1' }), /needs a job type/);

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.js')) files.push(file);
    }
  };
  ['config', 'helpers', 'jobs', 'queues', 'routes', 'services'].forEach((d) => walk(path.join(root, d)));
  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8').replace(/^\s*(\*|\/\/|\/\*).*$/gm, ''); // without comments
    const found = code.match(/(agenda|getAgenda\(\))\s*\.\s*(cancel|purge|jobs|_collection)\b/gi) || [];
    const allowed = path.basename(file) === 'agenda.js' ? 1 : 0; // cancelJobs itself
    assert.strictEqual(found.length, allowed, `${path.relative(root, file)}: use cancelJobs(), not ${found.join(', ')}`);
  }
  console.log('  ok  cancelling needs an exact job, and nothing bypasses that');
}

// ---------------------------------------------------------------- with a local database
/** A one-off job exactly as Agenda 5 stored it. */
const savedByV5 = (name, data, nextRunAt, more = {}) => ({
  name,
  data,
  type: 'normal',
  priority: 0,
  shouldSaveResult: false,
  nextRunAt,
  lastModifiedBy: null,
  ...more,
});
/** A repeat job exactly as Agenda 5 left it after a run. */
const repeatByV5 = (name, nextRunAt, lastRunAt) => ({
  name,
  type: 'single',
  data: {},
  lastModifiedBy: null,
  lockedAt: null,
  nextRunAt,
  priority: 0,
  repeatInterval: INTERVALS[name],
  repeatTimezone: null,
  startDate: null,
  endDate: null,
  skipDays: null,
  shouldSaveResult: false,
  lastRunAt,
  lastFinishedAt: lastRunAt,
});

async function withDatabase(url) {
  const mongoose = require('mongoose');
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname), 'the test database must be on this computer');
  await mongoose.connect(url, { dbName: DB_NAME, maxPoolSize: 10, serverSelectionTimeoutMS: 5000, bufferCommands: false });
  const jobs = scheduler.getJobsCollection();
  assert.strictEqual(jobs.dbName, DB_NAME);

  const check = async (what, fn) => {
    ran = [];
    onRun = async () => {};
    process.env.AGENDA_PROCESS_EVERY = '1 second';
    await jobs.deleteMany({});
    await fn();
    await stopJobScheduler();
    console.log(`  ok  ${what}`);
  };
  const past = () => new Date(Date.now() - 60 * 1000);
  const later = () => new Date(Date.now() + 60 * 60 * 1000);
  const start = () => startJobScheduler();
  /** Repeat jobs that aren't due, so only the jobs under test run. */
  const quietRepeats = () => jobs.insertMany(REPEATS.map((name) => repeatByV5(name, later(), past())));

  try {
    await check('jobs saved by version 5 run once each, with their own data', async () => {
      await quietRepeats();
      const due = [
        [JOB_NAMES.OUTBOUND_EMAIL, 'email', { clientID: 'A', mailOptions: { to: 'x@example.test' }, _attempt: 1 }],
        [JOB_NAMES.EVENT_BATCH, 'events', { clientId: 'A', events: [{ n: 1 }], jobId: 'A-1-0', _attempt: 1 }],
        [JOB_NAMES.SAAS_USAGE, 'usage', { clientId: 'A', sourceRef: 'r1', bullJobName: 'usage', _attempt: 1 }],
        [JOB_NAMES.WHATSAPP_AUTO_REPLY, 'auto reply', { clientId: 'A', conversationId: 'c1' }],
        [JOB_NAMES.WHATSAPP_BROADCAST, 'broadcast', { clientId: 'A', broadcastId: 'b1' }],
        [JOB_NAMES.NEWSLETTER_CAMPAIGN, 'newsletter', { clientID: 'A', draftId: 'd1' }],
        [JOB_NAMES.SOCIAL_POST, 'social post', { clientId: 'A', postId: 'p1', _attempt: 2 }],
      ];
      await jobs.insertMany(due.map(([name, , data]) => savedByV5(name, data, past())));
      await jobs.insertOne(savedByV5(JOB_NAMES.WHATSAPP_NOTIFY_RETRY, { kind: 'order', opts: { a: 1 }, attempt: 3 }, past()));
      await jobs.insertMany([
        savedByV5(JOB_NAMES.OUTBOUND_EMAIL, { clientID: 'already sent' }, null, { lockedAt: null, lastRunAt: past(), lastFinishedAt: past() }),
        savedByV5(JOB_NAMES.OUTBOUND_EMAIL, { clientID: 'gave up' }, null, { lockedAt: null, failCount: 1, failReason: 'x', failedAt: past(), lastRunAt: past(), lastFinishedAt: past() }),
        savedByV5(JOB_NAMES.SOCIAL_POST, { clientId: 'A', postId: 'later' }, later()),
      ]);
      await start();
      await until(() => ran.length >= 8, 'eight jobs');
      await wait(2300); // two more polls
      await stopJobScheduler();
      await start(); // and a restart
      await wait(1500);
      for (const [, what, data] of due) {
        assert.deepStrictEqual(ran.filter(([w]) => w === what), [[what, data]], what);
      }
      assert.deepStrictEqual(ran.filter(([w]) => w === 'notify retry'), [['notify retry', { kind: 'order', opts: { a: 1 }, attempt: 3 }]]);
      assert.strictEqual(ran.length, 8, 'nothing else ran');
      const post = await jobs.findOne({ 'data.postId': 'later' });
      assert(post.nextRunAt > new Date() && !post.lockedAt, 'the later post is still waiting');
    });

    await check('a job another server is busy with is left alone until its lock expires', async () => {
      await quietRepeats();
      await jobs.insertMany([
        savedByV5(JOB_NAMES.SOCIAL_POST, { postId: 'busy' }, null, { lockedAt: new Date(), lastRunAt: new Date() }),
        savedByV5(JOB_NAMES.OUTBOUND_EMAIL, { clientID: 'busy' }, past(), { lockedAt: new Date(Date.now() - 9 * 60 * 1000) }),
        savedByV5(JOB_NAMES.OUTBOUND_EMAIL, { clientID: 'crashed' }, past(), { lockedAt: new Date(Date.now() - 11 * 60 * 1000) }),
      ]);
      await start();
      await until(() => ran.length, 'the crashed job');
      await wait(1500);
      assert.deepStrictEqual(ran.map(([w, d]) => [w, d.clientID]), [['email', 'crashed']]);
    });

    await check('a job that is due starts as soon as it is saved, without waiting for the next poll', async () => {
      await quietRepeats();
      process.env.AGENDA_PROCESS_EVERY = '1 minute';
      await start();
      await wait(500);
      const { usageBillingQueue } = require('../queues/saasQueues');
      const saved = await usageBillingQueue.add('usage', { clientId: 'A', sourceRef: 'now' });
      assert.match(saved.id, /^[0-9a-f]{24}$/);
      await until(() => times('usage') === 1, 'the new job', 3000);
      await getAgenda().create(JOB_NAMES.SOCIAL_POST, { postId: 'soon' }).schedule(new Date(Date.now() + 1500)).save();
      await wait(700);
      assert.strictEqual(times('social post'), 0, 'not early');
      await until(() => times('social post') === 1, 'the job due in 1.5 seconds', 3000);
    });

    await check('the same job added twice is kept once', async () => {
      await quietRepeats();
      onRun = () => wait(400);
      const { usageBillingQueue } = require('../queues/saasQueues');
      process.env.AGENDA_PROCESS_EVERY = '1 minute';
      await start();
      await Promise.all([1, 2].map((n) => usageBillingQueue.add('usage', { clientId: 'B', sourceRef: `other-${n}` })));
      await usageBillingQueue.add('usage', { clientId: 'A', sourceRef: 'same' });
      await usageBillingQueue.add('usage', { clientId: 'A', sourceRef: 'same' });
      assert.strictEqual(await jobs.countDocuments({ 'data.sourceRef': 'same' }), 1);
      assert.strictEqual(await jobs.countDocuments({ name: JOB_NAMES.SAAS_USAGE }), 3);
      await until(() => times('usage') >= 3, 'three usage jobs');
      const { queueBatchEvents, queueEvent } = require('../queues/eventQueue');
      const [batch] = await queueBatchEvents([{ a: 1 }, { a: 2 }], 'A');
      const single = await queueEvent({ _id: 'e1' }, 'A');
      assert.match(batch.id, /^[0-9a-f]{24}$/);
      assert.match(single.id, /^[0-9a-f]{24}$/);
      await until(() => times('events') === 2, 'the event jobs');
      assert.deepStrictEqual(ran.filter(([w]) => w === 'events').map(([, d]) => d.events.length).sort(), [1, 2]);
    });

    await check('a failed job is tried again later as a new job, and stops after the last try', async () => {
      await quietRepeats();
      onRun = async () => { throw new Error('mail server away'); };
      await jobs.insertMany([
        savedByV5(JOB_NAMES.OUTBOUND_EMAIL, { clientID: 'A', _attempt: 1 }, past()),
        savedByV5(JOB_NAMES.SAAS_USAGE, { clientId: 'A', sourceRef: 'last', _attempt: 5 }, past()),
        savedByV5(JOB_NAMES.SOCIAL_POST, { postId: 'approved', _attempt: 2 }, past()),
      ]);
      await start();
      await until(() => ran.length >= 4, 'three tries and one "gave up"');
      await wait(1500);
      assert.strictEqual(times('email'), 1);
      assert.strictEqual(times('social post'), 1, 'an approved post is never tried again');
      assert.strictEqual(times('usage'), 1);
      assert(times('usage gave up') >= 1);
      const next = await jobs.find({ name: JOB_NAMES.OUTBOUND_EMAIL, nextRunAt: { $gt: new Date() } }).toArray();
      assert.strictEqual(next.length, 1);
      assert.strictEqual(next[0].data._attempt, 2);
      const failed = await jobs.findOne({ name: JOB_NAMES.SOCIAL_POST });
      assert.strictEqual(failed.failReason, 'mail server away');
      assert.strictEqual(failed.nextRunAt, null);
      assert.strictEqual(await jobs.countDocuments({ name: { $in: [JOB_NAMES.SOCIAL_POST, JOB_NAMES.SAAS_USAGE] } }), 2);
    });

    await check('cancelling removes that one job and nobody else\'s', async () => {
      await quietRepeats();
      await jobs.insertMany([
        savedByV5(JOB_NAMES.SOCIAL_POST, { clientId: 'A', postId: 'p1' }, later()),
        savedByV5(JOB_NAMES.SOCIAL_POST, { clientId: 'A', postId: 'p2' }, later()),
        savedByV5(JOB_NAMES.SOCIAL_POST, { clientId: 'B', postId: 'p3' }, later()),
        savedByV5(JOB_NAMES.NEWSLETTER_CAMPAIGN, { clientID: 'A', draftId: 'd1' }, later()),
        savedByV5(JOB_NAMES.NEWSLETTER_CAMPAIGN, { clientID: 'B', draftId: 'd2' }, later()),
      ]);
      await start();
      assert.strictEqual(await cancelJobs(JOB_NAMES.SOCIAL_POST, { postId: 'p3', clientId: 'A' }), 0, 'not another client\'s post');
      assert.strictEqual(await cancelJobs(JOB_NAMES.SOCIAL_POST, { postId: 'p1' }), 1);
      assert.strictEqual(await cancelJobs(JOB_NAMES.NEWSLETTER_CAMPAIGN, { draftId: 'd1', clientID: 'A' }), 1);
      const left = (await jobs.find({ type: 'normal' }).toArray()).map((j) => j.data.postId || j.data.draftId).sort();
      assert.deepStrictEqual(left, ['d2', 'p2', 'p3']);
      assert.strictEqual(await jobs.countDocuments({ type: 'single' }), REPEATS.length);
    });

    await check('a restart keeps every repeat job once, with its next and last run times', async () => {
      const next = later();
      const last = past();
      const lockedAt = new Date();
      await jobs.insertMany(REPEATS.map((name) => repeatByV5(name, next, last)));
      await jobs.updateOne({ name: JOB_NAMES.CRM_TASK_REMINDERS }, { $set: { lockedAt } }); // the old server is still running it
      for (let i = 0; i < 3; i++) {
        await start();
        await wait(300);
        await stopJobScheduler();
      }
      const saved = await jobs.find({}).toArray();
      assert.deepStrictEqual(saved.map((j) => j.name).sort(), [...REPEATS].sort());
      for (const job of saved) {
        assert.strictEqual(job.repeatInterval, INTERVALS[job.name]);
        assert.strictEqual(+job.nextRunAt, +next, `${job.name}: next run`);
        assert.strictEqual(+job.lastRunAt, +last, `${job.name}: last run`);
        assert.strictEqual(+(job.lockedAt || 0), job.name === JOB_NAMES.CRM_TASK_REMINDERS ? +lockedAt : 0, `${job.name}: lock`);
      }
      assert.strictEqual(ran.length, 0);
    });

    await check('a repeat job that is due runs once, then waits for its interval', async () => {
      await quietRepeats();
      await jobs.updateOne({ name: JOB_NAMES.MONTHLY_INCLUDED_CREDITS }, { $set: { nextRunAt: past() } });
      await start();
      await until(() => times('monthly credits') === 1, 'monthly credits');
      await wait(2300);
      await stopJobScheduler();
      await start();
      await wait(1300);
      assert.deepStrictEqual(ran.map(([w]) => w), ['monthly credits']);
      const job = await jobs.findOne({ name: JOB_NAMES.MONTHLY_INCLUDED_CREDITS });
      assert.strictEqual(job.repeatInterval, '1 day');
      assert.strictEqual(+job.nextRunAt, +job.lastRunAt + 24 * 60 * 60 * 1000);
      assert(!job.lockedAt);
    });

    await check('an empty database gets each repeat job once, and each runs once', async () => {
      await start();
      await until(() => ran.length >= REPEATS.length, 'the first run of the repeat jobs');
      await wait(1500);
      assert.strictEqual(ran.length, REPEATS.length);
      assert.strictEqual(new Set(ran.map(([w]) => w)).size, REPEATS.length);
      assert.strictEqual(await jobs.countDocuments({}), REPEATS.length);
    });

    await check('stopping during a long job does not make it run again later', async () => {
      process.env.AGENDA_LOCK_MS = '1000'; // the lock is long gone by the time we look
      await quietRepeats();
      onRun = () => wait(2500);
      await jobs.insertOne(savedByV5(JOB_NAMES.NEWSLETTER_CAMPAIGN, { draftId: 'long' }, past()));
      await jobs.insertOne(savedByV5(JOB_NAMES.NEWSLETTER_CAMPAIGN, { draftId: 'next in line' }, past()));
      await start();
      await until(() => ran.length === 1, 'the long job to start');
      const [[, first]] = ran;
      await stopJobScheduler({ waitMs: 200 });
      const job = await jobs.findOne({ 'data.draftId': first.draftId });
      assert(!job.lockedAt && !job.nextRunAt, 'released, with no next run');
      delete process.env.AGENDA_LOCK_MS;
      onRun = async () => {};
      await start();
      await until(() => ran.length === 2, 'the job that had not started yet');
      await wait(2500);
      assert.deepStrictEqual(ran.map(([, d]) => d.draftId).sort(), ['long', 'next in line']);
    });

    await check('stopping waits for a short job to finish, and it does not run twice', async () => {
      await quietRepeats();
      onRun = () => wait(1500);
      await jobs.insertOne(savedByV5(JOB_NAMES.NEWSLETTER_CAMPAIGN, { draftId: 'slow' }, past()));
      await start();
      await until(() => ran.length === 1, 'the slow job to start');
      await stopJobScheduler();
      const job = await jobs.findOne({ 'data.draftId': 'slow' });
      assert(job.lastFinishedAt && !job.lockedAt && !job.nextRunAt, 'saved as finished');
      await start();
      await wait(1500);
      assert.strictEqual(ran.length, 1);
    });

    await check('the queue pages still show the jobs', async () => {
      await quietRepeats();
      await jobs.insertMany([
        savedByV5(JOB_NAMES.OUTBOUND_EMAIL, { clientID: 'A', label: 'invoice', _attempt: 1 }, later()),
        savedByV5(JOB_NAMES.OUTBOUND_EMAIL, { clientID: 'B' }, null, { lockedAt: null, lastRunAt: past(), lastFinishedAt: past() }),
      ]);
      const { getQueueDashboard } = require('../helpers/queueDashboard');
      assert.deepStrictEqual(await scheduler.getRecentJobs(JOB_NAMES.OUTBOUND_EMAIL), [], 'empty before the start');
      await start();
      const stats = await scheduler.getJobStats(JOB_NAMES.OUTBOUND_EMAIL);
      assert.deepStrictEqual(stats, { waiting: 0, active: 0, completed: 1, failed: 0, delayed: 1 });
      assert.strictEqual((await scheduler.getRecentJobs(JOB_NAMES.OUTBOUND_EMAIL)).length, 2);
      const page = await getQueueDashboard({ limitPerQueue: 5 });
      assert.strictEqual(page.scheduler.status, 'running');
      assert(JSON.stringify(page).includes('invoice'));
    });

    await check('if the scheduler cannot start, it says why instead of hanging', async () => {
      await jobs.dropIndexes();
      await jobs.createIndex({ name: 1 }, { name: 'findAndLockNextJobIndex' }); // a different index with the same name
      await assert.rejects(start, /index/i);
      assert.strictEqual(scheduler.isAgendaReady(), false);
      await jobs.dropIndexes();
      await start();
      assert.strictEqual(scheduler.isAgendaReady(), true);
    });
  } finally {
    await stopJobScheduler().catch(() => {});
    await mongoose.connection.getClient().db(DB_NAME).dropDatabase();
    await mongoose.disconnect();
  }
}

(async () => {
  const log = console.log;
  if (!process.env.DEBUG) console.log = (...a) => (/^\s\sok|^job/.test(String(a[0])) ? log(...a) : undefined);
  console.error = console.warn = () => {};
  await offline();
  if (process.env.TEST_MONGODB_URL) await withDatabase(process.env.TEST_MONGODB_URL);
  else log('  --  the database part was skipped: set TEST_MONGODB_URL to a MongoDB on this computer');
  log('job scheduler: all checks passed');
})().catch((err) => {
  process.stderr.write(`${err.stack}\n`);
  process.exit(1);
});
