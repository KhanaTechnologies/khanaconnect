const express = require('express');
const { parsePlanInput, planIdForClient, planSummary } = require('../helpers/clientPlan');
const multer = require('multer');
const { tenantResolver, adminOnly, requireRoles } = require('../middleware/saasTenant');
const { idempotencyGuard } = require('../middleware/saasIdempotency');
const { verifyMetaWebhookSignature, handleMetaWebhookChallenge } = require('../middleware/saasWebhookVerifier');
const { encrypt } = require('../helpers/encryption');
const { wrapRoute } = require('../helpers/failureEmail');
const WhatsAppService = require('../services/saas/WhatsAppService');
const WhatsAppInboxService = require('../services/saas/WhatsAppInboxService');
const { normalizePhoneE164 } = require('../helpers/whatsappLink');
const AdsService = require('../services/saas/AdsService');
const MetaOAuthService = require('../services/saas/MetaOAuthService');
const InstagramOAuthService = require('../services/saas/InstagramOAuthService');
const MetaAdsService = require('../services/saas/MetaAdsService');
const MetaAdsAdvancedService = require('../services/saas/MetaAdsAdvancedService');
const CrmWorkspaceService = require('../services/saas/CrmWorkspaceService');
const BillingService = require('../services/saas/BillingService');
const PricingService = require('../services/saas/PricingService');
const PayFastCreditsService = require('../services/saas/PayFastCreditsService');
const SaasWhatsAppAccount = require('../models/SaasWhatsAppAccount');
const SaasWhatsAppWebhookEvent = require('../models/SaasWhatsAppWebhookEvent');
const SaasBillingAccount = require('../models/SaasBillingAccount');
const SaasTransaction = require('../models/SaasTransaction');
const SaasPricingRule = require('../models/SaasPricingRule');
const Client = require('../models/client');

const router = express.Router();
const inboxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 16 * 1024 * 1024 },
});
const instagramMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});

// Public Meta webhook challenge + signed event callbacks (reusable verifier middleware).
router.get('/webhooks/whatsapp', handleMetaWebhookChallenge('WHATSAPP_WEBHOOK_VERIFY_TOKEN'));
router.get('/webhooks/meta-ads', handleMetaWebhookChallenge('META_WEBHOOK_VERIFY_TOKEN'));
router.post('/webhooks/whatsapp', verifyMetaWebhookSignature('WHATSAPP_APP_SECRET'), wrapRoute(async (req, res) => {
  try {
    const body = req.body || {};
    const entries = Array.isArray(body.entry) ? body.entry : [];
    console.log(
      `[whatsapp webhook] POST received object=${body.object || '(none)'} entries=${entries.length}`
    );
    let statusCount = 0;
    let inboundCount = 0;
    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const field = String(change.field || '');
        const value = change.value || {};

        // Template approval/rejection webhooks (no phone metadata) — keep local status fresh.
        if (field === 'message_template_status_update') {
          try {
            const applied = await WhatsAppService.applyTemplateStatusWebhook({
              wabaId: entry.id || value.waba_id || '',
              value,
            });
            if (applied.updated) {
              console.log(
                `[whatsapp webhook] template ${applied.name}/${applied.language || '?'} → ${applied.status} (${applied.updated} row(s))`
              );
            }
          } catch (tplErr) {
            console.error('[whatsapp webhook] template status update failed:', tplErr.message);
          }
          continue;
        }

        const phoneNumberId = value.metadata?.phone_number_id || '';
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        for (const st of statuses) {
          statusCount += 1;
          const level =
            st.status === 'failed' || st.errors?.length ? 'error' : 'log';
          const errors = Array.isArray(st.errors) ? st.errors : [];
          const errHint = errors
            .map((e) => `#${e.code || '?'} ${e.title || e.message || ''}`.trim())
            .filter(Boolean)
            .join('; ');
          const msg = `[whatsapp webhook] phone_number_id=${phoneNumberId} id=${st.id} status=${st.status} recipient=${st.recipient_id || ''}${
            errHint ? ` errors=${errHint}` : ''
          }`;
          if (level === 'error') {
            console.error(msg, st.errors || st);
          } else {
            console.log(msg);
          }
        }
        const messages = Array.isArray(value.messages) ? value.messages : [];
        const echoes = Array.isArray(value.message_echoes) ? value.message_echoes : [];
        inboundCount += messages.length + echoes.length;
        if (messages.length) {
          console.log(
            `[whatsapp webhook] inbound ${messages.length} message(s) for phone_number_id=${phoneNumberId}`
          );
        }
        if (echoes.length) {
          console.log(
            `[whatsapp webhook] ${echoes.length} Business-app echo(s) for phone_number_id=${phoneNumberId} (coexistence)`
          );
        }
        // Archive first so Meta's 200 ack cannot leave us with no recoverable copy on ingest bugs.
        const archived = await WhatsAppInboxService.archiveWebhookValue(value);
        try {
          const result = await WhatsAppInboxService.ingestWebhookValue(value, {
            archiveId: archived?._id || null,
          });
          if (result.ingested || result.statusUpdates) {
            console.log(
              `[whatsapp inbox] client=${result.clientId} ingested=${result.ingested} statusUpdates=${result.statusUpdates}`
            );
          }
        } catch (inboxErr) {
          console.error('[whatsapp inbox] ingest error:', inboxErr.message);
          if (archived?._id) {
            try {
              await SaasWhatsAppWebhookEvent.updateOne(
                { _id: archived._id },
                { $set: { process_error: inboxErr.message } }
              );
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    if (entries.length && statusCount === 0 && inboundCount === 0) {
      console.log('[whatsapp webhook] no status/message payloads in this POST (test ping or empty change)');
    }
  } catch (e) {
    console.error('[whatsapp webhook] parse error:', e.message);
  }
  res.status(200).json({ ok: true, received: true });
}));
router.post('/webhooks/meta-ads', verifyMetaWebhookSignature('META_APP_SECRET'), wrapRoute(async (req, res) => {
  res.status(200).json({ ok: true, received: true });
}));

// Public PayFast ITN endpoint (signature-verified) for credit topups.
router.post('/billing/payfast/itn', wrapRoute(async (req, res) => {
  try {
    const result = await PayFastCreditsService.handleTopupItn(req.body || {});
    res.status(200).json({ ok: true, data: result });
  } catch (err) {
    console.warn('[payfast credits itn]', err.message);
    if (/signature|validate/i.test(String(err.message || ''))) {
      require('../helpers/securityEvents').recordSecurityEvent('webhook.signature_failed', {
        req,
        status: 200,
        detail: { source: 'payfast_credits', reason: /signature/i.test(err.message) ? 'invalid' : 'not_valid' },
      });
    }
    res.status(200).json({ ok: false, message: 'ITN rejected' });
  }
}));

// Meta (Facebook) OAuth callback — public; secured via signed state JWT.
router.get('/meta/oauth/callback', wrapRoute(async (req, res) => {
  const ApiMonitorService = require('../services/saas/ApiMonitorService');
  const { code, state, error, error_description: errorDescription } = req.query || {};
  let clientId = '';
  if (state) {
    try {
      clientId = MetaOAuthService.verifyState(state);
    } catch {
      clientId = '';
    }
  }
  if (error) {
    const raw = String(errorDescription || error);
    ApiMonitorService.recordEventSafe({
      clientId,
      integration: 'meta_oauth',
      operation: 'callback_denied',
      outcome: 'error',
      message: raw,
      meta: { error, errorDescription: errorDescription || '' },
    });
    const msg = encodeURIComponent(
      MetaOAuthService.isMetaBusinessAdminError(raw)
        ? MetaOAuthService.formatMetaBusinessAdminError(raw)
        : raw
    );
    return res.redirect(MetaOAuthService.dashboardReturnUrl(`meta=error&message=${msg}`));
  }
  try {
    await MetaOAuthService.completeOAuth({ code, state });
    return res.redirect(MetaOAuthService.dashboardReturnUrl('meta=connected'));
  } catch (err) {
    console.error('[meta oauth] callback failed:', err.message);
    const raw = err.message || 'Facebook connection failed';
    const msg = encodeURIComponent(
      MetaOAuthService.isMetaBusinessAdminError(raw)
        ? MetaOAuthService.formatMetaBusinessAdminError(raw)
        : raw
    );
    return res.redirect(MetaOAuthService.dashboardReturnUrl(`meta=error&message=${msg}`));
  }
}));

// Same exchange as GET callback, for dashboard-hosted redirect_uri (App Domains friendly).
router.post('/meta/oauth/complete', wrapRoute(async (req, res) => {
  const { code, state, error, error_description: errorDescription } = req.body || {};
  if (error) {
    const raw = String(errorDescription || error || 'Facebook connection failed');
    return res.status(400).json({
      ok: false,
      message: MetaOAuthService.isMetaBusinessAdminError(raw)
        ? MetaOAuthService.formatMetaBusinessAdminError(raw)
        : raw,
    });
  }
  try {
    const data = await MetaOAuthService.completeOAuth({ code, state });
    res.json({ ok: true, data });
  } catch (err) {
    const raw = err.message || 'Facebook connection failed';
    res.status(400).json({
      ok: false,
      message: MetaOAuthService.isMetaBusinessAdminError(raw)
        ? MetaOAuthService.formatMetaBusinessAdminError(raw)
        : raw,
    });
  }
}));

// Instagram Login (no Facebook Page) — public callback; secured via signed state JWT.
router.get('/meta/instagram/oauth/callback', wrapRoute(async (req, res) => {
  const ApiMonitorService = require('../services/saas/ApiMonitorService');
  const { code, state, error, error_description: errorDescription, error_reason: errorReason } = req.query || {};
  let clientId = '';
  if (state) {
    try {
      clientId = InstagramOAuthService.verifyState(state);
    } catch {
      clientId = '';
    }
  }
  if (error) {
    const raw = String(errorDescription || errorReason || error);
    ApiMonitorService.recordEventSafe({
      clientId,
      integration: 'meta_oauth',
      operation: 'instagram_callback_denied',
      outcome: 'error',
      message: raw,
      meta: { error, errorDescription: errorDescription || '', errorReason: errorReason || '' },
    });
    const msg = encodeURIComponent(raw);
    return res.redirect(InstagramOAuthService.dashboardReturnUrl(`instagram=error&message=${msg}`));
  }
  try {
    await InstagramOAuthService.completeOAuth({ code, state });
    return res.redirect(InstagramOAuthService.dashboardReturnUrl('instagram=connected'));
  } catch (err) {
    console.error('[instagram oauth] callback failed:', err.message);
    const msg = encodeURIComponent(err.message || 'Instagram connection failed');
    return res.redirect(InstagramOAuthService.dashboardReturnUrl(`instagram=error&message=${msg}`));
  }
}));

router.post('/meta/instagram/oauth/complete', wrapRoute(async (req, res) => {
  const { code, state, error, error_description: errorDescription } = req.body || {};
  if (error) {
    return res.status(400).json({
      ok: false,
      message: String(errorDescription || error || 'Instagram connection failed'),
    });
  }
  try {
    const data = await InstagramOAuthService.completeOAuth({ code, state });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(400).json({
      ok: false,
      message: err.message || 'Instagram connection failed',
    });
  }
}));

router.use(tenantResolver);
router.use(require('../helpers/readOnlyAccess').enforceReadOnlyWrites);

router.post('/whatsapp/accounts', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const { waba_id, phone_number_id, access_token, mode = 'embedded' } = req.body;
  if (!waba_id || !phone_number_id || !access_token) {
    return res.status(400).json({ ok: false, message: 'waba_id, phone_number_id and access_token are required' });
  }

  const tenantId = req.tenant.clientId;
  const conflict = await SaasWhatsAppAccount.findOne({
    phone_number_id,
    status: 'active',
    client_id: { $ne: tenantId },
  })
    .select('client_id')
    .lean();
  if (conflict) {
    return res.status(409).json({
      ok: false,
      message: `This WhatsApp Business number is already connected to another Khana client (${conflict.client_id}). Disconnect it there first, then try again.`,
    });
  }

  const prev = await SaasWhatsAppAccount.findOne({
    client_id: tenantId,
    phone_number_id,
  }).select('waba_id dataset_id');

  const wabaChanged = prev && String(prev.waba_id) !== String(waba_id);

  const doc = await SaasWhatsAppAccount.findOneAndUpdate(
    { client_id: tenantId, phone_number_id },
    {
      $set: {
        client_id: tenantId,
        waba_id,
        phone_number_id,
        mode,
        access_token_encrypted: encrypt(access_token),
        status: 'active',
        // New or changed WABA → drop any prior dataset so we bind to this WABA only
        ...(wabaChanged || !prev
          ? {
              dataset_id: '',
              dataset_source: 'cleared',
              dataset_linked_at: null,
            }
          : {}),
      },
    },
    { upsert: true, new: true }
  );

  await SaasWhatsAppAccount.updateMany(
    {
      client_id: tenantId,
      status: 'active',
      phone_number_id: { $ne: phone_number_id },
    },
    { $set: { status: 'disabled' } }
  );

  const subscribe = await WhatsAppService.subscribeWabaApp({
    wabaId: waba_id,
    accessToken: access_token,
  });

  let dataset = null;
  let datasetError = '';
  try {
    const WhatsAppConversionsService = require('../services/saas/WhatsAppConversionsService');
    dataset = await WhatsAppConversionsService.ensureDataset(tenantId, { force: true });
  } catch (e) {
    datasetError = String(e?.message || e).slice(0, 500);
    console.warn('[whatsapp] dataset link on account save:', datasetError);
  }

  res.status(201).json({
    ok: true,
    data: {
      client_id: doc.client_id,
      waba_id: doc.waba_id,
      phone_number_id: doc.phone_number_id,
      mode: doc.mode,
      status: doc.status,
      has_token: true,
      webhook_subscribed: subscribe?.ok === true,
      webhook_subscribe_error: subscribe?.ok ? '' : String(subscribe?.error || subscribe?.reason || '').slice(0, 300),
      dataset_id: dataset?.datasetId || '',
      dataset_source: dataset?.source || doc.dataset_source || '',
      dataset_error: datasetError,
    },
  });
}));

router.post('/whatsapp/accounts/disconnect', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const WhatsAppConversionsService = require('../services/saas/WhatsAppConversionsService');
  const data = await WhatsAppConversionsService.disconnectCloudAccount(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/whatsapp/setup', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const WhatsAppEmbeddedSignupService = require('../services/saas/WhatsAppEmbeddedSignupService');
  const apiBase = (process.env.PUBLIC_API_BASE || process.env.PUBLIC_API_URL || process.env.API_PUBLIC_URL || 'https://khanaconnect.onrender.com').replace(
    /\/$/,
    ''
  );
  const apiPath = (process.env.API_URL || '/api/v1').replace(/\/$/, '');
  const role = String(req.tenant?.role || '').toLowerCase();
  const canSeeSecrets = role === 'owner' || role === 'manager' || role === 'admin';
  res.json({
    ok: true,
    data: {
      callbackUrl: `${apiBase}${apiPath}/saas/webhooks/whatsapp`,
      verifyToken: canSeeSecrets ? String(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '') : '',
      requiredTemplates: [
        'order_confirmation',
        'order_status_update',
        'booking_confirmation',
        'booking_reminder',
        'account_verification',
      ],
      templateLanguage: String(process.env.WHATSAPP_TEMPLATE_LANG || 'en_US'),
      embeddedSignup: WhatsAppEmbeddedSignupService.getPublicConfig(),
      onboarding: {
        steps: [
          'Connect WhatsApp (one-click Meta signup)',
          'Top up credits if balance is zero',
          'Install Khana template pack and wait for APPROVED',
          'Optional: create Flows for booking/leads',
          'Send a test from WA Templates or Inbox',
        ],
      },
    },
  });
}));

