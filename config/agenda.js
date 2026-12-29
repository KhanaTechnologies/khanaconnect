const mongoose = require('mongoose');
const { Agenda, InMemoryNotificationChannel } = require('agenda');
const { MongoBackend } = require('@agendajs/mongo-backend');

const JOB_NAMES = {
  OUTBOUND_EMAIL: 'outbound-email:send',
  EVENT_BATCH: 'event-processing:batch',
  EVENT_SINGLE: 'event-processing:single',
  SAAS_USAGE: 'saas-usage-billing',
  B2B_WAREHOUSE_LOW_STOCK: 'b2b-warehouse:low-stock-check',
  WHATSAPP_AUTO_REPLY: 'whatsapp-inbox:auto-reply',
  WHATSAPP_BROADCAST: 'whatsapp-inbox:broadcast-send',
  PRODUCT_SALES_EXPIRE: 'products:expire-sales',
  UNPAID_ORDERS_EXPIRE: 'orders:expire-unpaid',
  CRM_TASK_REMINDERS: 'crm:task-reminders',
  NEWSLETTER_CAMPAIGN: 'newsletter-campaign:send',
  SOCIAL_POST: 'meta-social:publish',
  WHATSAPP_WINDOW_ALERT: 'whatsapp-inbox:window-close-alert',
  MONTHLY_INCLUDED_CREDITS: 'billing:monthly-included-credits',
  MONTHLY_VALUE_REPORTS: 'reports:monthly-value',
  WHATSAPP_NOTIFY_RETRY: 'whatsapp:notify-retry',
};

let agendaInstance = null;
const runningJobIds = new Set();

function isSchedulerDisabled() {
  const flag = process.env.JOB_SCHEDULER_DISABLED;
  return flag === '1' || flag === 'true';
}

function getAgenda() {
  if (!agendaInstance) {
    throw new Error('Agenda is not initialized. Call startJobScheduler() after MongoDB connects.');
  }
  return agendaInstance;
}

function isAgendaReady() {
  return agendaInstance != null;
}

/** The collection the jobs are kept in, for the queue pages. Read only: change jobs through Agenda. */
function getJobsCollection() {
  return mongoose.connection
    .getClient()
    .db(process.env.MONGODB_DB_NAME || 'KhanaConnect_ProdDB')
    .collection(process.env.AGENDA_COLLECTION || 'agendaJobs');
}

/**
 * Removes the jobs of one type whose data matches, for example
 * cancelJobs(JOB_NAMES.SOCIAL_POST, { postId }). Always use this, never agenda.cancel():
 * Agenda 6 ignores filters it doesn't know, such as 'data.postId', and would then remove
 * every job of that type, for every client. So a missing or empty value is refused here.
 */
async function cancelJobs(jobName, data) {
  const values = data && typeof data === 'object' ? Object.values(data) : [];
  if (!Object.values(JOB_NAMES).includes(jobName) || !values.length || !values.every((v) => typeof v === 'string' && v)) {
    throw new Error('cancelJobs needs a job type and the exact data of the job to cancel');
  }
  return getAgenda().cancel({ name: jobName, data });
}

async function scheduleRetry(agenda, jobName, data, attempt, options = {}) {
  const maxAttempts = options.maxAttempts ?? 3;
  if (attempt >= maxAttempts) {
    throw new Error(`Max attempts (${maxAttempts}) exceeded for ${jobName}`);
  }

  const baseDelay = options.baseDelayMs ?? 5000;
  const delay = Math.min(baseDelay * Math.pow(2, Math.max(0, attempt - 1)), options.maxDelayMs ?? 600000);

  const job = agenda.create(jobName, { ...data, _attempt: attempt + 1 });
  job.schedule(new Date(Date.now() + delay));
  await job.save();
  return job;
}

async function getJobStats(jobName) {
  if (!agendaInstance) {
    return { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 };
  }

  const col = getJobsCollection();
  const now = new Date();

  const [waiting, active, failed, delayed, completed] = await Promise.all([
    col.countDocuments({
      name: jobName,
      disabled: { $ne: true },
      lockedAt: null,
      failedAt: null,
      lastFinishedAt: null,
      nextRunAt: { $lte: now },
    }),
    col.countDocuments({ name: jobName, lockedAt: { $ne: null } }),
    col.countDocuments({ name: jobName, failedAt: { $ne: null }, lastFinishedAt: null }),
    col.countDocuments({
      name: jobName,
      failedAt: null,
      lastFinishedAt: null,
      nextRunAt: { $gt: now },
    }),
    col.countDocuments({ name: jobName, lastFinishedAt: { $ne: null } }),
  ]);

  return { waiting, active, completed, failed, delayed };
}

