/**
 * Ads in WhatsApp Status (Marketing API v26.0+). Pure helpers: no network, no database.
 *
 * Rules come from Meta's docs (checked Dec 2026):
 * - developers.facebook.com/documentation/ads-commerce/marketing-api/ads-in-whatsapp-status/
 * - .../ads-in-whatsapp-status/whatsapp-identity
 * - .../audiences/reference/placement-targeting
 *
 * - Targeting: publisher_platforms includes "whatsapp" with whatsapp_positions ["status"].
 *   Status can't be chosen alone: Instagram "story" must be selected with it.
 * - Creatives shown on Status should carry wamo_whatsapp_identity_spec (top level on the creative).
 *   It can't be edited later; a new creative is needed to change it.
 * - Formats: single image, single video (9:16 vertical), carousel up to 10 cards.
 *   Not supported: collection, flexible format, A/B tests, dynamic creative, Advantage+ creative,
 *   Reach and Frequency buying.
 * - Not available in the EU, UK, Iran, Cuba, Russia or North Korea, nor for social issues,
 *   elections or politics campaigns.
 * - Rolled out gradually per ad account, so an account may not have it yet.
 * - Not in the API (left out on purpose): promoted channels and channel subscriptions.
 */

const MIN_GRAPH_MAJOR = 26;

/** Supported objective -> optimisation goals for Status (Meta's table). */
const SUPPORTED_GOALS = {
  OUTCOME_AWARENESS: ['REACH', 'IMPRESSIONS', 'THRUPLAY'],
  OUTCOME_TRAFFIC: ['LINK_CLICKS', 'REACH', 'IMPRESSIONS', 'CONVERSATIONS', 'LANDING_PAGE_VIEWS'],
  OUTCOME_ENGAGEMENT: [
    'LINK_CLICKS',
    'REACH',
    'IMPRESSIONS',
    'CONVERSATIONS',
    'THRUPLAY',
    'LANDING_PAGE_VIEWS',
    'OFFSITE_CONVERSIONS',
  ],
  OUTCOME_LEADS: [
    'LINK_CLICKS',
    'REACH',
    'IMPRESSIONS',
    'CONVERSATIONS',
    'LANDING_PAGE_VIEWS',
    'OFFSITE_CONVERSIONS',
    'LEAD_GENERATION',
  ],
  OUTCOME_SALES: [
    'LINK_CLICKS',
    'REACH',
    'IMPRESSIONS',
    'CONVERSATIONS',
    'LANDING_PAGE_VIEWS',
    'OFFSITE_CONVERSIONS',
    'VALUE',
  ],
  OUTCOME_APP_PROMOTION: ['LINK_CLICKS', 'OFFSITE_CONVERSIONS', 'APP_INSTALLS'],
};

const UNSUPPORTED_FORMATS = {
  collection: 'Collection ads',
  flexible: 'Flexible format',
  dynamic_creative: 'Dynamic creative',
  advantage_creative: 'Advantage+ creative',
};

/** EU member states, UK, and the other blocked markets. */
const BLOCKED_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV',
  'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  'GB', 'IR', 'CU', 'RU', 'KP',
]);

const CAROUSEL_MAX = 10;
const VERTICAL_RATIO = 9 / 16;
const RATIO_TOLERANCE = 0.03;

/** Placements that were removed from the API and must not be sent any more. */
const REMOVED_POSITIONS = {
  messenger_positions: ['story'], // Messenger Stories, removed for all versions Oct 2026
  instagram_positions: ['explore'], // Instagram Explore feed, removed in v26.0
};

function asList(v) {
  if (v == null || v === '') return [];
  return (Array.isArray(v) ? v : [v]).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
}

/** True when the caller asked for WhatsApp Status in any of the accepted shapes. */
function wantsWhatsAppStatus(input = {}) {
  if (input.whatsapp_status === true || input.whatsappStatus === true) return true;
  if (String(input.whatsapp_status || input.whatsappStatus || '').toLowerCase() === 'true') return true;
  if (asList(input.whatsapp_positions).includes('status')) return true;
  return asList(input.publisher_platforms).includes('whatsapp');
}