router.get('/whatsapp/embedded-signup/config', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (_req, res) => {
  const WhatsAppEmbeddedSignupService = require('../services/saas/WhatsAppEmbeddedSignupService');
  res.json({ ok: true, data: WhatsAppEmbeddedSignupService.getPublicConfig() });
}));

/**
 * Complete Meta Embedded Signup: exchange code, save WABA credentials, subscribe webhooks, register number.
 * Body: { code, waba_id?, phone_number_id?, event?, pin? }
 */
router.post('/whatsapp/embedded-signup/complete', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const WhatsAppEmbeddedSignupService = require('../services/saas/WhatsAppEmbeddedSignupService');
  const body = req.body || {};
  try {
    const data = await WhatsAppEmbeddedSignupService.completeEmbeddedSignup({
      clientId: req.tenant.clientId,
      code: body.code,
      wabaId: body.waba_id || body.wabaId || '',
      phoneNumberId: body.phone_number_id || body.phoneNumberId || '',
      event: body.event || '',
      pin: body.pin || '',
    });
    res.status(201).json({ ok: true, data });
  } catch (err) {
    const status = err.status || err.response?.status || 400;
    res.status(status).json({
      ok: false,
      message: err.message || 'WhatsApp Embedded Signup failed',
    });
  }
}));

/** Re-register Cloud API phone (owner/manager) — used if auto-register failed during signup. */
router.post('/whatsapp/register', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const pin = String(req.body?.pin || '').trim();
  const data = await WhatsAppService.registerPhoneNumber({
    clientId: req.tenant.clientId,
    pin,
  });
  await SaasWhatsAppAccount.updateOne(
    { client_id: req.tenant.clientId, phone_number_id: data.phone_number_id },
    { $set: { phone_registered_at: new Date(), last_register_error: '' } }
  );
  res.json({ ok: true, data });
}));

router.get('/whatsapp/account', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const doc = await SaasWhatsAppAccount.findOne({
    client_id: req.tenant.clientId,
    status: 'active',
  }).sort({ updated_at: -1 });

  if (!doc) {
    return res.json({ ok: true, data: null });
  }

  res.json({
    ok: true,
    data: {
      client_id: doc.client_id,
      waba_id: doc.waba_id,
      phone_number_id: doc.phone_number_id,
      display_phone_number: doc.display_phone_number || '',
      verified_name: doc.verified_name || '',
      mode: doc.mode,
      status: doc.status,
      coexistence: !!doc.coexistence,
      has_token: !!doc.access_token_encrypted,
      phone_registered_at: doc.phone_registered_at || null,
      last_register_error: doc.last_register_error || '',
      embedded_signup_at: doc.embedded_signup_at || null,
      dataset_id: doc.dataset_id || '',
      dataset_linked_at: doc.dataset_linked_at || null,
      last_conversion_at: doc.last_conversion_at || null,
      last_conversion_event_name: doc.last_conversion_event_name || '',
      updated_at: doc.updated_at,
    },
  });
}));

/** WhatsApp Conversions API (Events Manager) — dataset + test events. */
router.get('/whatsapp/conversions/status', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const WhatsAppConversionsService = require('../services/saas/WhatsAppConversionsService');
  const data = await WhatsAppConversionsService.getConversionsStatus(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.post('/whatsapp/conversions/dataset', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const WhatsAppConversionsService = require('../services/saas/WhatsAppConversionsService');
  try {
    const force = req.body?.force !== false; // default true: always bind to this client's WABA dataset
    const data = await WhatsAppConversionsService.ensureDataset(req.tenant.clientId, { force });
    res.json({ ok: true, data });
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ ok: false, message: err.message, meta: err.meta || null });
  }
}));

router.post('/whatsapp/conversions/decommission', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const WhatsAppConversionsService = require('../services/saas/WhatsAppConversionsService');
  const data = await WhatsAppConversionsService.decommissionDataset(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.post('/whatsapp/conversions/test-event', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const WhatsAppConversionsService = require('../services/saas/WhatsAppConversionsService');
  try {
    const data = await WhatsAppConversionsService.sendConversionEvent(req.tenant.clientId, {
      eventName: req.body?.eventName || req.body?.event_name || 'LeadSubmitted',
      ctwaClid: req.body?.ctwaClid || req.body?.ctwa_clid || '',
      contactWaId: req.body?.contactWaId || req.body?.contact_wa_id || '',
      currency: req.body?.currency || 'ZAR',
      value: req.body?.value,
      testEventCode:
        req.body?.testEventCode ||
        req.body?.test_event_code ||
        process.env.WHATSAPP_CAPI_TEST_EVENT_CODE ||
        '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    try {
      const SaasWhatsAppAccount = require('../models/SaasWhatsAppAccount');
      await SaasWhatsAppAccount.updateOne(
        { client_id: req.tenant.clientId, status: 'active' },
        { $set: { last_conversion_error: String(err.message || '').slice(0, 500) } }
      );
    } catch {
      /* ignore */
    }
    const status = err.status || 500;
    res.status(status).json({ ok: false, message: err.message, meta: err.meta || null });
  }
}));

/** Owner alert settings as the dashboard shows them (see services/saas/OwnerAlertService.js). */
function ownerAlertSettings(client, account) {
  const wa = client?.whatsapp || {};
  const events = wa.ownerAlertEvents || {};
  return {
    ownerAlertsEnabled: wa.ownerAlertsEnabled === true,
    ownerAlertPhone: wa.ownerAlertPhone || '',
    ownerAlertTarget: wa.ownerAlertTarget === 'business' ? 'business' : 'personal',
    ownerAlertBusinessNumber: String(account?.display_phone_number || '').replace(/\D/g, ''),
    ownerAlertEvents: {
      booking: events.booking !== false,
      order: events.order !== false,
      reschedule: events.reschedule !== false,
      message: events.message !== false,
    },
    ownerAlertEmailFallback: wa.ownerAlertEmailFallback !== false,
  };
}

/** Readiness for client WhatsApp Cloud API notifications (toggle + credits + sender). */
router.get('/whatsapp/status', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const clientId = req.tenant.clientId;
  const client = await Client.findOne({ clientID: clientId }).select('whatsapp companyName');
  const notificationsEnabled = client?.whatsapp?.notificationsEnabled === true;

  const ownAccount = await SaasWhatsAppAccount.findOne({
    client_id: clientId,
    status: 'active',
  })
    .sort({ updated_at: -1 })
    .lean();

  // Sends never fall back to Khana's WABA — status must match that (App Review screencasts).
  const usingOwnAccount = !!ownAccount;
  const hasSender = usingOwnAccount;

  const billing = await BillingService.ensureAccount(clientId);
  const creditBalance = Number(billing.credit_balance || 0);
  const creditsOk = clientId === 'Khana' || creditBalance > 0;

  const ready = notificationsEnabled && hasSender && creditsOk;

  res.json({
    ok: true,
    data: {
      notificationsEnabled,
      ...ownerAlertSettings(client, ownAccount),
      hasSender,
      usingOwnAccount,
      usingKhanaFallback: false,
      creditBalance,
      creditsOk,
      ready,
      sender: usingOwnAccount
        ? {
            source: 'client',
            phone_number_id: ownAccount.phone_number_id,
            waba_id: ownAccount.waba_id,
          }
        : null,
      checklist: [
        {
          id: 'notifications',
          label: 'Automated alerts enabled',
          ok: notificationsEnabled,
        },
        {
          id: 'sender',
          label: usingOwnAccount
            ? 'Sender ready (your Cloud API number)'
            : 'Save this client’s own WhatsApp Cloud API credentials',
          ok: hasSender,
        },
        {
          id: 'credits',
          label: 'WhatsApp credits available',
          ok: creditsOk,
        },
      ],
    },
  });
}));

