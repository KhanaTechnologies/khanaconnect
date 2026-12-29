/**
 * One client's month in totals, for the monthly report Khana makes for them:
 * the shop and bookings, visits to the site, and their Meta ads.
 *
 * Totals only: no customer, order or booking is named. Each part stands alone, so when Meta
 * doesn't answer the shop numbers still come through, and what is missing is said, never sent as 0.
 */
const TrackingEvent = require('../models/TrackingEvent');
const Client = require('../models/client');
const { buildValueReport } = require('../helpers/valueReport');
const MetaAdsService = require('./saas/MetaAdsService');

const MONTHS_BACK = 13;
const MAX_CAMPAIGNS = 20;
const QUERY_MS = 15 * 1000;
const KEEP_THIS_MONTH_MS = 30 * 60 * 1000;
const KEEP_PAST_MONTH_MS = 6 * 60 * 60 * 1000;
const MAX_KEPT = 200;

const kept = new Map(); // `${clientID} ${month}` -> { until, value: Promise }

const count = (n) => Math.max(0, Math.round(Number(n) || 0));
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** '2026-12' as { key, from, to, soFar }, or null when it isn't a month we report on. Months are UTC, like the monthly email. */
function monthRange(key, now = new Date()) {
  const m = /^(20\d\d)-(0[1-9]|1[0-2])$/.exec(String(key || ''));
  if (!m) return null;
  const from = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
  const to = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
  const oldest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MONTHS_BACK, 1));
  if (from > now || from < oldest) return null;
  return { key, from, to: to > now ? now : to, soFar: to > now };
}

async function siteTotals(clientID, from, to) {
  const [row] = await TrackingEvent.aggregate([
    { $match: { clientID, timestamp: { $gte: from, $lt: to }, eventType: 'PAGE_VIEW' } },
    { $group: { _id: '$sessionId', views: { $sum: 1 } } },
    { $group: { _id: null, visits: { $sum: 1 }, pageViews: { $sum: '$views' } } },
  ]).option({ maxTimeMS: QUERY_MS, allowDiskUse: true });
  return { visits: count(row?.visits), pageViews: count(row?.pageViews) };
}

const adNumbers = (r) => ({
  spend: money(r.spend),
  reach: count(r.reach),
  impressions: count(r.impressions),
  clicks: count(r.clicks),
  results: count(r.results),
  resultLabel: String(r.resultLabel || '').slice(0, 60),
});

/** null when the client has no ad account. Throws when Meta didn't give the account's totals. */
async function adTotals(clientID, month) {
  const client = await Client.findOne({ clientID }).select('metaAds.adAccountId').lean();
  if (!client?.metaAds?.adAccountId) return null;
  const got = await MetaAdsService.getInsights(clientID, { month });
  if (!got?.account) throw new Error('Meta gave no account totals');
  return {
    currency: String(got.currency || 'ZAR').slice(0, 3),
    ...adNumbers(got.account),
    campaigns: (got.campaigns || [])
      .slice(0, MAX_CAMPAIGNS)
      .map((c) => ({ name: String(c.name || 'Campaign').slice(0, 120), ...adNumbers(c) })),
  };
}

async function build(clientID, range) {
  const [shop, site, ads] = await Promise.allSettled([
    buildValueReport(clientID, range.from, range.to),
    siteTotals(clientID, range.from, range.to),
    adTotals(clientID, range.key),
  ]);
  const missing = [];
  const part = (name, settled) => {
    if (settled.status === 'fulfilled') return settled.value;
    console.warn(`[client report] ${name} not read for ${clientID}: ${settled.reason?.name || 'Error'}`);
    missing.push(name);
    return null;
  };
  const sales = part('shop', shop);
  return {
    month: range.key,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    soFar: range.soFar,
    shop: sales && {
      orders: count(sales.orders.count),
      sales: money(sales.orders.revenue),
      bookings: count(sales.bookings.count),
      recoveredCarts: count(sales.recoveredCarts.count),
      recoveredSales: money(sales.recoveredCarts.revenue),
    },
    site: part('site', site),
    ads: part('ads', ads),
    missing,
  };
}

/** The report, kept for a while so asking twice doesn't ask Meta twice. One with a part missing isn't kept. */
function getClientReport(clientID, range) {
  const id = `${clientID} ${range.key}`;
  const old = kept.get(id);
  if (old && old.until > Date.now()) return old.value;
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value);
  const value = build(clientID, range);
  kept.delete(id);
  kept.set(id, { until: Date.now() + (range.soFar ? KEEP_THIS_MONTH_MS : KEEP_PAST_MONTH_MS), value });
  const drop = () => {
    if (kept.get(id)?.value === value) kept.delete(id);
  };
  value.then((r) => r.missing.length && drop(), drop);
  return value;
}

module.exports = { getClientReport, monthRange };
