/**
 * Offline tests for ads in WhatsApp Status: placement rules, campaign checks, creative identity,
 * Graph version, error wording, the Status ad tips and the dry-run payload. No network, no database.
 *   node tests/whatsappStatusAds.test.js
 */
const assert = require('assert');
const crypto = require('crypto');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const W = require('../helpers/metaWhatsAppStatus');
const T = require('../config/adTipsThresholds');
const { buildAdTips, rules } = require('../services/saas/adTipsRules');
const { mapAdSet, mapPlacementRow, buildSnapshot } = require('../services/saas/adTipsSnapshot');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

console.log('placements');

test('Status adds whatsapp + status and pairs it with Instagram Stories', () => {
  const { targeting, warnings } = W.applyPlacementRules(
    { geo_locations: { countries: ['ZA'] }, publisher_platforms: ['facebook'], facebook_positions: ['feed'] },
    { whatsapp_status: true }
  );
  assert.deepStrictEqual(targeting.publisher_platforms.sort(), ['facebook', 'instagram', 'whatsapp']);
  assert.deepStrictEqual(targeting.whatsapp_positions, ['status']);
  assert.ok(targeting.instagram_positions.includes('story'));
  assert.strictEqual(targeting.user_age_unknown, true);
  assert.ok(warnings.some((w) => /Instagram Stories/.test(w)));
});

test('Status on Advantage+ placements switches to vertical manual placements', () => {
  const { targeting, warnings } = W.applyPlacementRules({ geo_locations: { countries: ['ZA'] } }, { whatsappStatus: true });
  assert.deepStrictEqual(targeting.instagram_positions.sort(), ['reels', 'story']);
  assert.deepStrictEqual(targeting.facebook_positions.sort(), ['facebook_reels', 'story']);
  assert.ok(warnings.some((w) => /manual placements/.test(w)));
});

test('existing Instagram Stories is kept without a warning', () => {
  const { targeting, warnings } = W.applyPlacementRules(
    { publisher_platforms: ['instagram'], instagram_positions: ['story', 'reels'] },
    { whatsapp_positions: ['status'] }
  );
  assert.deepStrictEqual(targeting.instagram_positions, ['story', 'reels']);
  assert.ok(!warnings.some((w) => /Instagram Stories was added/.test(w)));
});

test('user_age_unknown can be turned off', () => {
  const { targeting } = W.applyPlacementRules({ publisher_platforms: ['instagram'] }, { whatsapp_status: true, user_age_unknown: false });
  assert.strictEqual(targeting.user_age_unknown, false);
});

test('without Status, whatsapp is removed from the placements', () => {
  const { targeting } = W.applyPlacementRules(
    { publisher_platforms: ['instagram', 'whatsapp'], whatsapp_positions: ['status'], instagram_positions: ['story'] },
    {}
  );
  assert.deepStrictEqual(targeting.publisher_platforms, ['instagram']);
  assert.strictEqual(targeting.whatsapp_positions, undefined);
});

test('Messenger Stories and Instagram Explore are dropped with a warning', () => {
  const { targeting, warnings } = W.applyPlacementRules(
    {
      publisher_platforms: ['instagram', 'messenger'],
      instagram_positions: ['stream', 'explore'],
      messenger_positions: ['story'],
    },
    {}
  );
  assert.deepStrictEqual(targeting.instagram_positions, ['stream']);
  assert.strictEqual(targeting.messenger_positions, undefined);
  assert.deepStrictEqual(targeting.publisher_platforms, ['instagram']);
  assert.strictEqual(warnings.length, 2);
});

test('buildTargetingSpec only keeps Status when allowed (lead and catalog ads stay without it)', () => {
  const { buildTargetingSpec } = require('../services/saas/MetaAdsService');
  const input = {
    countries: ['ZA'],
    placement_mode: 'manual',
    publisher_platforms: ['instagram', 'whatsapp'],
    instagram_positions: ['story'],
    whatsapp_status: true,
  };
  const off = buildTargetingSpec(input);
  assert.ok(!off.publisher_platforms.includes('whatsapp'));
  const on = buildTargetingSpec(input, { allowWhatsAppStatus: true });
  assert.deepStrictEqual(on.whatsapp_positions, ['status']);
  assert.ok(Array.isArray(on.__warnings));
  assert.ok(!JSON.stringify(on).includes('__warnings'), 'warnings must never be sent to Meta');
});

console.log('campaign checks');