/** Persist notifications toggle without saving the whole Account Management form. */
router.put('/whatsapp/notifications', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const body = req.body || {};
  const clientId = req.tenant.clientId;
  const $set = {};

  // Each field is optional so the owner-alert form does not switch customer notifications off.
  if ('enabled' in body || 'notificationsEnabled' in body) {
    $set['whatsapp.notificationsEnabled'] = body.enabled === true || body.notificationsEnabled === true;
  }
  if ('ownerAlertsEnabled' in body) {
    $set['whatsapp.ownerAlertsEnabled'] = body.ownerAlertsEnabled === true;
  }
  if ('ownerAlertPhone' in body) {
    const raw = String(body.ownerAlertPhone || '').trim();
    const phone = raw ? normalizePhoneE164(raw) : '';
    if (raw && !phone) {
      return res.status(400).json({ ok: false, message: 'Enter a valid phone number, e.g. 082 123 4567 or +27821234567.' });
    }
    $set['whatsapp.ownerAlertPhone'] = String(phone || '').replace(/\D/g, '');
  }
  if ('ownerAlertTarget' in body) {
    const target = String(body.ownerAlertTarget || '').trim().toLowerCase();
    if (!['personal', 'business'].includes(target)) {
      return res.status(400).json({ ok: false, message: 'ownerAlertTarget must be "personal" or "business".' });
    }
    $set['whatsapp.ownerAlertTarget'] = target;
  }
  if (body.ownerAlertEvents && typeof body.ownerAlertEvents === 'object') {
    for (const event of ['booking', 'order', 'reschedule', 'message']) {
      if (event in body.ownerAlertEvents) {
        $set[`whatsapp.ownerAlertEvents.${event}`] = body.ownerAlertEvents[event] === true;
      }
    }
  }
  if ('ownerAlertEmailFallback' in body) {
    $set['whatsapp.ownerAlertEmailFallback'] = body.ownerAlertEmailFallback === true;
  }
  if (!Object.keys($set).length) {
    return res.status(400).json({ ok: false, message: 'Nothing to update' });
  }

  const client = await Client.findOneAndUpdate(
    { clientID: clientId },
    { $set },
    { new: true }
  ).select('whatsapp companyName clientID');

  if (!client) {
    return res.status(404).json({ ok: false, message: 'Client not found' });
  }

  res.json({
    ok: true,
    data: {
      clientID: client.clientID,
      notificationsEnabled: client.whatsapp?.notificationsEnabled === true,
      ...ownerAlertSettings(
        client,
        await SaasWhatsAppAccount.findOne({ client_id: clientId, status: 'active' })
          .sort({ updated_at: -1 })
          .select('display_phone_number')
          .lean()
      ),
    },
  });
}));

router.get('/whatsapp/inbox/threads', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const limit = Number(req.query.limit) || 40;
  const q = String(req.query.q || req.query.search || '').trim();
  const stage = String(req.query.stage || '').trim();
  const label = String(req.query.label || '').trim();
  const assignee = String(req.query.assignee || '').trim();
  const unreadOnly =
    req.query.unread === '1' ||
    req.query.unread === 'true' ||
    String(req.query.unread_only || '').toLowerCase() === 'true';
  const assigneeMemberId =
    String(req.tenant?.userId || req.teamSession?.member?._id || '').trim();
  const threads = await WhatsAppInboxService.listThreads(req.tenant.clientId, {
    limit,
    q,
    stage,
    label,
    assignee,
    assigneeMemberId,
    unreadOnly,
  });
  res.json({ ok: true, data: { threads } });
}));

router.patch(
  '/whatsapp/inbox/threads/:contactWaId',
  requireRoles('owner', 'manager', 'operator'),
  wrapRoute(async (req, res) => {
    const data = await WhatsAppInboxService.updateThreadMeta(
      req.tenant.clientId,
      req.params.contactWaId,
      req.body || {}
    );
    res.json({ ok: true, data });
  })
);

router.get(
  '/whatsapp/inbox/threads/:contactWaId/notes',
  requireRoles('owner', 'manager', 'operator', 'viewer'),
  wrapRoute(async (req, res) => {
    const notes = await WhatsAppInboxService.listThreadNotes(
      req.tenant.clientId,
      req.params.contactWaId
    );
    res.json({ ok: true, data: { notes } });
  })
);

router.post(
  '/whatsapp/inbox/threads/:contactWaId/notes',
  requireRoles('owner', 'manager', 'operator'),
  wrapRoute(async (req, res) => {
    const memberId = String(req.tenant?.userId || req.teamSession?.member?._id || '').trim();
    const name = String(
      req.teamSession?.member?.displayName ||
        [req.teamSession?.member?.firstName, req.teamSession?.member?.lastName].filter(Boolean).join(' ') ||
        req.tenant?.role ||
        'Team'
    ).trim();
    const note = await WhatsAppInboxService.createThreadNote(
      req.tenant.clientId,
      req.params.contactWaId,
      req.body || {},
      { memberId, name }
    );
    res.status(201).json({ ok: true, data: note });
  })
);

router.delete(
  '/whatsapp/inbox/threads/:contactWaId/notes/:noteId',
  requireRoles('owner', 'manager', 'operator'),
  wrapRoute(async (req, res) => {
    const data = await WhatsAppInboxService.deleteThreadNote(
      req.tenant.clientId,
      req.params.contactWaId,
      req.params.noteId,
      {
        memberId: String(req.tenant?.userId || req.teamSession?.member?._id || '').trim(),
        role: req.tenant?.role,
      }
    );
    res.json({ ok: true, data });
  })
);

router.get('/whatsapp/templates', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const status = String(req.query.status || '').trim();
  const templates = await WhatsAppInboxService.listMessageTemplates(req.tenant.clientId, { status });
  res.json({ ok: true, data: { templates } });
}));

router.get('/whatsapp/templates/starters', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (_req, res) => {
  const { listWhatsAppTemplateStarterSummaries } = require('../helpers/whatsappTemplateStarters');
  res.json({
    ok: true,
    data: {
      starters: listWhatsAppTemplateStarterSummaries(),
    },
  });
}));

router.post('/whatsapp/templates/sync', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.syncMessageTemplates(req.tenant.clientId);
  res.json({ ok: true, data });
}));

/** Create / submit a template to Meta for approval (starter id or custom body). */
router.post('/whatsapp/templates', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const data = await WhatsAppInboxService.createMessageTemplate(req.tenant.clientId, req.body || {});
    res.status(201).json({ ok: true, data });
  } catch (err) {
    const status = err.status || err.response?.status || 400;
    res.status(status).json({
      ok: false,
      message: err.message || 'Could not create WhatsApp template',
    });
  }
}));

router.delete('/whatsapp/templates', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const name = req.body?.name || req.query?.name || '';
  const language = req.body?.language || req.query?.language || '';
  try {
    const data = await WhatsAppInboxService.deleteMessageTemplate(req.tenant.clientId, { name, language });
    res.json({ ok: true, data });
  } catch (err) {
    const status = err.status || err.response?.status || 400;
    res.status(status).json({
      ok: false,
      message: err.message || 'Could not delete WhatsApp template',
    });
  }
}));

router.post('/whatsapp/templates/coach', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const { coachWhatsAppTemplate } = require('../helpers/whatsappTemplateCoach');
  res.json({ ok: true, data: coachWhatsAppTemplate(req.body || {}) });
}));

router.post('/whatsapp/templates/pack', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const data = await WhatsAppService.installTemplatePack(req.tenant.clientId, {
      actor: req.user?.email || req.user?.memberId || '',
    });
    res.status(201).json({ ok: true, data });
  } catch (err) {
    const status = err.status || 400;
    res.status(status).json({ ok: false, message: err.message || 'Pack install failed' });
  }
}));

router.get('/whatsapp/health', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await WhatsAppService.getHealth(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.post('/whatsapp/broadcasts/estimate', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await WhatsAppService.estimateBroadcastCredits(req.tenant.clientId, {
    recipientCount: req.body?.recipientCount ?? req.body?.recipient_count,
    messageType: req.body?.messageType || req.body?.message_type || 'utility',
  });
  res.json({ ok: true, data });
}));

router.post('/whatsapp/messages/test-to-me', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const data = await WhatsAppService.sendTestToMe(req.tenant.clientId, {
      to: req.body?.to || '',
      templateName: req.body?.templateName || req.body?.template_name || 'hello_world',
      language: req.body?.language || '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    const status = err.status || 400;
    res.status(status).json({ ok: false, message: err.message || 'Test send failed' });
  }
}));

router.get('/whatsapp/audit', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const SaasWhatsAppAuditLog = require('../models/SaasWhatsAppAuditLog');
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
  const rows = await SaasWhatsAppAuditLog.find({ client_id: req.tenant.clientId })
    .sort({ created_at: -1 })
    .limit(limit)
    .lean();
  res.json({
    ok: true,
    data: {
      events: rows.map((r) => ({
        id: String(r._id),
        action: r.action,
        actor: r.actor || '',
        template_name: r.template_name || '',
        detail: r.detail || '',
        created_at: r.created_at,
      })),
    },
  });
}));

/** WhatsApp Flows — in-chat forms (booking, leads, contact). */
router.get('/whatsapp/flows/starters', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const WhatsAppFlowsService = require('../services/saas/WhatsAppFlowsService');
  const client = await Client.findOne({ clientID: req.tenant.clientId }).select('companyName').lean();
  res.json({
    ok: true,
    data: {
      starters: WhatsAppFlowsService.listStarters(client?.companyName || req.tenant.clientId),
    },
  });
}));

router.get('/whatsapp/flows', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const WhatsAppFlowsService = require('../services/saas/WhatsAppFlowsService');
  const flows = await WhatsAppFlowsService.listFlows(req.tenant.clientId);
  res.json({ ok: true, data: { flows } });
}));

router.post('/whatsapp/flows/sync', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const WhatsAppFlowsService = require('../services/saas/WhatsAppFlowsService');
  try {
    const data = await WhatsAppFlowsService.syncFlows(req.tenant.clientId);
    res.json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'Flow sync failed' });
  }
}));

router.post('/whatsapp/flows', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const WhatsAppFlowsService = require('../services/saas/WhatsAppFlowsService');
  try {
    const data = await WhatsAppFlowsService.createFromStarter(req.tenant.clientId, {
      starterId: req.body?.starter || req.body?.starterId || req.body?.starter_id,
      publish: req.body?.publish !== false,
      name: req.body?.name || '',
    });
    res.status(201).json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'Could not create Flow' });
  }
}));

router.post('/whatsapp/flows/send', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const WhatsAppFlowsService = require('../services/saas/WhatsAppFlowsService');
  try {
    const data = await WhatsAppFlowsService.sendFlowMessage(req.tenant.clientId, {
      to: req.body?.to,
      flowId: req.body?.flow_id || req.body?.flowId,
      flowName: req.body?.flow_name || req.body?.flowName,
      body: req.body?.body,
      header: req.body?.header,
      footer: req.body?.footer,
      cta: req.body?.cta || req.body?.flow_cta,
    });
    res.status(202).json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'Could not send Flow' });
  }
}));

router.post('/whatsapp/flows/:flowId/publish', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const WhatsAppFlowsService = require('../services/saas/WhatsAppFlowsService');
  try {
    const data = await WhatsAppFlowsService.publishFlow(req.tenant.clientId, req.params.flowId);
    res.json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'Publish failed' });
  }
}));

router.get('/whatsapp/inbox/auto-rules', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const rules = await WhatsAppInboxService.listAutoRules(req.tenant.clientId);
  res.json({ ok: true, data: { rules } });
}));

router.post('/whatsapp/inbox/auto-rules', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const rule = await WhatsAppInboxService.createAutoRule(req.tenant.clientId, req.body || {});
  res.status(201).json({ ok: true, data: rule });
}));

router.patch('/whatsapp/inbox/auto-rules/:id', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const rule = await WhatsAppInboxService.updateAutoRule(req.tenant.clientId, req.params.id, req.body || {});
  res.json({ ok: true, data: rule });
}));

router.delete('/whatsapp/inbox/auto-rules/:id', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.deleteAutoRule(req.tenant.clientId, req.params.id);
  res.json({ ok: true, data });
}));

router.get('/whatsapp/inbox/broadcasts', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const broadcasts = await WhatsAppInboxService.listBroadcasts(req.tenant.clientId);
  res.json({ ok: true, data: { broadcasts } });
}));

router.get('/whatsapp/inbox/broadcasts/:id', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const broadcast = await WhatsAppInboxService.getBroadcast(req.tenant.clientId, req.params.id);
  res.json({ ok: true, data: broadcast });
}));

router.post('/whatsapp/inbox/broadcasts', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.createBroadcast(
    req.tenant.clientId,
    req.body || {},
    {
      memberId: String(req.tenant?.userId || '').trim(),
      userId: String(req.tenant?.userId || '').trim(),
      role: req.tenant?.role,
    }
  );
  res.status(202).json({ ok: true, data });
}));