/**
 * Takes a targeting spec built by buildTargetingSpec and makes its placements valid:
 * - drops removed placements (Messenger Stories, Instagram Explore) with a warning
 * - when Status is wanted: manual placements, whatsapp + status, and Instagram story alongside it
 * Returns { targeting, warnings }. Does not mutate the input.
 */
function applyPlacementRules(targeting = {}, input = {}) {
  const out = { ...targeting };
  const warnings = [];

  for (const [key, removed] of Object.entries(REMOVED_POSITIONS)) {
    if (!Array.isArray(out[key])) continue;
    const kept = out[key].filter((p) => !removed.includes(String(p).toLowerCase()));
    if (kept.length !== out[key].length) {
      warnings.push(
        key === 'messenger_positions'
          ? 'Messenger Stories is no longer offered by Meta, so it was left out.'
          : 'Instagram Explore is no longer offered by Meta, so it was left out.'
      );
    }
    if (kept.length) out[key] = kept;
    else delete out[key];
  }
  if (Array.isArray(out.publisher_platforms) && out.publisher_platforms.includes('messenger') && !out.messenger_positions) {
    out.publisher_platforms = out.publisher_platforms.filter((p) => p !== 'messenger');
  }

  if (!wantsWhatsAppStatus(input)) {
    if (Array.isArray(out.publisher_platforms)) {
      out.publisher_platforms = out.publisher_platforms.filter((p) => p !== 'whatsapp');
    }
    delete out.whatsapp_positions;
    return { targeting: out, warnings };
  }

  const platforms = new Set(asList(out.publisher_platforms));
  if (!platforms.size) {
    // Was Advantage+ (automatic). Status needs manual placements: start from the vertical ones.
    platforms.add('instagram');
    platforms.add('facebook');
    out.facebook_positions = ['story', 'facebook_reels'];
    out.instagram_positions = ['story', 'reels'];
    warnings.push('WhatsApp Status needs manual placements, so the ad uses Stories, Reels and Status.');
  }
  platforms.add('whatsapp');
  if (!platforms.has('instagram')) {
    platforms.add('instagram');
    out.instagram_positions = [];
  }
  const igPositions = new Set(asList(out.instagram_positions));
  if (!igPositions.has('story')) {
    igPositions.add('story');
    warnings.push('Meta only runs WhatsApp Status together with Instagram Stories, so Instagram Stories was added.');
  }
  out.instagram_positions = [...igPositions];
  out.publisher_platforms = [...platforms];
  out.whatsapp_positions = ['status'];

  // Meta's default here depends on several conditions, so always send it explicitly.
  const ageUnknown = input.user_age_unknown ?? input.userAgeUnknown;
  out.user_age_unknown = ageUnknown == null ? true : ageUnknown === true || String(ageUnknown) === 'true';

  return { targeting: out, warnings };
}

/**
 * Checks a planned Status campaign. Returns { errors, warnings } (arrays of strings).
 * spec: { objective, optimizationGoal, countries, specialAdCategories, format, cards, imageWidth, imageHeight }
 */
function validateStatusCampaign(spec = {}) {
  const errors = [];
  const warnings = [];
  const objective = String(spec.objective || '').toUpperCase();
  const goal = String(spec.optimizationGoal || '').toUpperCase();

  if (objective && !SUPPORTED_GOALS[objective]) {
    errors.push(`WhatsApp Status doesn't support the ${objective} objective.`);
  } else if (objective && goal && !SUPPORTED_GOALS[objective].includes(goal)) {
    errors.push(`WhatsApp Status doesn't support optimising for ${goal} with ${objective}.`);
  }

  const categories = asList(spec.specialAdCategories).map((c) => c.toUpperCase());
  if (categories.includes('ISSUES_ELECTIONS_POLITICS')) {
    errors.push("WhatsApp Status doesn't run social issue, election or political ads.");
  }

  const countries = asList(spec.countries).map((c) => c.toUpperCase());
  const blocked = countries.filter((c) => BLOCKED_COUNTRIES.has(c));
  if (blocked.length && blocked.length === countries.length) {
    errors.push(`WhatsApp Status ads aren't available in ${blocked.join(', ')}.`);
  } else if (blocked.length) {
    warnings.push(`WhatsApp Status won't show in ${blocked.join(', ')}; the other countries still get it.`);
  }

  const format = String(spec.format || 'single').toLowerCase();
  if (UNSUPPORTED_FORMATS[format]) {
    errors.push(`${UNSUPPORTED_FORMATS[format]} can't run on WhatsApp Status.`);
  }
  if (format === 'carousel') {
    const cards = Number(spec.cards || 0);
    if (cards > CAROUSEL_MAX) errors.push(`WhatsApp Status carousels take at most ${CAROUSEL_MAX} cards.`);
    if (cards > 0 && cards < 2) errors.push('A carousel needs at least 2 cards.');
  }

  const ratio = imageRatio(spec.imageWidth, spec.imageHeight);
  if (ratio != null && !isVertical(spec.imageWidth, spec.imageHeight)) {
    warnings.push(
      'WhatsApp Status is full-screen 9:16. This image will be cropped or padded; use a 1080×1920 image for the best result.'
    );
  }

  return { errors, warnings };
}