test('click-to-WhatsApp (engagement + conversations) in ZA passes', () => {
  const r = W.validateStatusCampaign({ objective: 'OUTCOME_ENGAGEMENT', optimizationGoal: 'CONVERSATIONS', countries: ['ZA'] });
  assert.deepStrictEqual(r.errors, []);
});

test('unsupported goal, politics, collection and blocked countries are errors', () => {
  assert.ok(W.validateStatusCampaign({ objective: 'OUTCOME_AWARENESS', optimizationGoal: 'CONVERSATIONS' }).errors.length);
  assert.ok(W.validateStatusCampaign({ specialAdCategories: ['ISSUES_ELECTIONS_POLITICS'] }).errors.length);
  assert.ok(W.validateStatusCampaign({ format: 'collection' }).errors.length);
  assert.ok(W.validateStatusCampaign({ format: 'dynamic_creative' }).errors.length);
  assert.ok(W.validateStatusCampaign({ countries: ['GB', 'DE'] }).errors.length);
});

test('a mix of blocked and allowed countries is a warning, not an error', () => {
  const r = W.validateStatusCampaign({ countries: ['ZA', 'GB'] });
  assert.deepStrictEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /GB/.test(w)));
});

test('carousel takes 2 to 10 cards', () => {
  assert.deepStrictEqual(W.validateStatusCampaign({ format: 'carousel', cards: 10 }).errors, []);
  assert.ok(W.validateStatusCampaign({ format: 'carousel', cards: 11 }).errors.length);
  assert.ok(W.validateStatusCampaign({ format: 'carousel', cards: 1 }).errors.length);
});

test('9:16 check: 1080x1920 passes, square warns', () => {
  assert.ok(W.isVertical(1080, 1920));
  assert.ok(W.isVertical(720, 1280));
  assert.ok(!W.isVertical(1080, 1080));
  assert.ok(!W.isVertical(1080, 1350));
  assert.deepStrictEqual(W.validateStatusCampaign({ imageWidth: 1080, imageHeight: 1920 }).warnings, []);
  assert.ok(W.validateStatusCampaign({ imageWidth: 1080, imageHeight: 1080 }).warnings.some((w) => /9:16/.test(w)));
});

console.log('creative, version and errors');

test('identity spec uses the Page id and digits-only number', () => {
  assert.deepStrictEqual(W.buildWhatsAppIdentitySpec({ identityId: '123', phoneNumber: '+27 82 000 0000' }), {
    wamo_whatsapp_identity_id: '123',
    whatsapp_phone_number: '27820000000',
  });
  assert.strictEqual(W.buildWhatsAppIdentitySpec({}), null);
});

test('Status calls use at least Graph v26', () => {
  assert.strictEqual(W.withMinGraphVersion('https://graph.facebook.com/v25.0'), 'https://graph.facebook.com/v26.0');
  assert.strictEqual(W.withMinGraphVersion('https://graph.facebook.com/v27.0/'), 'https://graph.facebook.com/v27.0');
  assert.strictEqual(W.withMinGraphVersion('https://graph.facebook.com'), 'https://graph.facebook.com/v26.0');
});

test('rollout errors become a plain "not on this account yet" message', () => {
  const err = { response: { data: { error: { message: '(#100) Param whatsapp_positions is not supported for this ad account' } } } };
  const d = W.describeStatusError(err);
  assert.strictEqual(d.unavailable, true);
  assert.match(d.message, /rolling them out/);
  const enumErr = W.describeStatusError({ response: { data: { error: { message: '(#100) Param whatsapp_positions[0] must be one of {} for this ad account' } } } });
  assert.strictEqual(enumErr.unavailable, true);
  const other = W.describeStatusError({ response: { data: { error: { message: 'Invalid daily budget' } } } });
  assert.strictEqual(other.unavailable, false);
  assert.strictEqual(other.message, 'Invalid daily budget');
});

console.log('snapshot and tips');

test('mapAdSet reads Status and unknown-age from targeting; mapPlacementRow keys the placement', () => {
  const a = mapAdSet({ id: '1', name: 'Chats', effective_status: 'ACTIVE', targeting: { whatsapp_positions: ['status'], user_age_unknown: false } });
  assert.strictEqual(a.whatsappStatus, true);
  assert.strictEqual(a.userAgeUnknown, false);
  const p = mapPlacementRow({
    publisher_platform: 'whatsapp',
    platform_position: 'status',
    spend: '200',
    impressions: '10000',
    clicks: '50',
    actions: [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '20' }],
  });
  assert.strictEqual(p.key, 'whatsapp:status');
  assert.strictEqual(p.results, 20);
  assert.strictEqual(p.ctr, 0.5);
});