router.get('/whatsapp/inbox/unread', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.getUnreadSummary(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/whatsapp/inbox/window-alerts', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const { processWindowCloseAlertsForClient } = require('../helpers/whatsappWindowCloseAlerts');
  const data = await processWindowCloseAlertsForClient(req.tenant.clientId, { dryRun: true });
  res.json({ ok: true, data });
}));

router.post('/whatsapp/inbox/window-alerts/run', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { processWindowCloseAlertsForClient } = require('../helpers/whatsappWindowCloseAlerts');
  const data = await processWindowCloseAlertsForClient(req.tenant.clientId, { dryRun: false });
  res.json({ ok: true, data });
}));

router.get('/whatsapp/inbox/assignees', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.listAssignees(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/whatsapp/inbox/canned', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const replies = await WhatsAppInboxService.listCannedReplies(req.tenant.clientId);
  res.json({ ok: true, data: { replies } });
}));

router.post('/whatsapp/inbox/canned', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const reply = await WhatsAppInboxService.createCannedReply(req.tenant.clientId, req.body || {});
  res.status(201).json({ ok: true, data: reply });
}));

router.delete('/whatsapp/inbox/canned/:id', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.deleteCannedReply(req.tenant.clientId, req.params.id);
  res.json({ ok: true, data });
}));

router.get('/whatsapp/inbox/contact-context/:contactWaId', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.getContactContext(req.tenant.clientId, req.params.contactWaId);
  res.json({ ok: true, data });
}));

router.put(
  '/whatsapp/inbox/customers/:customerId',
  requireRoles('owner', 'manager', 'operator'),
  wrapRoute(async (req, res) => {
    const data = await WhatsAppInboxService.updateCustomer(
      req.tenant.clientId,
      req.params.customerId,
      req.body || {}
    );
    res.json({ ok: true, data });
  })
);

router.get('/whatsapp/inbox/customers/:customerId', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await WhatsAppInboxService.getCustomerSummary(req.tenant.clientId, req.params.customerId);
  res.json({ ok: true, data });
}));

router.put('/whatsapp/inbox/threads/:contactWaId/assign', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const memberId = req.body?.member_id ?? req.body?.memberId ?? '';
  const data = await WhatsAppInboxService.assignThread({
    clientId: req.tenant.clientId,
    contactWaId: req.params.contactWaId,
    memberId,
  });
  res.json({ ok: true, data });
}));

router.get('/whatsapp/inbox/mine', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const memberId = String(req.tenant?.userId || req.teamSession?.member?._id || '').trim();
  const chats = await WhatsAppInboxService.listMyPriorityChats(req.tenant.clientId, memberId);
  res.json({
    ok: true,
    data: {
      chats,
      count: chats.length,
      unread: chats.reduce((sum, chat) => sum + (chat.unread || 0), 0),
    },
  });
}));

router.post(
  '/whatsapp/inbox/contacts/:contactWaId/customer',
  requireRoles('owner', 'manager', 'operator'),
  wrapRoute(async (req, res) => {
    const data = await WhatsAppInboxService.createCustomerFromContact(
      req.tenant.clientId,
      req.params.contactWaId,
      req.body || {}
    );
    res.status(201).json({ ok: true, data });
  })
);

router.get('/whatsapp/inbox/threads/:contactWaId', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const limit = Number(req.query.limit) || 100;
  const thread = await WhatsAppInboxService.getThread(req.tenant.clientId, req.params.contactWaId, { limit });
  res.json({ ok: true, data: thread });
}));

router.post(
  '/whatsapp/inbox/threads/:contactWaId/template',
  requireRoles('owner', 'manager', 'operator'),
  idempotencyGuard('saas.whatsapp.inbox.template'),
  wrapRoute(async (req, res) => {
    const templateName = req.body?.templateName || req.body?.template_name || 'hello_world';
    const language = req.body?.language || req.body?.template_language || '';
    const components = req.body?.components;
    const data = await WhatsAppInboxService.sendInboxTemplate({
      clientId: req.tenant.clientId,
      contactWaId: req.params.contactWaId,
      templateName,
      language,
      components,
    });
    res.status(202).json({ ok: true, data });
  })
);

router.get('/whatsapp/inbox/messages/:wamid/media', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const media = await WhatsAppInboxService.downloadMessageMedia(req.tenant.clientId, req.params.wamid);
  res.setHeader('Content-Type', media.mimeType);
  res.setHeader('Content-Length', media.buffer.length);
  // Media for a wamid never changes — let the browser keep it instead of re-proxying it from Meta.
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  if (media.filename) {
    res.setHeader('Content-Disposition', `inline; filename="${String(media.filename).replace(/"/g, '')}"`);
  }
  res.send(media.buffer);
}));

router.delete('/whatsapp/inbox/messages/:wamid', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const deletedBy =
    req.tenant?.userId ||
    req.teamSession?.member?.email ||
    req.tenant?.role ||
    '';
  const data = await WhatsAppInboxService.deleteMessage(req.tenant.clientId, req.params.wamid, {
    deletedBy: String(deletedBy),
  });
  res.json({ ok: true, data });
}));

router.delete(
  '/whatsapp/inbox/threads/:contactWaId',
  requireRoles('owner', 'manager', 'operator'),
  wrapRoute(async (req, res) => {
    const deletedBy =
      req.tenant?.userId ||
      req.teamSession?.member?.email ||
      req.tenant?.role ||
      '';
    const data = await WhatsAppInboxService.deleteThread(req.tenant.clientId, req.params.contactWaId, {
      deletedBy: String(deletedBy),
    });
    res.json({ ok: true, data });
  })
);

router.post('/whatsapp/inbox/reply', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const to = req.body?.to || req.body?.contact_wa_id || req.body?.contactWaId;
  const text = req.body?.text || req.body?.message || req.body?.body;
  const data = await WhatsAppInboxService.sendTextReply({
    clientId: req.tenant.clientId,
    to,
    text,
  });
  res.status(202).json({ ok: true, data });
}));

router.post('/whatsapp/inbox/product', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const to = req.body?.to || req.body?.contact_wa_id || req.body?.contactWaId;
  const productId = req.body?.productId || req.body?.product_id;
  const data = await WhatsAppInboxService.sendProductShare({
    clientId: req.tenant.clientId,
    to,
    productId,
  });
  res.status(202).json({ ok: true, data });
}));

router.get('/whatsapp/inbox/stats', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const days = req.query.days || 30;
  const data = await WhatsAppInboxService.getInboxStats({
    clientId: req.tenant.clientId,
    days,
  });
  res.json({ ok: true, data });
}));

router.post(
  '/whatsapp/inbox/media',
  requireRoles('owner', 'manager', 'operator'),
  inboxUpload.single('file'),
  wrapRoute(async (req, res) => {
    const to = req.body?.to || req.body?.contact_wa_id || req.body?.contactWaId;
    if (!req.file) {
      return res.status(400).json({ ok: false, message: 'file is required' });
    }
    const data = await WhatsAppInboxService.sendMediaReply({
      clientId: req.tenant.clientId,
      to,
      fileBuffer: req.file.buffer,
      mimeType: req.file.mimetype,
      filename: req.file.originalname,
      caption: req.body?.caption || req.body?.text || '',
    });
    res.status(202).json({ ok: true, data });
  })
);

router.post('/whatsapp/messages/template', requireRoles('owner', 'manager', 'operator'), idempotencyGuard('saas.whatsapp.template.send'), wrapRoute(async (req, res) => {
  const { to, templateName, languageCode, components, messageType } = req.body;
  const data = await WhatsAppService.sendTemplateMessage({
    clientId: req.tenant.clientId,
    to,
    templateName,
    languageCode,
    components,
    messageType: messageType || 'utility',
  });
  res.status(202).json({ ok: true, data });
}));

router.post('/whatsapp/messages/test', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const { to, templateName = 'order_confirmation' } = req.body || {};
  if (!to) {
    return res.status(400).json({ ok: false, message: 'to (phone number) is required' });
  }

  const client = await Client.findOne({ clientID: req.tenant.clientId }).select('companyName');
  const companyName = client?.companyName || req.tenant.clientId;

  const data = await sendWhatsAppTestTemplate({
    clientId: req.tenant.clientId,
    to,
    templateName,
    companyName,
  });

  res.status(202).json({ ok: true, data });
}));

async function sendWhatsAppTestTemplate({ clientId, to, templateName, companyName }) {
  const name = templateName || 'order_confirmation';
  if (name === 'order_status_update') {
    return WhatsAppService.notifyOrderStatus({
      clientId,
      to,
      companyName,
      orderRef: 'TEST-001',
      status: 'processing',
    });
  }
  if (name === 'booking_confirmation') {
    return WhatsAppService.notifyBookingConfirmation({
      clientId,
      to,
      companyName,
      bookingRef: 'TEST-BK',
      when: 'Tomorrow 10:00',
    });
  }
  if (name === 'booking_reminder') {
    return WhatsAppService.notifyBookingReminder({
      clientId,
      to,
      companyName,
      bookingRef: 'TEST-BK',
      when: 'Tomorrow 10:00',
    });
  }
  if (name === 'account_verification') {
    return WhatsAppService.notifyVerificationCode({
      clientId,
      to,
      companyName,
      code: '123456',
    });
  }
  return WhatsAppService.notifyOrderConfirmation({
    clientId,
    to,
    companyName,
    orderRef: 'TEST-001',
    total: 'R0.00',
  });
}

router.post('/ads/accounts', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { ad_account_id, ownership_type, meta_business_id } = req.body;
  if (!ad_account_id) return res.status(400).json({ ok: false, message: 'ad_account_id is required' });
  const account = await AdsService.attachAdAccount({
    clientId: req.tenant.clientId,
    adAccountId: ad_account_id,
    ownershipType: ownership_type,
    metaBusinessId: meta_business_id,
  });
  res.status(201).json({ ok: true, data: account });
}));

router.post('/ads/campaigns', requireRoles('owner', 'manager'), idempotencyGuard('saas.ads.campaign.create'), wrapRoute(async (req, res) => {
  const { name, objective, budget, access_token } = req.body;
  if (!name || !objective) {
    return res.status(400).json({ ok: false, message: 'name and objective are required' });
  }
  const campaign = await AdsService.createCampaign({
    clientId: req.tenant.clientId,
    name,
    objective,
    budget,
    accessToken: access_token,
  });
  res.status(201).json({ ok: true, data: campaign });
}));

router.get('/crm/board', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await CrmWorkspaceService.getBoard(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.put('/crm/stages', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { stages } = req.body || {};
  const data = await CrmWorkspaceService.upsertStages(req.tenant.clientId, stages);
  res.json({ ok: true, data });
}));

router.post('/crm/opportunities', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const body = req.body || {};
  if (!body.title) {
    return res.status(400).json({ ok: false, message: 'title is required' });
  }
  const data = await CrmWorkspaceService.createOpportunity(req.tenant.clientId, body, {
    userId: req.tenant.userId,
    name: String(body.owner_name || ''),
  });
  res.status(201).json({ ok: true, data });
}));

router.patch('/crm/opportunities/:id', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const data = await CrmWorkspaceService.updateOpportunity(req.tenant.clientId, req.params.id, req.body || {});
  res.json({ ok: true, data });
}));

router.get('/crm/tasks', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await CrmWorkspaceService.listTasks(req.tenant.clientId, {
    status: req.query.status,
    due: req.query.due,
  });
  res.json({ ok: true, data });
}));

router.post('/crm/tasks', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const body = req.body || {};
  if (!body.title) {
    return res.status(400).json({ ok: false, message: 'title is required' });
  }
  const data = await CrmWorkspaceService.createTask(req.tenant.clientId, body, {
    userId: req.tenant.userId,
    name: String(body.assignee_name || ''),
  });
  res.status(201).json({ ok: true, data });
}));

router.patch('/crm/tasks/:id', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  const data = await CrmWorkspaceService.updateTask(req.tenant.clientId, req.params.id, req.body || {});
  res.json({ ok: true, data });
}));