function imageRatio(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return w / h;
}

/** 9:16 within a small tolerance (1080×1920, 720×1280, 1080×1910 all pass). */
function isVertical(width, height) {
  const r = imageRatio(width, height);
  return r != null && Math.abs(r - VERTICAL_RATIO) <= RATIO_TOLERANCE;
}

/**
 * wamo_whatsapp_identity_spec for the creative. Page-backed identity plus the click-to-chat number.
 * Meta says third-party apps must send it explicitly; it isn't defaulted for them.
 */
function buildWhatsAppIdentitySpec({ identityId, phoneNumber } = {}) {
  const spec = {};
  if (identityId) spec.wamo_whatsapp_identity_id = String(identityId);
  const digits = String(phoneNumber || '').replace(/\D/g, '');
  // Same digits-only format the ad set's promoted_object already uses for click-to-WhatsApp.
  if (digits) spec.whatsapp_phone_number = digits;
  return Object.keys(spec).length ? spec : null;
}

/** Graph base URL with at least the given major version (Status fields need v26). */
function withMinGraphVersion(base, minMajor = MIN_GRAPH_MAJOR) {
  const s = String(base || '').replace(/\/+$/, '');
  const m = s.match(/\/v(\d+)\.(\d+)$/i);
  if (!m) return `${s}/v${minMajor}.0`;
  return Number(m[1]) >= minMajor ? s : s.replace(/\/v\d+\.\d+$/i, `/v${minMajor}.0`);
}

/**
 * Turns a Meta error from a Status request into a plain message. Accounts without the rollout,
 * or with an old token, get a "not available yet" message instead of Meta's raw text.
 */
function describeStatusError(err) {
  const fb = err?.response?.data?.error || err?.error || {};
  const raw = `${fb.error_user_title || ''} ${fb.error_user_msg || ''} ${fb.message || err?.message || ''}`;
  const text = raw.toLowerCase();
  const mentionsStatus = /whatsapp|wamo|status/.test(text);
  // An error naming the Status fields themselves means the account can't use them (yet).
  const namesStatusField = /whatsapp_positions|wamo_whatsapp_identity|whatsapp status/.test(text);
  const looksUnavailable =
    /not (yet )?(available|supported|eligible|enabled)|unsupported|invalid (parameter|field)|nonexisting field|not allowed|permission|unknown (field|parameter)/.test(
      text
    );
  if (namesStatusField || (mentionsStatus && looksUnavailable)) {
    return {
      unavailable: true,
      message:
        "WhatsApp Status ads aren't switched on for this ad account yet. Meta is rolling them out gradually. Run the ad on the other placements for now and try Status again later.",
      metaMessage: raw.trim(),
    };
  }
  return { unavailable: false, message: raw.trim() || 'Meta API request failed', metaMessage: raw.trim() };
}

module.exports = {
  MIN_GRAPH_MAJOR,
  SUPPORTED_GOALS,
  BLOCKED_COUNTRIES,
  CAROUSEL_MAX,
  REMOVED_POSITIONS,
  wantsWhatsAppStatus,
  applyPlacementRules,
  validateStatusCampaign,
  isVertical,
  buildWhatsAppIdentitySpec,
  withMinGraphVersion,
  describeStatusError,
};