function snap(placements, extra = {}) {
  return buildSnapshot({
    insights: { currency: 'ZAR', label: 'Last 30 days', account: { spend: 2000, resultKey: 'chats', results: 100 }, campaigns: [], daily: [] },
    adsets: [{ id: 'a1', name: 'Stories + Status', status: 'ACTIVE', dailyBudget: 60, whatsappStatus: true, userAgeUnknown: true }],
    client: { metaAds: { pixelId: 'x' } },
    placements,
    ...extra,
  });
}
const row = (key, spend, impressions, clicks, results) => {
  const [platform, position] = key.split(':');
  return { key, platform, position, spend, impressions, clicks, ctr: (clicks / impressions) * 100, results };
};

test('Status much more expensive per result than IG Stories -> warning with numbers', () => {
  const tips = rules.ruleWhatsAppStatusVsStories(
    snap([row('whatsapp:status', 600, 20000, 100, 10), row('instagram:story', 600, 20000, 200, 30)]),
    T
  );
  assert.strictEqual(tips.length, 1);
  assert.strictEqual(tips[0].id, 'whatsapp_status_underperforming');
  assert.strictEqual(tips[0].severity, 'warning');
  assert.ok(tips[0].metrics.some((m) => m.label === 'Status cost per result' && m.value === 'R60.00'));
});

test('Status much cheaper than IG Stories -> info tip', () => {
  const tips = rules.ruleWhatsAppStatusVsStories(
    snap([row('whatsapp:status', 300, 20000, 300, 30), row('instagram:story', 600, 20000, 200, 20)]),
    T
  );
  assert.strictEqual(tips[0].id, 'whatsapp_status_outperforming');
  assert.strictEqual(tips[0].severity, 'info');
});

test('no results: compares CTR instead; similar numbers or too few views -> nothing', () => {
  const ctr = rules.ruleWhatsAppStatusVsStories(
    snap([row('whatsapp:status', 300, 20000, 40, 0), row('instagram:story', 300, 20000, 200, 0)]),
    T
  );
  assert.strictEqual(ctr[0].id, 'whatsapp_status_underperforming');
  assert.ok(/fewer clicks/.test(ctr[0].title));
  assert.deepStrictEqual(
    rules.ruleWhatsAppStatusVsStories(snap([row('whatsapp:status', 300, 20000, 190, 19), row('instagram:story', 300, 20000, 200, 20)]), T),
    []
  );
  assert.deepStrictEqual(
    rules.ruleWhatsAppStatusVsStories(snap([row('whatsapp:status', 30, 500, 1, 0), row('instagram:story', 300, 20000, 200, 20)]), T),
    []
  );
});

test('chat account without Status -> "try it" tip; already using it -> none', () => {
  const s = snap([]);
  s.adsets = [{ id: 'a2', name: 'Feed', status: 'ACTIVE', dailyBudget: 60, whatsappStatus: false }];
  assert.strictEqual(rules.ruleWhatsAppStatusNotTried(s, T)[0].id, 'whatsapp_status_not_tried');
  assert.deepStrictEqual(rules.ruleWhatsAppStatusNotTried(snap([]), T), []);
  const usd = snap([]);
  usd.currency = 'USD';
  usd.adsets = s.adsets;
  assert.deepStrictEqual(rules.ruleWhatsAppStatusNotTried(usd, T), []);
});

test('active Status ad set excluding unknown ages -> info tip', () => {
  const s = snap([]);
  s.adsets = [{ id: 'a3', name: 'Status 25-35', status: 'ACTIVE', dailyBudget: 50, whatsappStatus: true, userAgeUnknown: false }];
  const tips = rules.ruleWhatsAppStatusAgeUnknownOff(s, T);
  assert.strictEqual(tips[0].id, 'whatsapp_status_age_unknown_off');
  assert.strictEqual(tips[0].scope.type, 'adset');
});

test('Status rules run inside buildAdTips', () => {
  const { tips } = buildAdTips(
    snap([row('whatsapp:status', 600, 20000, 100, 10), row('instagram:story', 600, 20000, 200, 30)])
  );
  assert.ok(tips.some((t) => t.id === 'whatsapp_status_underperforming'));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
