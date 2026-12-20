/**
 * Pure helpers for the admin ad tips: map Meta ad sets and build the rules' snapshot.
 * Kept apart from MetaAdTipsService so tests can load them without queues or Meta.
 */
const THRESHOLDS = require('../../config/adTipsThresholds');
const { summariseResults } = require('../../helpers/metaAdResults');

/** Meta budgets are in the currency's minor unit (cents). */
function mapAdSet(r) {
  const cents = Number(r.daily_budget);
  return {
    id: String(r.id || ''),
    name: String(r.name || 'Ad set'),
    campaignId: String(r.campaign_id || ''),
    status: String(r.effective_status || '').toUpperCase(),
    dailyBudget: Number.isFinite(cents) && cents > 0 ? cents / 100 : 0,
    learningStatus: r.learning_stage_info?.status ? String(r.learning_stage_info.status).toUpperCase() : '',
    learningConversions:
      r.learning_stage_info?.conversions != null ? Number(r.learning_stage_info.conversions) : null,
    createdTime: r.created_time || null,
    whatsappStatus: Array.isArray(r.targeting?.whatsapp_positions)
      ? r.targeting.whatsapp_positions.map((p) => String(p).toLowerCase()).includes('status')
      : false,
    userAgeUnknown: typeof r.targeting?.user_age_unknown === 'boolean' ? r.targeting.user_age_unknown : null,
  };
}

/** Pure: one insights row broken down by publisher_platform + platform_position. */
function mapPlacementRow(r) {
  const platform = String(r.publisher_platform || '').toLowerCase();
  const position = String(r.platform_position || '').toLowerCase();
  const impressions = Number(r.impressions) || 0;
  const clicks = Number(r.clicks) || 0;
  const spend = Number(r.spend) || 0;
  const summary = summariseResults(r.actions, spend);
  return {
    key: `${platform}:${position}`,
    platform,
    position,
    spend,
    impressions,
    clicks,
    reach: Number(r.reach) || 0,
    ctr: impressions ? (clicks / impressions) * 100 : 0,
    results: summary.results,
    resultKey: summary.resultKey,
    costPerResult: summary.costPerResult,
  };
}

/** Pure: shape getInsights output + ad sets + client into the rules' snapshot. */
function buildSnapshot({ insights, adsets, client, placements, now }) {
  return {
    currency: insights?.currency || THRESHOLDS.currency,
    label: insights?.label || '',
    account: insights?.account || {},
    campaigns: Array.isArray(insights?.campaigns) ? insights.campaigns : [],
    daily: Array.isArray(insights?.daily) ? insights.daily : [],
    adsets: Array.isArray(adsets) ? adsets : [],
    tracking: { pixelLinked: !!client?.metaAds?.pixelId },
    placements: Array.isArray(placements) ? placements : [],
    now,
  };
}

module.exports = { mapAdSet, mapPlacementRow, buildSnapshot };
