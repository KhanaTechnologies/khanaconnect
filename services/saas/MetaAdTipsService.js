/**
 * Admin-only ad tips for one client: pull the client's ad numbers (read-only, ads_read),
 * then run the rules in adTipsRules.js. Never creates, edits or spends anything on Meta.
 */
const Client = require('../../models/client');
const MetaAdsService = require('./MetaAdsService');
const { buildAdTips } = require('./adTipsRules');
const { mapAdSet, mapPlacementRow, buildSnapshot } = require('./adTipsSnapshot');
const { withMinGraphVersion } = require('../../helpers/metaWhatsAppStatus');
const THRESHOLDS = require('../../config/adTipsThresholds');
const { metaCampaignCapStatus } = require('../../helpers/clientPlan');

const META_GRAPH_BASE = process.env.META_GRAPH_BASE || 'https://graph.facebook.com/v26.0';

function formatGraphError(err) {
  const fb = err?.response?.data?.error;
  return fb?.error_user_msg || fb?.message || err?.message || 'Meta request failed';
}

/** Ad sets with budgets and learning status. Read-only GET. */
async function fetchAdSets(adAccountId, token) {
  const axios = require('axios');
  const res = await axios.get(`${META_GRAPH_BASE}/act_${adAccountId}/adsets`, {
    params: {
      access_token: token,
      fields: 'id,name,campaign_id,effective_status,daily_budget,lifetime_budget,learning_stage_info,created_time,targeting{whatsapp_positions,user_age_unknown,publisher_platforms}',
      limit: 100,
      effective_status: JSON.stringify(['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'IN_PROCESS', 'WITH_ISSUES']),
    },
    timeout: 20000,
  });
  const rows = Array.isArray(res.data?.data) ? res.data.data : [];
  return rows.map(mapAdSet);
}

/**
 * Spend and results per placement (publisher_platform + platform_position). Read-only GET on v26+,
 * where WhatsApp Status shows up as whatsapp / status.
 */
async function fetchPlacements(adAccountId, token, { days, month, preset }) {
  const axios = require('axios');
  const window = MetaAdsService.resolveInsightsWindow({ days, month, preset });
  const res = await axios.get(`${withMinGraphVersion(META_GRAPH_BASE)}/act_${adAccountId}/insights`, {
    params: {
      access_token: token,
      level: 'account',
      fields: 'spend,impressions,clicks,reach,actions',
      breakdowns: 'publisher_platform,platform_position',
      limit: 100,
      ...MetaAdsService.insightsGraphDateParams(window),
    },
    timeout: 20000,
  });
  const rows = Array.isArray(res.data?.data) ? res.data.data : [];
  return rows.map(mapPlacementRow);
}

async function getAdTipsForClient(clientId, { days = 30, month = '', preset = '' } = {}) {
  // Lean: encrypted fields (token, pixel id) come back as ciphertext — only used for "is it set".
  const client = await Client.findOne({ clientID: clientId })
    .select('clientID companyName subscription metaAds.pixelId metaAds.adAccountId metaAds.adAccountName metaAds.campaigns metaAds.accessToken')
    .lean();
  if (!client) {
    const err = new Error('Client not found');
    err.status = 404;
    throw err;
  }
  if (!client.metaAds?.accessToken || !client.metaAds?.adAccountId) {
    return {
      clientId,
      companyName: client.companyName || clientId,
      connected: false,
      tips: [],
      summary: { critical: 0, warning: 0, info: 0 },
      message: 'This client has not connected Facebook or selected an ad account yet.',
      campaignCap: metaCampaignCapStatus(client),
      thresholds: THRESHOLDS,
    };
  }

  const insights = await MetaAdsService.getInsights(clientId, { days, month, preset });
  const warnings = [...(insights.warnings || [])];

  let adsets = [];
  let placements = [];
  let token = '';
  try {
    // Lean reads skip the decrypt getter, so load the token through the normal loader.
    const full = await MetaAdsService.loadClientWithMeta(clientId, { refreshToken: false });
    token = String(full.metaAds.accessToken);
    adsets = await fetchAdSets(insights.adAccountId, token);
  } catch (err) {
    warnings.push(`Ad sets could not be read (budget and learning tips skipped): ${formatGraphError(err)}`);
  }
  if (token) {
    try {
      placements = await fetchPlacements(insights.adAccountId, token, { days, month, preset });
    } catch (err) {
      warnings.push(`Placement numbers could not be read (WhatsApp Status tips skipped): ${formatGraphError(err)}`);
    }
  }

  const snapshot = buildSnapshot({ insights, adsets, client, placements });
  const { tips, summary, moneyRulesSkipped } = buildAdTips(snapshot);
  if (moneyRulesSkipped) {
    warnings.push(
      `Ad account bills in ${snapshot.currency}; CPM, budget and spend thresholds are set in ${THRESHOLDS.currency}, so those tips were skipped.`
    );
  }

  return {
    clientId,
    companyName: client.companyName || clientId,
    connected: true,
    adAccountId: insights.adAccountId,
    adAccountName: insights.adAccountName,
    label: insights.label,
    since: insights.since,
    until: insights.until,
    currency: snapshot.currency,
    account: insights.account,
    campaigns: insights.campaigns,
    daily: insights.daily,
    adsets,
    placements,
    tips,
    summary,
    warnings,
    campaignCap: metaCampaignCapStatus(client),
    thresholds: THRESHOLDS,
  };
}

/** Clients with Meta connected, for the admin picker. */
async function listClientsWithAds() {
  const rows = await Client.find({ 'metaAds.accessToken': { $exists: true, $ne: '' } })
    .select('clientID companyName subscription.plan metaAds.adAccountId metaAds.adAccountName metaAds.pixelId')
    .lean();
  return rows
    .map((c) => ({
      clientId: c.clientID,
      companyName: c.companyName || c.clientID,
      plan: c.subscription?.plan || 'starter',
      adAccountId: c.metaAds?.adAccountId || '',
      adAccountName: c.metaAds?.adAccountName || '',
      pixelLinked: !!c.metaAds?.pixelId,
    }))
    .sort((a, b) => String(a.companyName).localeCompare(String(b.companyName)));
}

module.exports = { getAdTipsForClient, listClientsWithAds, buildSnapshot, mapAdSet };