router.get('/crm/templates', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (_req, res) => {
  const data = await CrmWorkspaceService.getVerticalTemplates();
  res.json({ ok: true, data });
}));

router.post('/crm/templates/apply', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { vertical } = req.body || {};
  if (!vertical) {
    return res.status(400).json({ ok: false, message: 'vertical is required' });
  }
  const data = await CrmWorkspaceService.applyVerticalTemplate(req.tenant.clientId, vertical, {
    actorName: String(req.body?.assignee_name || ''),
  });
  res.json({ ok: true, data });
}));

router.get('/crm/export.csv', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const type = String(req.query.type || 'opportunities');
  const csv = await CrmWorkspaceService.exportCsv(req.tenant.clientId, type);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="crm-${type}.csv"`);
  res.status(200).send(csv);
}));

router.post('/crm/reminders/run', requireRoles('owner', 'manager'), wrapRoute(async (_req, res) => {
  const data = await CrmWorkspaceService.processRemindersTick({});
  res.json({ ok: true, data });
}));

router.get('/meta/instagram/oauth/start', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const url = InstagramOAuthService.buildAuthorizeUrl(req.tenant.clientId);
  res.json({ ok: true, data: { url, debug: InstagramOAuthService.getAuthorizeDebug() } });
}));

router.get('/meta/instagram/oauth/status', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await InstagramOAuthService.getConnectionStatus(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.post('/meta/instagram/oauth/disconnect', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const data = await InstagramOAuthService.disconnect(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/meta/oauth/start', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const url = MetaOAuthService.buildAuthorizeUrl(req.tenant.clientId);
  const debug = MetaOAuthService.getAuthorizeDebug();
  res.json({ ok: true, data: { url, ...debug } });
}));

router.get('/meta/oauth/status', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await MetaOAuthService.getConnectionStatus(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/meta/app-permissions', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const { APPROVED_PERMISSIONS, PENDING_PERMISSIONS, META_BUSINESS_ADMIN_HELP } = require('../helpers/metaAppPermissions');
  const ApiMonitorService = require('../services/saas/ApiMonitorService');
  const [status, monitor] = await Promise.all([
    MetaOAuthService.getConnectionStatus(req.tenant.clientId),
    ApiMonitorService.getSummary({ clientId: req.tenant.clientId, days: 7 }),
  ]);
  res.json({
    ok: true,
    data: {
      approved: APPROVED_PERMISSIONS,
      pending: PENDING_PERMISSIONS,
      connection: status,
      metaBusinessAdminHelp: META_BUSINESS_ADMIN_HELP,
      monitor,
      monitorUiUrl: `${(process.env.PUBLIC_API_URL || process.env.API_PUBLIC_URL || '').replace(/\/$/, '')}/public/admin/api-monitor.html`,
    },
  });
}));

router.get('/api-monitor/summary', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const ApiMonitorService = require('../services/saas/ApiMonitorService');
  const days = req.query.days;
  const data = await ApiMonitorService.getSummary({
    clientId: req.tenant.clientId,
    days,
  });
  res.json({ ok: true, data });
}));

router.get('/api-monitor/events', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const ApiMonitorService = require('../services/saas/ApiMonitorService');
  const days = Math.min(Math.max(Number(req.query.days || 7), 1), 90);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const data = await ApiMonitorService.listEvents({
    clientId: req.tenant.clientId,
    integration: req.query.integration,
    outcome: req.query.outcome,
    cause: req.query.cause,
    limit: req.query.limit,
    since,
  });
  res.json({ ok: true, data });
}));

router.post('/meta/oauth/disconnect', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const data = await MetaOAuthService.disconnect(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/meta/pages', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await MetaAdsService.listPages(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/meta/ad-accounts', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await MetaAdsService.listAdAccounts(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.put('/meta/selection', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { page_id: pageId, ad_account_id: adAccountId } = req.body || {};
  if (!pageId && !adAccountId) {
    return res.status(400).json({ ok: false, message: 'page_id or ad_account_id is required' });
  }
  const data = await MetaAdsService.updateSelection(req.tenant.clientId, { pageId, adAccountId });
  res.json({ ok: true, data });
}));

router.get('/meta/posts', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const limit = req.query.limit;
  try {
    const data = await MetaAdsService.listPagePosts(req.tenant.clientId, { limit });
    // Permission soft-fails return posts: [] + error — still 200 so UI can show the hint.
    res.json({ ok: true, data });
  } catch (err) {
    res.status(400).json({
      ok: false,
      message: err.message || 'Could not load Page posts',
      data: { posts: [], error: err.message || 'Could not load Page posts' },
    });
  }
}));

router.get('/meta/organic-posts', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const limit = req.query.limit;
  const data = await MetaAdsService.listOrganicPosts(req.tenant.clientId, { limit });
  res.json({ ok: true, data });
}));

router.post('/meta/publish', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const body = req.body || {};
    const mediaType = String(body.mediaType || body.media_type || 'IMAGE').toUpperCase();
    const imageUrls = Array.isArray(body.imageUrls)
      ? body.imageUrls
      : Array.isArray(body.image_urls)
        ? body.image_urls
        : [];
    const destinations = body.destinations || body.destination || ['instagram'];
    const data = await MetaAdsService.publishSocialPost(req.tenant.clientId, {
      destinations,
      mediaType,
      imageUrl: body.imageUrl || body.image_url || '',
      videoUrl: body.videoUrl || body.video_url || '',
      imageUrls,
      caption: body.caption || '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message });
  }
}));

router.post('/meta/facebook/publish', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const body = req.body || {};
    const mediaType = String(body.mediaType || body.media_type || 'IMAGE').toUpperCase();
    const imageUrls = Array.isArray(body.imageUrls)
      ? body.imageUrls
      : Array.isArray(body.image_urls)
        ? body.image_urls
        : [];
    const data = await MetaAdsService.publishFacebookPagePost(req.tenant.clientId, {
      mediaType,
      imageUrl: body.imageUrl || body.image_url || '',
      videoUrl: body.videoUrl || body.video_url || '',
      imageUrls,
      caption: body.caption || '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message });
  }
}));

router.get('/meta/social-posts', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const SaasSocialPost = require('../models/SaasSocialPost');
  const rows = await SaasSocialPost.find({ client_id: req.tenant.clientId })
    .sort({ scheduledFor: -1, createdAt: -1 })
    .limit(50)
    .lean();
  res.json({
    ok: true,
    data: {
      posts: rows.map((p) => ({
        id: String(p._id),
        destinations: p.destinations,
        mediaType: p.mediaType,
        caption: p.caption,
        imageUrls: p.imageUrls,
        videoUrl: p.videoUrl,
        status: p.status,
        scheduledFor: p.scheduledFor,
        publishedAt: p.publishedAt,
        results: p.results,
        lastError: p.lastError,
        createdAt: p.createdAt,
      })),
    },
  });
}));

router.post('/meta/social-posts/schedule', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const SaasSocialPost = require('../models/SaasSocialPost');
  const body = req.body || {};
  const when = body.scheduledFor ? new Date(body.scheduledFor) : null;
  if (!when || Number.isNaN(when.getTime())) {
    return res.status(400).json({ ok: false, message: 'scheduledFor must be a valid date/time' });
  }
  if (when.getTime() < Date.now() + 30 * 1000) {
    return res.status(400).json({
      ok: false,
      message: 'Choose a time at least 30 seconds in the future, or publish now',
    });
  }

  const destinationsRaw = body.destinations || body.destination || ['instagram'];
  const destinations = (Array.isArray(destinationsRaw) ? destinationsRaw : [destinationsRaw])
    .map((d) => String(d || '').toLowerCase())
    .filter((d) => d === 'facebook' || d === 'instagram' || d === 'both');
  const normalized = destinations.includes('both')
    ? ['facebook', 'instagram']
    : [...new Set(destinations.length ? destinations : ['instagram'])];

  const imageUrls = Array.isArray(body.imageUrls)
    ? body.imageUrls.map((u) => String(u || '').trim()).filter(Boolean)
    : body.imageUrl
      ? [String(body.imageUrl).trim()]
      : [];

  const post = await SaasSocialPost.create({
    client_id: req.tenant.clientId,
    destinations: normalized,
    mediaType: String(body.mediaType || 'IMAGE').toUpperCase(),
    caption: String(body.caption || ''),
    imageUrls,
    videoUrl: String(body.videoUrl || ''),
    status: 'scheduled',
    scheduledFor: when,
  });

  try {
    const { getAgenda, isAgendaReady, isSchedulerDisabled, JOB_NAMES } = require('../config/agenda');
    if (isSchedulerDisabled() || !isAgendaReady()) {
      await SaasSocialPost.deleteOne({ _id: post._id });
      return res.status(503).json({
        ok: false,
        message:
          'Job scheduler is not running. Enable it on the server to schedule posts, or publish now.',
      });
    }
    const agenda = getAgenda();
    const job = agenda.create(JOB_NAMES.SOCIAL_POST, {
      clientId: req.tenant.clientId,
      postId: String(post._id),
    });
    job.schedule(when);
    await job.save();
    post.agendaJobId = String(job.attrs._id);
    await post.save();
  } catch (err) {
    await SaasSocialPost.deleteOne({ _id: post._id });
    return res.status(500).json({ ok: false, message: err.message || 'Failed to schedule post' });
  }

  res.status(201).json({
    ok: true,
    message: `Post scheduled for ${when.toISOString()}`,
    data: {
      id: String(post._id),
      status: post.status,
      scheduledFor: post.scheduledFor,
      destinations: post.destinations,
    },
  });
}));

router.delete('/meta/social-posts/:id/schedule', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const SaasSocialPost = require('../models/SaasSocialPost');
  const post = await SaasSocialPost.findOne({
    _id: req.params.id,
    client_id: req.tenant.clientId,
  });
  if (!post) return res.status(404).json({ ok: false, message: 'Scheduled post not found' });

  try {
    const { getAgenda, isAgendaReady, JOB_NAMES } = require('../config/agenda');
    if (isAgendaReady()) {
      await getAgenda().cancel({
        name: JOB_NAMES.SOCIAL_POST,
        'data.postId': String(post._id),
        'data.clientId': req.tenant.clientId,
      });
    }
  } catch (err) {
    console.warn('[meta social] cancel schedule:', err.message);
  }

  post.status = 'cancelled';
  post.agendaJobId = '';
  await post.save();
  res.json({ ok: true, message: 'Schedule cancelled', data: { id: String(post._id) } });
}));

router.get('/meta/instagram/media', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const limit = req.query.limit;
  const data = await MetaAdsService.listInstagramMedia(req.tenant.clientId, { limit });
  res.json({ ok: true, data });
}));

router.post('/meta/instagram/publish', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const body = req.body || {};
    const mediaType = String(body.mediaType || body.media_type || 'IMAGE').toUpperCase();
    const imageUrls = Array.isArray(body.imageUrls)
      ? body.imageUrls
      : Array.isArray(body.image_urls)
        ? body.image_urls
        : [];
    const data = await MetaAdsService.publishInstagramMedia(req.tenant.clientId, {
      mediaType,
      imageUrl: body.imageUrl || body.image_url || '',
      videoUrl: body.videoUrl || body.video_url || '',
      imageUrls,
      caption: body.caption || '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message });
  }
}));

router.post(
  '/meta/instagram/upload',
  requireRoles('owner', 'manager'),
  instagramMediaUpload.array('files', 10),
  wrapRoute(async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      return res.status(400).json({ ok: false, message: 'At least one image or video file is required' });
    }

    const { uploadPublicAsset } = require('../helpers/publicAssetUpload');
    const crypto = require('crypto');
    const path = require('path');
    const uploaded = [];

    for (const file of files) {
      const mime = String(file.mimetype || '').toLowerCase();
      const isVideo = mime.startsWith('video/');
      const isImage = mime.startsWith('image/');
      if (!isVideo && !isImage) {
        return res.status(400).json({
          ok: false,
          message: `Unsupported file type: ${file.originalname || mime || 'unknown'}`,
        });
      }
      const ext =
        path.extname(file.originalname || '') ||
        (isVideo ? '.mp4' : '.jpg');
      const safeExt = String(ext).replace(/[^.a-zA-Z0-9]/g, '').slice(0, 8) || (isVideo ? '.mp4' : '.jpg');
      const repoPath = `public/uploads/instagram/${req.tenant.clientId}/${Date.now()}-${crypto
        .randomBytes(4)
        .toString('hex')}${safeExt.startsWith('.') ? safeExt : `.${safeExt}`}`;

      const asset = await uploadPublicAsset(file.buffer, repoPath, req, {
        resourceType: isVideo ? 'video' : 'image',
      });
      uploaded.push({
        url: asset.url,
        fileName: asset.fileName || file.originalname || 'upload',
        mediaKind: isVideo ? 'video' : 'image',
        storage: asset.storage,
        mime,
        size: file.size,
      });
    }

    res.status(201).json({
      ok: true,
      data: {
        files: uploaded,
        imageUrls: uploaded.filter((f) => f.mediaKind === 'image').map((f) => f.url),
        videoUrl: uploaded.find((f) => f.mediaKind === 'video')?.url || '',
      },
    });
  })
);

/**
 * Publish files selected in Khana:
 * - images are persisted using the existing Cloudinary → GitHub fallback
 * - videos/Reels are uploaded directly to Meta (resumable upload)
 */
router.post(
  '/meta/instagram/publish-upload',
  requireRoles('owner', 'manager'),
  instagramMediaUpload.array('files', 10),
  wrapRoute(async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      return res.status(400).json({ ok: false, message: 'At least one image or video is required' });
    }

    const mediaType = String(req.body?.mediaType || req.body?.media_type || 'IMAGE').toUpperCase();
    const caption = String(req.body?.caption || '');

    try {
      if (mediaType === 'VIDEO' || mediaType === 'REELS') {
        if (files.length !== 1 || !String(files[0].mimetype || '').startsWith('video/')) {
          return res.status(400).json({
            ok: false,
            message: 'Select exactly one video for a feed video or Reel',
          });
        }
        const data = await MetaAdsService.publishInstagramVideoBuffer(req.tenant.clientId, {
          buffer: files[0].buffer,
          mediaType,
          caption,
          contentType: files[0].mimetype,
        });
        return res.json({ ok: true, data });
      }

      const imageFiles = files.filter((file) =>
        String(file.mimetype || '').toLowerCase().startsWith('image/')
      );
      if (imageFiles.length !== files.length) {
        return res.status(400).json({ ok: false, message: 'Photo posts only accept image files' });
      }
      if (mediaType === 'CAROUSEL' && (imageFiles.length < 2 || imageFiles.length > 10)) {
        return res.status(400).json({
          ok: false,
          message: 'Instagram carousels require 2–10 images',
        });
      }

      const { uploadPublicAsset } = require('../helpers/publicAssetUpload');
      const crypto = require('crypto');
      const path = require('path');
      const imageUrls = [];
      for (const file of imageFiles) {
        const ext = path.extname(file.originalname || '') || '.jpg';
        const safeExt = String(ext).replace(/[^.a-zA-Z0-9]/g, '').slice(0, 8) || '.jpg';
        const repoPath = `public/uploads/instagram/${req.tenant.clientId}/${Date.now()}-${crypto
          .randomBytes(4)
          .toString('hex')}${safeExt.startsWith('.') ? safeExt : `.${safeExt}`}`;
        const asset = await uploadPublicAsset(file.buffer, repoPath, req, {
          resourceType: 'image',
        });
        imageUrls.push(asset.url);
      }

      const data = await MetaAdsService.publishInstagramMedia(req.tenant.clientId, {
        mediaType: imageUrls.length > 1 ? 'CAROUSEL' : 'IMAGE',
        imageUrl: imageUrls[0],
        imageUrls,
        caption,
      });
      return res.json({ ok: true, data });
    } catch (err) {
      return res.status(400).json({ ok: false, message: err.message });
    }
  })
);

router.post('/meta/pixel/test-event', requireRoles('owner', 'manager', 'operator'), wrapRoute(async (req, res) => {
  try {
    const data = await MetaAdsService.sendPixelTestEvent(req.tenant.clientId, {
      eventName: req.body?.eventName || req.body?.event_name || 'LeadSubmitted',
      testEventCode: req.body?.testEventCode || req.body?.test_event_code || '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(400).json({ ok: false, message: err.message });
  }
}));

router.get('/meta/insights', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  try {
    const data = await MetaAdsService.getInsights(req.tenant.clientId, {
      days: req.query.days,
      month: req.query.month,
      preset: req.query.preset,
    });
    res.json({ ok: true, data });
  } catch (err) {
    const statusCode = Number(err?.status) >= 400 ? Number(err.status) : 400;
    res.status(statusCode).json({ ok: false, message: err.message || 'Insights failed' });
  }
}));

router.post('/meta/boost', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const {
    post_id: postId,
    daily_budget: dailyBudget,
    days,
    country,
    status,
    targeting,
    source,
    name,
    caption,
  } = req.body || {};
  if (!postId || dailyBudget == null) {
    return res.status(400).json({ ok: false, message: 'post_id and daily_budget are required' });
  }
  try {
    const data = await MetaAdsService.boostPost(req.tenant.clientId, {
      postId,
      dailyBudget,
      days,
      country,
      status,
      source,
      name,
      caption,
      targeting: targeting && typeof targeting === 'object' ? targeting : {},
    });
    res.status(201).json({ ok: true, data });
  } catch (err) {
    const statusCode = Number(err?.status) >= 400 ? Number(err.status) : 400;
    return res.status(statusCode).json({
      ok: false,
      success: false,
      message: err.message || 'Boost failed',
    });
  }
}));

router.get('/meta/targeting/search', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const { q, type, limit, country_code: countryCode } = req.query || {};
  let locationTypes;
  if (req.query.location_types) {
    try {
      locationTypes = JSON.parse(String(req.query.location_types));
    } catch {
      locationTypes = String(req.query.location_types).split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  const data = await MetaAdsService.searchTargeting(req.tenant.clientId, {
    q,
    type,
    limit,
    locationTypes,
    countryCode,
  });
  res.json({ ok: true, data });
}));

router.get('/meta/custom-audiences', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await MetaAdsService.listCustomAudiences(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/meta/setup', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await MetaAdsAdvancedService.getSetupHub(req.tenant.clientId);
  res.json({ ok: true, data });
}));

/**
 * Create a Meta ad account under the client's Business Manager (ZAR / Africa/Johannesburg).
 * Ad spend stays on the client's Meta payment method — never Khana's.
 */
router.post('/meta/ad-accounts/create', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const data = await MetaAdsAdvancedService.createAdAccountForClient(req.tenant.clientId, {
      name: req.body?.name || '',
      currency: req.body?.currency || 'ZAR',
      timezoneId: req.body?.timezone_id || req.body?.timezoneId || 141,
    });
    res.status(201).json({ ok: true, data });
  } catch (err) {
    const status = err.status || 400;
    res.status(status).json({ ok: false, message: err.message || 'Could not create ad account' });
  }
}));

router.get('/meta/campaigns', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await MetaAdsAdvancedService.listLocalCampaigns(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.post('/meta/campaigns/:id/status', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { status } = req.body || {};
  if (!status) return res.status(400).json({ ok: false, message: 'status is required' });
  const data = await MetaAdsAdvancedService.updateCampaignStatus(req.tenant.clientId, {
    campaignId: req.params.id,
    status,
  });
  res.json({ ok: true, data });
}));

router.post('/meta/campaigns/:id/budget', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { daily_budget: dailyBudget } = req.body || {};
  if (dailyBudget == null) return res.status(400).json({ ok: false, message: 'daily_budget is required' });
  const data = await MetaAdsAdvancedService.updateCampaignBudget(req.tenant.clientId, {
    campaignId: req.params.id,
    dailyBudget,
  });
  res.json({ ok: true, data });
}));

router.get('/meta/audience-presets', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  res.json({ ok: true, data: { presets: MetaAdsAdvancedService.AUDIENCE_PRESETS } });
}));

router.get('/meta/custom-audiences/preview', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  const data = await MetaAdsAdvancedService.previewCustomAudienceFromCustomers(req.tenant.clientId, {
    preset: req.query.preset,
  });
  res.json({ ok: true, data });
}));

router.post('/meta/custom-audiences/from-customers', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { name, preset, description } = req.body || {};
  const data = await MetaAdsAdvancedService.createCustomAudienceFromCustomers(req.tenant.clientId, {
    name,
    preset,
    description,
  });
  res.status(201).json({ ok: true, data });
}));

router.get('/meta/insights/breakdowns', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  try {
    const data = await MetaAdsAdvancedService.getInsightBreakdowns(req.tenant.clientId, {
      days: req.query.days,
      month: req.query.month,
      preset: req.query.preset,
      breakdown: req.query.breakdown,
    });
    res.json({ ok: true, data });
  } catch (err) {
    const statusCode = Number(err?.status) >= 400 ? Number(err.status) : 400;
    res.status(statusCode).json({ ok: false, message: err.message || 'Insights breakdown failed' });
  }
}));

router.post(
  '/meta/creatives/image',
  requireRoles('owner', 'manager'),
  inboxUpload.single('image'),
  wrapRoute(async (req, res) => {
    if (!req.file?.buffer) {
      return res.status(400).json({ ok: false, message: 'image file is required' });
    }
    const data = await MetaAdsAdvancedService.uploadAdImage(req.tenant.clientId, {
      buffer: req.file.buffer,
      filename: req.file.originalname || 'creative.jpg',
    });
    res.status(201).json({ ok: true, data });
  })
);

router.post('/meta/campaigns/whatsapp', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const body = req.body || {};
  const data = await MetaAdsAdvancedService.createClickToWhatsAppCampaign(req.tenant.clientId, {
    name: body.name,
    dailyBudget: body.daily_budget,
    days: body.days,
    message: body.message,
    country: body.country,
    targeting: body.targeting,
    status: body.status,
    imageHash: body.image_hash,
    imageUrl: body.image_url,
    whatsappStatus: body.whatsapp_status === true || String(body.whatsapp_status) === 'true',
    userAgeUnknown: body.user_age_unknown,
    dryRun: body.dry_run === true || String(body.dry_run) === 'true',
  });
  res.status(data?.dryRun ? 200 : 201).json({ ok: true, data });
}));

/** Can this ad account run ads in WhatsApp Status yet? Read-only check, cached for 6 hours. */
router.get('/meta/whatsapp-status', requireRoles('owner', 'manager', 'operator', 'viewer'), wrapRoute(async (req, res) => {
  try {
    const data = await MetaAdsAdvancedService.getWhatsAppStatusAvailability(req.tenant.clientId);
    res.json({ ok: true, data });
  } catch (err) {
    const statusCode = Number(err?.status) >= 400 ? Number(err.status) : 400;
    res.status(statusCode).json({ ok: false, message: err.message || 'WhatsApp Status check failed' });
  }
}));

router.post('/meta/campaigns/lead', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const body = req.body || {};
  const data = await MetaAdsAdvancedService.createLeadAd(req.tenant.clientId, {
    name: body.name,
    dailyBudget: body.daily_budget,
    days: body.days,
    country: body.country,
    targeting: body.targeting,
    status: body.status,
    imageHash: body.image_hash,
    headline: body.headline,
    body: body.body,
    privacyPolicyUrl: body.privacy_policy_url,
    thankYouMessage: body.thank_you_message,
  });
  res.status(201).json({ ok: true, data });
}));

router.post('/meta/catalog/sync', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const data = await MetaAdsAdvancedService.syncProductCatalog(req.tenant.clientId, {
    limit: req.body?.limit,
  });
  res.json({ ok: true, data });
}));

router.post('/meta/campaigns/catalog', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const body = req.body || {};
  const data = await MetaAdsAdvancedService.createCatalogSalesCampaign(req.tenant.clientId, {
    name: body.name,
    dailyBudget: body.daily_budget,
    days: body.days,
    country: body.country,
    targeting: body.targeting,
    status: body.status,
  });
  res.status(201).json({ ok: true, data });
}));

router.post('/meta/refresh-token', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const data = await MetaAdsService.forceRefreshToken(req.tenant.clientId);
  res.json({ ok: true, data });
}));

router.get('/billing', requireRoles('owner', 'manager', 'billing_admin', 'viewer', 'operator'), wrapRoute(async (req, res) => {
  const clientId = req.tenant.clientId;
  await BillingService.ensureMonthlyIncludedCredits(clientId);
  const accountDoc = await BillingService.ensureAccount(clientId);
  const clientSnap = await Client.findOne({ clientID: clientId }).select('subscription').lean();
  const account = BillingService.serializeAccount(accountDoc, {
    plan: clientSnap?.subscription?.plan || 'starter',
  });
  const recent = await SaasTransaction.find({ client_id: clientId }).sort({ created_at: -1 }).limit(30);
  const whatsappDeductions = recent.filter(
    (t) => t.type === 'deduction' && (t.metadata?.service === 'whatsapp' || String(t.reference || '').startsWith('wamid.'))
  );
  const SaasUsageEvent = require('../models/SaasUsageEvent');
  const usageAgg = await SaasUsageEvent.aggregate([
    { $match: { client_id: clientId, service: 'whatsapp' } },
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
      },
    },
  ]);
  const whatsappUsage = { queued: 0, processed: 0, failed: 0 };
  for (const row of usageAgg) {
    if (row._id && whatsappUsage[row._id] !== undefined) whatsappUsage[row._id] = row.count;
  }
  const utilityRule = await SaasPricingRule.findOne({
    service: 'whatsapp',
    message_type: 'utility',
    active: true,
  })
    .sort({ updated_at: -1 })
    .lean();

  const volumeSchedule = PricingService.getWhatsAppVolumeSchedule();
  let utilityCreditsPerMessage = utilityRule
    ? Number(
        (
          Number(utilityRule.cost_per_unit || 0) *
          (1 + Number(utilityRule.markup_percentage || 0) / 100)
        ).toFixed(4)
      )
    : null;
  try {
    const priced = await PricingService.computeWhatsAppCredits(clientId, 'utility', 1, utilityRule);
    utilityCreditsPerMessage = priced.unitRate;
  } catch {
    /* keep list price */
  }

  res.json({
    ok: true,
    data: {
      account,
      recentTransactions: recent,
      whatsapp: {
        usage: whatsappUsage,
        recentDeductions: whatsappDeductions.slice(0, 10),
        utilityCreditsPerMessage,
        utilityVolumeTiers: volumeSchedule.utility,
        volumeSchedule: volumeSchedule.descriptions,
      },
      credits: BillingService.listCreditPacks(),
      ads: {
        boostCredits: 8,
        campaignCreateCredits: 15,
        note:
          'Meta media spend bills to your Meta card. Khana deducts service-fee credits when you create or boost ads — included monthly credits apply first, then prepaid packs.',
      },
    },
  });
}));

router.get('/billing/credit-packs', requireRoles('owner', 'manager', 'billing_admin', 'viewer', 'operator'), wrapRoute(async (_req, res) => {
  res.json({ ok: true, data: BillingService.listCreditPacks() });
}));

/** Client: create EFT top-up request (bank transfer — no gateway). Credits pending until admin confirms. */
router.post('/billing/eft/request', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const data = await BillingService.createEftTopupRequest(req.tenant.clientId, {
      packId: req.body?.pack_id || req.body?.packId || '',
      amountZar: req.body?.amount_zar ?? req.body?.amountZar ?? null,
      note: req.body?.note || '',
    });
    res.status(201).json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'EFT request failed' });
  }
}));

router.get('/billing/eft/requests', requireRoles('owner', 'manager', 'billing_admin', 'viewer'), wrapRoute(async (req, res) => {
  const rows = await BillingService.listClientEftTopups(req.tenant.clientId, {
    limit: Number(req.query.limit) || 20,
  });
  res.json({ ok: true, data: { requests: rows } });
}));

router.post('/billing/eft/mark-paid', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const data = await BillingService.markEftPaidByClient({
      reference: req.body?.reference || '',
      clientId: req.tenant.clientId,
      note: req.body?.note || '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'Could not mark paid' });
  }
}));

router.post('/billing/eft/cancel', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  try {
    const data = await BillingService.cancelEftTopup({
      reference: req.body?.reference || '',
      clientId: req.tenant.clientId,
      cancelledBy: req.tenant.userId || req.tenant.clientId,
    });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'Could not cancel' });
  }
}));

/** Admin: pending EFTs across clients */
router.get('/admin/billing/eft/pending', adminOnly, wrapRoute(async (req, res) => {
  const rows = await BillingService.listPendingEftTopups({
    clientId: req.query.client_id || req.query.clientId || '',
    limit: Number(req.query.limit) || 50,
  });
  res.json({ ok: true, data: { requests: rows } });
}));

router.post('/admin/billing/eft/confirm', adminOnly, wrapRoute(async (req, res) => {
  try {
    const data = await BillingService.confirmEftTopup({
      reference: req.body?.reference || '',
      confirmedBy: req.tenant.userId || req.tenant.clientId || 'admin',
      note: req.body?.note || '',
    });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, message: err.message || 'Confirm failed' });
  }
}));

router.get('/billing/invoices', requireRoles('owner', 'manager', 'billing_admin', 'viewer'), wrapRoute(async (req, res) => {
  const BillingDocumentsService = require('../helpers/BillingDocumentsService');
  const invoices = await BillingDocumentsService.listInvoices(req.tenant.clientId, {
    limit: Number(req.query.limit) || 50,
  });
  res.json({ ok: true, data: { invoices } });
}));

router.get('/billing/invoices/:reference', requireRoles('owner', 'manager', 'billing_admin', 'viewer'), wrapRoute(async (req, res) => {
  const BillingDocumentsService = require('../helpers/BillingDocumentsService');
  const print = String(req.query.print || '') === '1' || String(req.query.format || '') === 'html';
  const data = await BillingDocumentsService.getInvoice(req.tenant.clientId, req.params.reference, {
    asHtml: print,
  });
  if (print && data.html) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(data.html);
  }
  res.json({ ok: true, data });
}));

router.get('/billing/statement', requireRoles('owner', 'manager', 'billing_admin', 'viewer'), wrapRoute(async (req, res) => {
  const BillingDocumentsService = require('../helpers/BillingDocumentsService');
  const print = String(req.query.print || '') === '1' || String(req.query.format || '') === 'html';
  const data = await BillingDocumentsService.getStatement(
    req.tenant.clientId,
    { from: req.query.from || null, to: req.query.to || null },
    { asHtml: print }
  );
  if (print && data.html) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(data.html);
  }
  res.json({ ok: true, data });
}));

router.get('/admin/billing/invoices/:reference', adminOnly, wrapRoute(async (req, res) => {
  const BillingDocumentsService = require('../helpers/BillingDocumentsService');
  const print = String(req.query.print || '') === '1' || String(req.query.format || '') === 'html';
  const data = await BillingDocumentsService.getInvoice(null, req.params.reference, { asHtml: print });
  if (print && data.html) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(data.html);
  }
  res.json({ ok: true, data });
}));

router.get('/admin/billing/statement/:clientId', adminOnly, wrapRoute(async (req, res) => {
  const BillingDocumentsService = require('../helpers/BillingDocumentsService');
  const print = String(req.query.print || '') === '1' || String(req.query.format || '') === 'html';
  const data = await BillingDocumentsService.getStatement(
    req.params.clientId,
    { from: req.query.from || null, to: req.query.to || null },
    { asHtml: print }
  );
  if (print && data.html) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(data.html);
  }
  res.json({ ok: true, data });
}));

router.post('/billing/topup/manual', requireRoles('owner', 'manager'), wrapRoute(async (req, res) => {
  const { credits, amount, reference, client_id, pack_id: packId } = req.body;
  const requested = String(client_id || '').trim();
  if (requested && requested !== String(req.tenant.clientId)) {
    return res.status(403).json({ ok: false, message: 'Cannot credit another workspace' });
  }
  const targetClient = String(req.tenant.clientId);

  if (packId) {
    const result = await BillingService.topUpWithPack({
      clientId: targetClient,
      packId,
      amount: amount != null ? Number(amount) : undefined,
      reference: reference || undefined,
      method: 'manual',
      metadata: { adminBy: req.tenant.userId || 'admin' },
    });
    return res.json({ ok: true, data: result });
  }

  const result = await BillingService.topUpCredits({
    clientId: targetClient,
    credits: Number(credits || 0),
    amount: Number(amount || credits || 0),
    method: 'manual',
    reference: reference || `manual-${Date.now()}`,
    metadata: { adminBy: req.tenant.userId || 'admin', rateLabel: 'manual_list' },
  });
  res.json({ ok: true, data: result });
}));

/** Admin can credit any client (EFT confirmed offline or goodwill). */
router.post('/admin/billing/topup', adminOnly, wrapRoute(async (req, res) => {
  const clientId = String(req.body?.client_id || req.body?.clientId || '').trim();
  if (!clientId) return res.status(400).json({ ok: false, message: 'client_id is required' });
  const packId = String(req.body?.pack_id || req.body?.packId || '').trim();
  if (packId) {
    const result = await BillingService.topUpWithPack({
      clientId,
      packId,
      amount: req.body?.amount != null ? Number(req.body.amount) : undefined,
      reference: req.body?.reference || undefined,
      method: 'manual',
      metadata: { adminBy: req.tenant.userId || 'admin', channel: 'admin_topup' },
    });
    return res.json({ ok: true, data: result });
  }
  const result = await BillingService.topUpCredits({
    clientId,
    credits: Number(req.body?.credits || 0),
    amount: Number(req.body?.amount || req.body?.credits || 0),
    method: 'manual',
    reference: req.body?.reference || `admin-${Date.now()}`,
    metadata: { adminBy: req.tenant.userId || 'admin', channel: 'admin_topup' },
  });
  res.json({ ok: true, data: result });
}));

/**
 * Admin-only ad tips (Khana managed ad service). Reads the client's Meta numbers with ads_read and
 * turns them into rule-based suggestions (config/adTipsThresholds.js). Clients never see these.
 */
router.get('/admin/meta/ad-tips/clients', adminOnly, wrapRoute(async (_req, res) => {
  const MetaAdTipsService = require('../services/saas/MetaAdTipsService');
  const clients = await MetaAdTipsService.listClientsWithAds();
  res.json({ ok: true, data: { clients } });
}));

router.get('/admin/meta/ad-tips/:clientId', adminOnly, wrapRoute(async (req, res) => {
  const MetaAdTipsService = require('../services/saas/MetaAdTipsService');
  try {
    const data = await MetaAdTipsService.getAdTipsForClient(String(req.params.clientId || '').trim(), {
      days: req.query.days,
      month: req.query.month,
      preset: req.query.preset,
    });
    res.json({ ok: true, data });
  } catch (err) {
    const statusCode = Number(err?.status) >= 400 ? Number(err.status) : 400;
    res.status(statusCode).json({ ok: false, message: err.message || 'Ad tips failed' });
  }
}));

router.get('/admin/pricing', adminOnly, wrapRoute(async (_req, res) => {
  const rules = await SaasPricingRule.find({}).sort({ service: 1, message_type: 1, updated_at: -1 });
  res.json({ ok: true, data: rules });
}));

router.post('/admin/whatsapp/messages/sandbox-phones', adminOnly, wrapRoute(async (req, res) => {
  const body = req.body || {};
  const wabaId = String(body.waba_id || body.wabaId || '').trim();
  const accessToken = String(body.access_token || body.accessToken || '').trim();

  const data = await WhatsAppService.listSandboxPhoneNumbers({
    wabaId,
    accessToken,
  });

  res.json({ ok: true, data });
}));

router.post('/admin/whatsapp/messages/sandbox-validate', adminOnly, wrapRoute(async (req, res) => {
  const body = req.body || {};
  const phoneNumberId = String(body.phone_number_id || body.phoneNumberId || '').trim();
  const accessToken = String(body.access_token || body.accessToken || '').trim();

  const data = await WhatsAppService.validateSandboxCredentials({
    phoneNumberId,
    accessToken,
  });

  res.json({ ok: true, data });
}));

router.post('/admin/whatsapp/messages/sandbox-test', adminOnly, wrapRoute(async (req, res) => {
  const body = req.body || {};
  const to = String(body.to || body.phone || '').trim();
  const phoneNumberId = String(body.phone_number_id || body.phoneNumberId || '').trim();
  const accessToken = String(body.access_token || body.accessToken || '').trim();
  const templateName = String(body.templateName || body.template_name || 'hello_world').trim();
  const languageCode = String(body.languageCode || body.language_code || 'en_US').trim();

  if (!to) {
    return res.status(400).json({
      ok: false,
      message: 'to (recipient phone) is required',
      hint: 'Add your WhatsApp number under Meta → WhatsApp → API Setup → To (allowed list), then send hello_world.',
    });
  }

  console.log(
    `[whatsapp] admin sandbox test to=${to} template=${templateName} phone_number_id=${phoneNumberId || process.env.WHATSAPP_TEST_PHONE_NUMBER_ID || '(env/blank)'} by=${req.tenant.clientId}`
  );

  const data = await WhatsAppService.sendSandboxTemplateMessage({
    to,
    phoneNumberId,
    accessToken,
    templateName,
    languageCode,
  });

  res.status(202).json({ ok: true, data });
}));

router.post('/admin/whatsapp/messages/test', adminOnly, wrapRoute(async (req, res) => {
  const body = req.body || {};
  const to = String(body.to || body.phone || '').trim();
  const templateName = String(body.templateName || body.template_name || 'order_confirmation').trim();
  const bodyClientId = String(body.client_id || body.clientId || '').trim();

  if (!to) {
    return res.status(400).json({
      ok: false,
      message: 'to (phone number) is required',
      hint: 'Send JSON body: { "to": "0766356790", "client_id": "Khana", "templateName": "order_confirmation" }',
      receivedKeys: Object.keys(body),
    });
  }

  const clientId = bodyClientId || String(req.tenant.clientId || 'Khana').trim() || 'Khana';

  const client = await Client.findOne({ clientID: clientId }).select('companyName');
  const companyName = client?.companyName || clientId;

  console.log(
    `[whatsapp] admin test send client=${clientId} to=${to} template=${templateName} by=${req.tenant.clientId}`
  );

  const data = await sendWhatsAppTestTemplate({
    clientId,
    to,
    templateName,
    companyName,
  });

  res.status(202).json({
    ok: true,
    data: {
      clientId,
      templateName,
      to,
      meta: data,
    },
  });
}));

router.post('/admin/whatsapp/inbox/reprocess', adminOnly, wrapRoute(async (req, res) => {
  const limit = Number(req.body?.limit) || 50;
  const onlyUnprocessed = req.body?.onlyUnprocessed !== false;
  const data = await WhatsAppInboxService.reprocessArchivedWebhooks({ limit, onlyUnprocessed });
  res.json({ ok: true, data });
}));

router.post('/admin/whatsapp/inbox/window-alerts/run', adminOnly, wrapRoute(async (req, res) => {
  const { processAllWhatsAppWindowCloseAlerts } = require('../helpers/whatsappWindowCloseAlerts');
  const clientId = String(req.body?.clientId || req.body?.client_id || '').trim();
  const data = await processAllWhatsAppWindowCloseAlerts({ clientId });
  res.json({ ok: true, data });
}));

router.post('/admin/whatsapp/register', adminOnly, wrapRoute(async (req, res) => {
  const body = req.body || {};
  const clientId = String(body.client_id || body.clientId || 'Khana').trim() || 'Khana';
  const pin = String(body.pin || '').trim();

  const data = await WhatsAppService.registerPhoneNumber({ clientId, pin });
  console.log(`[whatsapp] registered phone_number_id=${data.phone_number_id} for ${clientId}`);
  res.json({ ok: true, data });
}));

router.post('/admin/pricing', adminOnly, wrapRoute(async (req, res) => {
  const { service, message_type, tier, cost_per_unit, markup_percentage, active = true, notes = '' } = req.body;
  if (!service) return res.status(400).json({ ok: false, message: 'service is required' });
  let tierVal = 'all';
  if (tier != null && String(tier).trim() !== '' && String(tier).trim().toLowerCase() !== 'all') {
    tierVal = parsePlanInput(tier);
    if (!tierVal) {
      return res.status(400).json({ ok: false, message: 'tier must be "all" or a plan: starter, launch, growth, scale, enterprise' });
    }
  }
  const rule = await SaasPricingRule.create({
    service,
    message_type: message_type || 'service',
    tier: tierVal,
    cost_per_unit: Number(cost_per_unit || 0),
    markup_percentage: Number(markup_percentage || 0),
    active: !!active,
    notes,
    updated_by: req.tenant.userId || req.tenant.clientId,
  });
  res.status(201).json({ ok: true, data: rule });
}));

router.get('/admin/whatsapp-usage', adminOnly, wrapRoute(async (req, res) => {
  const SaasUsageEvent = require('../models/SaasUsageEvent');
  const days = Math.min(Math.max(Number(req.query.days || 30), 1), 365);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const [statusAgg, typeAgg, clientAgg, recentFailures, recentEvents, accounts, billingAccounts, pricingRules] =
    await Promise.all([
      SaasUsageEvent.aggregate([
        { $match: { service: 'whatsapp', created_at: { $gte: since } } },
        { $group: { _id: '$status', count: { $sum: 1 }, units: { $sum: '$units' } } },
      ]),
      SaasUsageEvent.aggregate([
        { $match: { service: 'whatsapp', created_at: { $gte: since } } },
        { $group: { _id: '$message_type', count: { $sum: 1 } } },
      ]),
      SaasUsageEvent.aggregate([
        { $match: { service: 'whatsapp', created_at: { $gte: since } } },
        {
          $group: {
            _id: '$client_id',
            total: { $sum: 1 },
            processed: { $sum: { $cond: [{ $eq: ['$status', 'processed'] }, 1, 0] } },
            failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
            queued: { $sum: { $cond: [{ $eq: ['$status', 'queued'] }, 1, 0] } },
            billedCredits: {
              $sum: {
                $cond: [
                  { $eq: ['$status', 'processed'] },
                  { $ifNull: ['$metadata.billedCredits', 0] },
                  0,
                ],
              },
            },
            lastAt: { $max: '$created_at' },
          },
        },
        { $sort: { total: -1 } },
        { $limit: 100 },
      ]),
      SaasUsageEvent.find({ service: 'whatsapp', status: 'failed', created_at: { $gte: since } })
        .sort({ created_at: -1 })
        .limit(25)
        .lean(),
      SaasUsageEvent.find({ service: 'whatsapp', created_at: { $gte: since } })
        .sort({ created_at: -1 })
        .limit(40)
        .lean(),
      SaasWhatsAppAccount.find({ status: 'active' })
        .select('client_id phone_number_id waba_id updated_at mode')
        .lean(),
      SaasBillingAccount.find({}).lean(),
      SaasPricingRule.find({ service: 'whatsapp' }).sort({ message_type: 1, updated_at: -1 }).lean(),
    ]);

  const clientIds = [...new Set(clientAgg.map((r) => r._id).filter(Boolean))];
  const clients = await Client.find({ clientID: { $in: clientIds } })
    .select('clientID companyName whatsapp.notificationsEnabled subscription.plan')
    .lean();
  const clientMap = Object.fromEntries(clients.map((c) => [c.clientID, c]));
  const billingMap = Object.fromEntries(billingAccounts.map((b) => [b.client_id, b]));
  const accountClientIds = new Set(accounts.map((a) => a.client_id));

  const byStatus = { queued: 0, processed: 0, failed: 0 };
  let totalEvents = 0;
  for (const row of statusAgg) {
    const key = row._id;
    const count = row.count || 0;
    totalEvents += count;
    if (key && byStatus[key] !== undefined) byStatus[key] = count;
  }

  const byMessageType = {};
  for (const row of typeAgg) {
    if (row._id) byMessageType[row._id] = row.count || 0;
  }

  const byClient = clientAgg.map((row) => {
    const c = clientMap[row._id] || {};
    const bill = billingMap[row._id] || {};
    return {
      clientId: row._id,
      companyName: c.companyName || row._id,
      plan: planIdForClient(c),
      tier: planIdForClient(c),
      notificationsEnabled: c.whatsapp?.notificationsEnabled === true,
      hasCloudAccount: accountClientIds.has(row._id),
      total: row.total,
      processed: row.processed,
      failed: row.failed,
      queued: row.queued,
      billedCredits: Number(Number(row.billedCredits || 0).toFixed(4)),
      creditBalance: Number(bill.credit_balance || 0),
      includedCredits: Number(bill.included_credit_balance || 0),
      purchasedCredits: Number(bill.purchased_credit_balance || 0),
      includedPeriod: bill.included_period || '',
      totalSpent: Number(bill.total_spent || 0),
      lastAt: row.lastAt,
    };
  });

  const totalBilledCredits = byClient.reduce((sum, r) => sum + (r.billedCredits || 0), 0);

  res.json({
    ok: true,
    data: {
      days,
      since: since.toISOString(),
      summary: {
        totalEvents,
        byStatus,
        byMessageType,
        totalBilledCredits: Number(totalBilledCredits.toFixed(4)),
        activeCloudAccounts: accounts.length,
        clientsWithUsage: byClient.length,
      },
      byClient,
      cloudAccounts: accounts,
      recentFailures: recentFailures.map((e) => ({
        clientId: e.client_id,
        messageType: e.message_type,
        sourceRef: e.source_ref,
        error: e.metadata?.billingError || e.metadata?.error || null,
        templateName: e.metadata?.templateName || null,
        createdAt: e.created_at,
      })),
      recentEvents: recentEvents.map((e) => ({
        clientId: e.client_id,
        status: e.status,
        messageType: e.message_type,
        sourceRef: e.source_ref,
        templateName: e.metadata?.templateName || null,
        billedCredits: e.metadata?.billedCredits ?? null,
        createdAt: e.created_at,
      })),
      pricingRules,
      volumeSchedule: PricingService.getWhatsAppVolumeSchedule(),
    },
  });
}));

router.get('/overview', requireRoles('owner', 'manager', 'billing_admin', 'viewer', 'operator'), wrapRoute(async (req, res) => {
  const clientId = req.tenant.clientId;
  const [billing, waAccounts, clientSnap] = await Promise.all([
    SaasBillingAccount.findOne({ client_id: clientId }).lean(),
    SaasWhatsAppAccount.countDocuments({ client_id: clientId, status: 'active' }),
    Client.findOne({ clientID: clientId }).select('metaAds.adAccountId metaAds.campaigns subscription.plan').lean(),
  ]);
  const ad_accounts = clientSnap?.metaAds?.adAccountId ? 1 : 0;
  const campaigns = Array.isArray(clientSnap?.metaAds?.campaigns) ? clientSnap.metaAds.campaigns.length : 0;
  res.json({
    ok: true,
    data: {
      client_id: clientId,
      billing: billing || { credit_balance: 0, total_spent: 0 },
      whatsapp_accounts: waAccounts,
      ad_accounts,
      campaigns,
      ...planSummary(clientSnap),
      tier: planIdForClient(clientSnap),
      model_defaults: {
        ad_ownership: process.env.DEFAULT_AD_OWNERSHIP_TYPE === 'client' ? 'client' : 'agency',
      },
    },
  });
}));

router.get('/admin/api-monitor/summary', adminOnly, wrapRoute(async (req, res) => {
  const ApiMonitorService = require('../services/saas/ApiMonitorService');
  const data = await ApiMonitorService.getSummary({
    clientId: req.query.client_id || req.query.clientId || '',
    days: req.query.days,
  });
  res.json({ ok: true, data });
}));

router.get('/admin/api-monitor/events', adminOnly, wrapRoute(async (req, res) => {
  const ApiMonitorService = require('../services/saas/ApiMonitorService');
  const days = Math.min(Math.max(Number(req.query.days || 7), 1), 90);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const data = await ApiMonitorService.listEvents({
    clientId: req.query.client_id || req.query.clientId || '',
    integration: req.query.integration,
    outcome: req.query.outcome,
    cause: req.query.cause,
    limit: req.query.limit,
    since,
  });
  res.json({ ok: true, data });
}));

module.exports = router;