async function getRecentJobs(jobName, limit = 10) {
  if (!agendaInstance) return [];

  const docs = await getJobsCollection()
    .find({ name: jobName })
    .sort({ lastModifiedAt: -1, _id: -1 })
    .limit(limit)
    .toArray();

  return docs.map((doc) => ({
    id: String(doc._id),
    name: doc.name,
    data: {
      clientId: doc.data?.clientId || doc.data?.clientID,
      eventCount: doc.data?.events?.length || (doc.data?.event ? 1 : 0),
    },
    attempts: doc.failCount || doc.data?._attempt || 0,
    timestamp: (doc.lastModifiedAt || doc.nextRunAt || new Date()).toISOString(),
    failedReason: doc.failReason || null,
  }));
}

function registerJobHandlers(agenda) {
  const { processEventBatch } = require('../jobs/handlers/processEventBatch');
  const { deliverOutboundEmail } = require('../jobs/handlers/deliverOutboundEmail');
  const {
    processSaasUsageBilling,
    markSaasUsageBillingFailed,
  } = require('../jobs/handlers/processSaasUsageBilling');
  const { processB2bWarehouseLowStock } = require('../jobs/handlers/processB2bWarehouseLowStock');
  const { processWhatsAppAutoReply } = require('../jobs/handlers/processWhatsAppAutoReply');
  const { processWhatsAppBroadcast } = require('../jobs/handlers/processWhatsAppBroadcast');
  const { expireEndedProductSales } = require('../helpers/expireProductSales');
  const { expireAbandonedUnpaidOrders } = require('../helpers/expireUnpaidOrders');
  const { processCrmTaskReminders } = require('../jobs/handlers/processCrmTaskReminders');
  const { processNewsletterCampaign } = require('../jobs/handlers/processNewsletterCampaign');
  const { processScheduledSocialPost } = require('../jobs/handlers/processScheduledSocialPost');
  const { processWhatsAppWindowCloseAlerts } = require('../jobs/handlers/processWhatsAppWindowCloseAlerts');
  const { processMonthlyIncludedCredits } = require('../jobs/handlers/processMonthlyIncludedCredits');
  const { processMonthlyValueReports } = require('../jobs/handlers/processMonthlyValueReports');

  // Agenda 6 takes the options last.
  const define = (name, options, handler) => agenda.define(name, handler, options);

  define(
    JOB_NAMES.EVENT_BATCH,
    {
      concurrency: Number(process.env.EVENT_WORKER_CONCURRENCY || 5),
      lockLifetime: Number(process.env.AGENDA_LOCK_MS || 10 * 60 * 1000),
    },
    async (job) => {
      const data = job.attrs.data || {};
      const attempt = data._attempt || 1;
      try {
        return await processEventBatch(data);
      } catch (err) {
        const maxAttempts = 3;
        if (attempt < maxAttempts) {
          await scheduleRetry(agenda, JOB_NAMES.EVENT_BATCH, data, attempt, {
            maxAttempts,
            baseDelayMs: 5000,
          });
          console.warn(
            `event-processing batch retry scheduled (${attempt}/${maxAttempts}) for client ${data.clientId}`
          );
          return;
        }
        throw err;
      }
    }
  );

  define(
    JOB_NAMES.EVENT_SINGLE,
    { concurrency: Number(process.env.EVENT_WORKER_CONCURRENCY || 5) },
    async (job) => {
      const { event, clientId } = job.attrs.data || {};
      return processEventBatch({ events: [event], clientId });
    }
  );

  define(
    JOB_NAMES.OUTBOUND_EMAIL,
    {
      concurrency: Number(process.env.EMAIL_OUTBOX_WORKER_CONCURRENCY || 3),
      lockLifetime: Number(process.env.AGENDA_LOCK_MS || 10 * 60 * 1000),
    },
    async (job) => {
      const data = job.attrs.data || {};
      const attempt = data._attempt || 1;
      try {
        return await deliverOutboundEmail(data);
      } catch (err) {
        const maxAttempts = Number(process.env.EMAIL_OUTBOX_JOB_ATTEMPTS || 8);
        if (attempt < maxAttempts) {
          await scheduleRetry(agenda, JOB_NAMES.OUTBOUND_EMAIL, data, attempt, {
            maxAttempts,
            baseDelayMs: Number(process.env.EMAIL_OUTBOX_BACKOFF_MS || 60000),
          });
          console.warn(
            `outbound-email retry scheduled (${attempt}/${maxAttempts}) for client ${data.clientID}`
          );
          return;
        }
        throw err;
      }
    }
  );

  define(
    JOB_NAMES.SAAS_USAGE,
    { concurrency: Number(process.env.SAAS_USAGE_WORKER_CONCURRENCY || 5) },
    async (job) => {
      const data = job.attrs.data || {};
      const attempt = data._attempt || 1;
      try {
        return await processSaasUsageBilling(data);
      } catch (err) {
        const maxAttempts = 5;
        if (attempt < maxAttempts) {
          await scheduleRetry(agenda, JOB_NAMES.SAAS_USAGE, data, attempt, {
            maxAttempts,
            baseDelayMs: 2000,
          });
          return;
        }
        await markSaasUsageBillingFailed(data, err.message);
        throw err;
      }
    }
  );

  define(
    JOB_NAMES.B2B_WAREHOUSE_LOW_STOCK,
    { concurrency: 1, lockLifetime: 15 * 60 * 1000 },
    async () => processB2bWarehouseLowStock()
  );

  define(
    JOB_NAMES.WHATSAPP_AUTO_REPLY,
    { concurrency: 3, lockLifetime: 5 * 60 * 1000 },
    async (job) => processWhatsAppAutoReply(job.attrs.data || {})
  );

  define(
    JOB_NAMES.WHATSAPP_BROADCAST,
    {
      concurrency: Number(process.env.WHATSAPP_BROADCAST_CONCURRENCY || 1),
      lockLifetime: 5 * 60 * 1000,
    },
    async (job) => processWhatsAppBroadcast(job.attrs.data || {})
  );

  define(
    JOB_NAMES.PRODUCT_SALES_EXPIRE,
    { concurrency: 1, lockLifetime: 10 * 60 * 1000 },
    async () => expireEndedProductSales()
  );

  define(
    JOB_NAMES.UNPAID_ORDERS_EXPIRE,
    { concurrency: 1, lockLifetime: 15 * 60 * 1000 },
    async () => expireAbandonedUnpaidOrders()
  );

  define(
    JOB_NAMES.CRM_TASK_REMINDERS,
    { concurrency: 1, lockLifetime: 5 * 60 * 1000 },
    async () => processCrmTaskReminders()
  );

  define(
    JOB_NAMES.WHATSAPP_WINDOW_ALERT,
    { concurrency: 1, lockLifetime: 10 * 60 * 1000 },
    async () => processWhatsAppWindowCloseAlerts()
  );

  define(
    JOB_NAMES.MONTHLY_INCLUDED_CREDITS,
    { concurrency: 1, lockLifetime: 30 * 60 * 1000 },
    async () => processMonthlyIncludedCredits()
  );

  define(
    JOB_NAMES.NEWSLETTER_CAMPAIGN,
    {
      concurrency: Number(process.env.NEWSLETTER_CAMPAIGN_CONCURRENCY || 1),
      lockLifetime: Number(process.env.AGENDA_LOCK_MS || 30 * 60 * 1000),
    },
    async (job) => {
      const data = job.attrs.data || {};
      const attempt = data._attempt || 1;
      try {
        return await processNewsletterCampaign(data);
      } catch (err) {
        const maxAttempts = 2;
        if (attempt < maxAttempts) {
          await scheduleRetry(agenda, JOB_NAMES.NEWSLETTER_CAMPAIGN, data, attempt, {
            maxAttempts,
            baseDelayMs: 60000,
          });
          console.warn(
            `newsletter-campaign retry scheduled (${attempt}/${maxAttempts}) for draft ${data.draftId}`
          );
          return;
        }
        throw err;
      }
    }
  );

  define(
    JOB_NAMES.SOCIAL_POST,
    {
      concurrency: Number(process.env.SOCIAL_POST_CONCURRENCY || 1),
      lockLifetime: Number(process.env.AGENDA_LOCK_MS || 30 * 60 * 1000),
    },
    async (job) => {
      const data = job.attrs.data || {};
      const attempt = data._attempt || 1;
      const maxAttempts = 2;
      try {
        return await processScheduledSocialPost(data, { isLastAttempt: attempt >= maxAttempts });
      } catch (err) {
        if (attempt < maxAttempts) {
          await scheduleRetry(agenda, JOB_NAMES.SOCIAL_POST, data, attempt, {
            maxAttempts,
            baseDelayMs: 60000,
          });
          return;
        }
        throw err;
      }
    }
  );

  // Retry of an automatic order/booking WhatsApp that failed for a temporary reason.
  // safeNotify schedules the next attempt itself, so this never throws.
  define(
    JOB_NAMES.WHATSAPP_NOTIFY_RETRY,
    { concurrency: 2, lockLifetime: 5 * 60 * 1000 },
    async (job) => {
      const { kind, opts, attempt } = job.attrs.data || {};
      if (!kind || !opts) return;
      const WhatsAppService = require('../services/saas/WhatsAppService');
      await WhatsAppService.safeNotify(kind, opts, { attempt: Number(attempt) || 2 });
    }
  );

  define(
    JOB_NAMES.MONTHLY_VALUE_REPORTS,
    { concurrency: 1, lockLifetime: Number(process.env.AGENDA_LOCK_MS || 30 * 60 * 1000) },
    async () => processMonthlyValueReports()
  );

  agenda.on('start', (job) => {
    runningJobIds.add(String(job.attrs._id));
    if (job.attrs.name === JOB_NAMES.OUTBOUND_EMAIL) {
      console.log(`📤 Outbound email job ${job.attrs._id} started`);
    }
  });

  agenda.on('complete', (job) => runningJobIds.delete(String(job.attrs._id)));

  agenda.on('success', (job) => {
    if (job.attrs.name === JOB_NAMES.OUTBOUND_EMAIL) {
      console.log(`✅ Outbound email job ${job.attrs._id} sent`);
    }
    if (job.attrs.name === JOB_NAMES.EVENT_BATCH) {
      console.log(`✅ Event batch job ${job.attrs._id} completed for client ${job.attrs.data?.clientId}`);
    }
    if (job.attrs.name === JOB_NAMES.SAAS_USAGE) {
      console.log(`✅ SaaS usage job ${job.attrs._id} completed`);
    }
  });

  // Without this, Agenda 6 swallows its own errors (such as a lost database connection).
  agenda.on('error', (err) => {
    console.error('❌ Job scheduler error:', err?.message || err);
  });

  agenda.on('fail', (err, job) => {
    console.error(`❌ Job ${job.attrs._id} (${job.attrs.name}) failed:`, err.message);
    if (job.attrs.name === JOB_NAMES.SAAS_USAGE) {
      markSaasUsageBillingFailed(job.attrs.data || {}, err.message).catch(() => {});
    }
  });
}

