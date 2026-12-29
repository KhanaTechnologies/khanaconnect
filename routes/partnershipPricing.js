const express = require('express');
const jwt = require('jsonwebtoken');
const PartnershipPricingConfig = require('../models/PartnershipPricingConfig');
const Client = require('../models/client');
const { resolvePlatformAdmin } = require('../middleware/requireAdmin');
const { wrapRoute } = require('../helpers/failureEmail');
const { verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const {
  PRICING_CONFIG_VERSION,
  DEFAULT_PARTNERSHIP_PRICING,
  mergePartnershipPricing,
  sanitizePublicPricing,
} = require('../helpers/partnershipPricingDefaults');
const { fixMojibakeDeep, repairConfigText, PRICING_TEXT_FIELDS } = require('../helpers/fixMojibake');

const router = express.Router();

function needsPricingMigration(doc) {
  if (!doc) return true;
  if ((doc.pricingConfigVersion || 0) < PRICING_CONFIG_VERSION) return true;
  const tierIds = new Set((doc.tiers || []).map((t) => t.id));
  const required = ['starter', 'launch', 'growth', 'scale', 'enterprise'];
  return required.some((id) => !tierIds.has(id));
}

async function getOrCreateConfig() {
  let doc = await PartnershipPricingConfig.findOne({ configKey: 'default' });
  if (!doc) {
    try {
      doc = await PartnershipPricingConfig.create({
        configKey: 'default',
        ...DEFAULT_PARTNERSHIP_PRICING,
      });
    } catch (err) {
      if (err?.code === 11000) {
        doc = await PartnershipPricingConfig.findOne({ configKey: 'default' });
      } else {
        throw err;
      }
    }
  }
  if (!doc) {
    throw new Error('Partnership pricing config unavailable');
  }

  if (needsPricingMigration(doc)) {
    Object.assign(doc, DEFAULT_PARTNERSHIP_PRICING);
    doc.pricingConfigVersion = PRICING_CONFIG_VERSION;
    doc.markModified('tiers');
    doc.markModified('addOns');
    doc.markModified('faqs');
    doc.markModified('comparisonFeatures');
    try {
      await doc.save();
    } catch (err) {
      // A bad saved row must not take the public pricing page down; serve the
      // migrated config from memory and retry the save on the next request.
      console.error('[pricing] config migration save failed:', err.message);
    }
  }

  if (repairConfigText(doc)) {
    try {
      await doc.save();
      console.log('[pricing] repaired garbled characters in the saved pricing config');
    } catch (err) {
      // Still serve the repaired text from memory; the save is retried on the next request.
      console.error('[pricing] saving repaired pricing text failed:', err.message);
    }
  }

  return doc;
}

async function authenticateAdmin(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  try {
    const { decoded } = verifyJwtWithAnySecret(jwt, auth.split(' ')[1]);
    if (!decoded?.clientID) {
      return res.status(403).json({ success: false, error: 'Client token required' });
    }
    // Platform-admin dashboard session only: storefront / shopper tokens of the admin
    // client share its clientID, so Client.role alone is not enough.
    const client = await resolvePlatformAdmin(decoded);
    if (!client) {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    req.adminClient = client;
    next();
  } catch (_e) {
    return res.status(403).json({ success: false, error: 'Invalid token' });
  }
}

function invalidateQuotePricingCache() {
  try {
    const quoteRouter = require('./partnershipQuote');
    if (typeof quoteRouter.invalidatePricingCache === 'function') {
      quoteRouter.invalidatePricingCache();
    }
  } catch (_) {
    /* quote router may not be loaded yet */
  }
}

function sortConfig(config) {
  const sorted = { ...config };
  sorted.tiers = [...(sorted.tiers || [])]
    .filter((t) => t.active !== false)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  sorted.addOns = [...(sorted.addOns || [])]
    .filter((a) => a.active !== false)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  sorted.faqs = [...(sorted.faqs || [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  return sorted;
}

/** Public — marketing website */
router.get('/public/partnership-pricing', wrapRoute(async (_req, res) => {
  const doc = await getOrCreateConfig();
  const config = sortConfig(sanitizePublicPricing(mergePartnershipPricing(doc)));
  res.json({ success: true, config });
}));

/** Admin — full config including inactive items */
router.get('/partnership-pricing', authenticateAdmin, wrapRoute(async (_req, res) => {
  const doc = await getOrCreateConfig();
  res.json({ success: true, config: mergePartnershipPricing(doc) });
}));

router.put('/partnership-pricing', authenticateAdmin, wrapRoute(async (req, res) => {
  const body = req.body?.config || req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ success: false, error: 'config object required' });
  }

  const doc = await getOrCreateConfig();
  const allowed = [
    'showPublishedPrices',
    'currency',
    'currencySymbol',
    'billingNote',
    'vatNote',
    'tiers',
    'addOns',
    'faqs',
    'comparisonFeatures',
    'foundingOffer',
    'pricingConfigVersion',
  ];

  allowed.forEach((key) => {
    if (body[key] !== undefined) doc[key] = PRICING_TEXT_FIELDS.includes(key) ? fixMojibakeDeep(body[key]) : body[key];
  });
  doc.updatedBy = req.adminClient.clientID;
  doc.markModified('tiers');
  doc.markModified('addOns');
  doc.markModified('faqs');
  doc.markModified('comparisonFeatures');
  doc.markModified('foundingOffer');
  await doc.save();
  invalidateQuotePricingCache();

  res.json({ success: true, config: mergePartnershipPricing(doc) });
}));

router.post('/partnership-pricing/reset', authenticateAdmin, wrapRoute(async (req, res) => {
  const doc = await getOrCreateConfig();
  Object.assign(doc, DEFAULT_PARTNERSHIP_PRICING);
  doc.updatedBy = req.adminClient.clientID;
  doc.markModified('tiers');
  doc.markModified('addOns');
  doc.markModified('faqs');
  doc.markModified('comparisonFeatures');
  await doc.save();
  invalidateQuotePricingCache();
  res.json({ success: true, config: mergePartnershipPricing(doc) });
}));

router.getOrCreateConfig = getOrCreateConfig;

module.exports = router;