async function startJobScheduler() {
  if (isSchedulerDisabled()) {
    console.log('⏭️ Job scheduler disabled (JOB_SCHEDULER_DISABLED)');
    return null;
  }

  if (!mongoose.connection.readyState) {
    throw new Error('MongoDB must be connected before starting Agenda');
  }

  if (agendaInstance) {
    return agendaInstance;
  }

  const jobsCollection = getJobsCollection();
  const backend = new MongoBackend({
    mongo: mongoose.connection.getClient().db(jobsCollection.dbName), // shares the app's connection
    collection: jobsCollection.collectionName,
  });
  // Agenda connects by itself too, but if that fails, start() waits forever. Here it fails with a reason.
  await backend.connect();

  agendaInstance = new Agenda({
    backend,
    // Starts a job that is due as soon as it is saved. Agenda 6 otherwise leaves it for the next poll.
    notificationChannel: new InMemoryNotificationChannel(),
    // Each poll runs one MongoDB find-and-lock per job type (14 of them). At 5 seconds that was
    // ~240k queries/day — ~5 GB/month of Render "service-initiated" bandwidth on its own.
    // Jobs this server creates still start immediately (Agenda runs a just-saved job that is due
    // before the next poll), and each poll looks ahead to run upcoming jobs on time.
    processEvery: process.env.AGENDA_PROCESS_EVERY || '1 minute',
    maxConcurrency: Number(process.env.AGENDA_MAX_CONCURRENCY || 20),
    defaultConcurrency: Number(process.env.AGENDA_DEFAULT_CONCURRENCY || 5),
    defaultLockLifetime: Number(process.env.AGENDA_LOCK_MS || 10 * 60 * 1000),
  });

  registerJobHandlers(agendaInstance);
  await agendaInstance.start();

  const lowStockInterval = process.env.B2B_WAREHOUSE_ALERT_INTERVAL || '6 hours';
  await agendaInstance.every(lowStockInterval, JOB_NAMES.B2B_WAREHOUSE_LOW_STOCK, {});
  console.log(`📦 B2B warehouse low-stock job scheduled every ${lowStockInterval}`);

  const salesExpireInterval = process.env.PRODUCT_SALES_EXPIRE_INTERVAL || '1 hour';
  await agendaInstance.every(salesExpireInterval, JOB_NAMES.PRODUCT_SALES_EXPIRE, {});
  console.log(`🏷️ Product sales expire job scheduled every ${salesExpireInterval}`);

  const unpaidExpireInterval = process.env.UNPAID_ORDER_EXPIRE_INTERVAL || '30 minutes';
  await agendaInstance.every(unpaidExpireInterval, JOB_NAMES.UNPAID_ORDERS_EXPIRE, {});
  console.log(`🛒 Unpaid order expire job scheduled every ${unpaidExpireInterval}`);

  const crmReminderInterval = process.env.CRM_TASK_REMINDER_INTERVAL || '15 minutes';
  await agendaInstance.every(crmReminderInterval, JOB_NAMES.CRM_TASK_REMINDERS, {});
  console.log(`🗂️ CRM reminder job scheduled every ${crmReminderInterval}`);

  const waWindowAlertInterval = process.env.WHATSAPP_WINDOW_ALERT_INTERVAL || '15 minutes';
  await agendaInstance.every(waWindowAlertInterval, JOB_NAMES.WHATSAPP_WINDOW_ALERT, {});
  console.log(`📱 WhatsApp window-close alert job scheduled every ${waWindowAlertInterval}`);

  const monthlyCreditsInterval = process.env.MONTHLY_INCLUDED_CREDITS_INTERVAL || '1 day';
  await agendaInstance.every(monthlyCreditsInterval, JOB_NAMES.MONTHLY_INCLUDED_CREDITS, {});
  console.log(`💳 Monthly included credits job scheduled every ${monthlyCreditsInterval}`);

  const valueReportInterval = process.env.MONTHLY_VALUE_REPORT_INTERVAL || '6 hours';
  await agendaInstance.every(valueReportInterval, JOB_NAMES.MONTHLY_VALUE_REPORTS, {});
  console.log(`📈 Monthly value report job scheduled every ${valueReportInterval}`);

  console.log('✅ MongoDB job scheduler (Agenda) started');
  return agendaInstance;
}

/**
 * Stops taking new jobs and gives the running ones time to finish (Render allows 30 seconds in all).
 * A job that is still busy after that is unlocked, so it is not started again from the beginning:
 * a newsletter would otherwise go out twice. Agenda 6 leaves such a job locked, and another server
 * would run it again once the lock expires.
 */
async function stopJobScheduler({ waitMs = 15000 } = {}) {
  if (!agendaInstance) return;
  const agenda = agendaInstance;
  await agenda.drain({ timeout: waitMs, closeConnection: false });
  if (runningJobIds.size) {
    console.warn(`Stopped while ${runningJobIds.size} job(s) were still busy; they will not be repeated`);
    await agenda.db.unlockJobs([...runningJobIds]);
    runningJobIds.clear();
  }
  agendaInstance = null;
  console.log('Job scheduler stopped');
}

module.exports = {
  JOB_NAMES,
  getAgenda,
  isAgendaReady,
  isSchedulerDisabled,
  startJobScheduler,
  stopJobScheduler,
  getJobsCollection,
  cancelJobs,
  getJobStats,
  getRecentJobs,
};
