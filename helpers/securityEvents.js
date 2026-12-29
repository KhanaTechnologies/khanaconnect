const crypto = require('crypto');

/**
 * Structured security events (helpers for routes; read by GET /api/v1/security/events).
 *
 * Rules:
 *  - Never store passwords, tokens, emails, phone numbers, names or free text. `detail` keeps only
 *    short primitive values under allowed key names; anything that looks like a secret or contact
 *    detail is dropped. Emails can be passed as `email` and are stored only as `email_hash`.
 *  - IPs are kept as a coarse prefix (a.b.c.x) plus a short keyed hash for grouping.
 *  - Recording never throws and never blocks the request.
 */

const SEVERITIES = new Set(['info', 'warn', 'high']);

// Types and their default severity. Unknown types are refused (keeps the feed's vocabulary stable).
const EVENT_TYPES = {
  'auth.login_failed': 'warn',
  'auth.login_ok': 'info',
  'auth.login_new_network': 'warn',
  'auth.login_rate_limited': 'warn',
  'auth.platform_admin_login': 'high',
  'auth.customer_login_rate_limited': 'warn',
  'team.member_invited': 'warn',
  'team.member_added': 'warn',
  'team.member_role_changed': 'warn',
  'team.member_permissions_changed': 'info',
  'team.member_removed': 'warn',
  'team.member_password_set': 'warn',
  'team.member_disabled': 'warn',
  'admin.action': 'info',
  'system.started': 'info',
  'tenant.cross_access_denied': 'high',
  'http.denied_burst': 'warn',
  'webhook.signature_failed': 'warn',
  'control.sessions_revoked': 'high',
  'control.member_disabled': 'high',
  'control.storefront_revoked': 'high',
  'control.feed_key_created': 'high',
  'control.feed_key_revoked': 'high',
};

const BLOCKED_DETAIL_KEY = /(pass|secret|token|cookie|auth|otp|code|email|phone|mobile|name|message|text|body|address|card|account|iban|note)/i;
const ALLOWED_DETAIL_KEYS = new Set([
  'email_hash',
  'reason',
  'method',
  'path',
  'path_template',
  'source',
  'login_type',
  'org_role',
  'from_role',
  'to_role',
  'member_id',
  'target_client_id',
  'scope',
  'counts',
  'window_minutes',
  'key_id',
  'key_hint',
  'limit',
  'count',
  'status',
  'read_only',
  'new_network',
  'commit',
]);

function hashSalt() {
  const s = process.env.SECURITY_EVENT_SALT || process.env.JWT_SECRET || process.env.ENCRYPTION_KEY || '';
  return s || 'khana-security-events';
}

function ipHash(ip) {
  if (!ip) return '';
  return crypto.createHmac('sha256', hashSalt()).update(String(ip)).digest('hex').slice(0, 12);
}

function emailHash(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return '';
  return crypto.createHmac('sha256', hashSalt()).update(`email:${e}`).digest('hex').slice(0, 12);
}

/** 41.13.22.7 -> 41.13.22.x ; 2c0f:f4c0:1:2::5 -> 2c0f:f4c0:1:x */
function ipPrefix(ip) {
  let s = String(ip || '').trim();
  if (!s) return '';
  if (s.startsWith('::ffff:')) s = s.slice(7);
  const v4 = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.x`;
  if (s.includes(':')) {
    const parts = s.split(':').filter(Boolean).slice(0, 3);
    return parts.length ? `${parts.join(':')}:x` : '';
  }
  return '';
}

function clientIp(req) {
  return (req && (req.ip || req.socket?.remoteAddress)) || '';
}

function cleanString(v, max = 80) {
  return String(v)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[jwt]')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .slice(0, max);
}

function cleanValue(v, depth = 0) {
  if (v == null) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return cleanString(v);
  if (depth === 0 && typeof v === 'object' && !Array.isArray(v)) {
    // one level of numbers only (e.g. counts: { '401': 12, '403': 9 })
    const out = {};
    for (const [k, n] of Object.entries(v).slice(0, 10)) {
      if (typeof n === 'number' && Number.isFinite(n)) out[cleanString(k, 24)] = n;
    }
    return out;
  }
  return null;
}

/** Keep only allowed, short, primitive fields. */
function sanitizeDetail(detail = {}) {
  const out = {};
  if (!detail || typeof detail !== 'object') return out;
  if (detail.email) out.email_hash = emailHash(detail.email);
  for (const [k, v] of Object.entries(detail)) {
    if (k === 'email') continue;
    if (!ALLOWED_DETAIL_KEYS.has(k)) continue;
    if (BLOCKED_DETAIL_KEY.test(k) && k !== 'email_hash') continue;
    const cv = cleanValue(v);
    if (cv !== null && cv !== undefined) out[k] = cv;
  }
  return out;
}

/** Route as a template-ish string without ids or query: POST /api/v1/team/members/:id */
/**
 * The matched route template, never the raw URL (a URL is text an attacker can write):
 *   inside a route:            "PUT /api/v1/team/members/:id"
 *   in mounted middleware:     "GET /api/v1/client/*"  (the mount path, which is ours)
 *   nothing matched (404 etc): "GET unmatched"
 */
function routeLabel(req) {
  if (!req) return '';
  const method = /^[A-Z]{3,7}$/.test(String(req.method || '')) ? req.method : 'OTHER';
  const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
  let templ = 'unmatched';
  if (req.route && req.route.path != null) {
    const rp = req.route.path;
    templ = `${base}${typeof rp === 'string' ? rp : '(pattern)'}`;
  } else if (base) {
    templ = `${base}/*`;
  }
  return cleanString(`${method} ${templ}`, 160);
}

/** member:<id> | platform_admin | storefront | customer | anonymous */
function actorFromDecoded(decoded) {
  if (!decoded || typeof decoded !== 'object') return 'anonymous';
  if (decoded.memberId) return `member:${cleanString(decoded.memberId, 40)}`;
  if (decoded.loginType === 'platform_admin') return 'platform_admin';
  if (decoded.customerID || decoded.loginType === 'customer') return 'customer';
  if (decoded.buyerId || decoded.loginType === 'b2b') return 'b2b_buyer';
  if (decoded.purpose) return 'purpose_token';
  return 'storefront';
}

let store = null; // injectable for tests: { create(doc), countRecent(query) }

function defaultStore() {
  // Lazy so unit tests and scripts do not need a database connection.
  const SecurityEvent = require('../models/SecurityEvent');
  return {
    create: (doc) => SecurityEvent.create(doc),
    countRecent: (query) => SecurityEvent.countDocuments(query),
  };
}

function setStore(s) {
  store = s;
}

function getStore() {
  if (!store) store = defaultStore();
  return store;
}

/**
 * Build the stored document (exported for tests). Returns null for unknown types.
 */
function buildEvent(type, { req, severity, clientID, actor, status, detail, decoded } = {}) {
  if (!Object.prototype.hasOwnProperty.call(EVENT_TYPES, type)) return null;
  const sev = SEVERITIES.has(severity) ? severity : EVENT_TYPES[type];
  const ip = clientIp(req);
  const dec = decoded || req?.user || req?.auth || null;
  return {
    at: new Date(),
    type,
    severity: sev,
    clientID: clientID != null ? cleanString(clientID, 80) : dec?.clientID ? cleanString(dec.clientID, 80) : null,
    actor: actor ? cleanString(actor, 80) : actorFromDecoded(dec),
    ipPrefix: ipPrefix(ip),
    ipHash: ipHash(ip),
    route: routeLabel(req),
    status: Number.isFinite(Number(status)) ? Number(status) : null,
    detail: sanitizeDetail(detail),
  };
}

/**
 * Flood guard: an attack must not turn into a database write per request. Per minute: at most
 * PER_SOURCE events of one type from one source (ip + tenant), and GLOBAL events in all.
 * control.* events (a person pressing an emergency control) are always kept.
 */
const THROTTLE = { windowMs: 60 * 1000, perSource: 10, global: 1000, maxKeys: 20000 };
let throttleWindow = { start: 0, total: 0, keys: new Map(), suppressed: 0 };

/**
 * Server-side alarm (works when Jason's PC and Deskmate are off): one email to the error inbox per
 * event type per 15 minutes for high-severity events. Only the type, time, tenant and route template;
 * nothing an attacker typed. SECURITY_ALERT_EMAIL=off turns it off.
 */
const ALERT_WINDOW_MS = 15 * 60 * 1000;
const lastAlertAt = new Map();
let alertSender = null; // injectable for tests

function setAlertSender(fn) {
  alertSender = fn;
}

function alertByEmail(doc, now = Date.now()) {
  try {
    if (String(process.env.SECURITY_ALERT_EMAIL || '').toLowerCase() === 'off') return false;
    if (now - (lastAlertAt.get(doc.type) || 0) < ALERT_WINDOW_MS) return false;
    lastAlertAt.set(doc.type, now);
    const send = alertSender || ((m) => require('./failureEmail').sendErrorEmail(m));
    const text = [
      `Security event: ${doc.type} (${doc.severity})`,
      `Time: ${new Date(doc.at).toISOString()}`,
      `Client: ${doc.clientID || '-'}`,
      `Actor: ${doc.actor}`,
      `From: ${doc.ipPrefix || '-'}`,
      `Route: ${doc.route || '-'}`,
      '',
      'If this was not you: open Admin > Security in the dashboard and follow SECURITY-RUNBOOK.md.',
      'Further events of this type in the next 15 minutes are recorded but not emailed.',
    ].join('\n');
    Promise.resolve(send({ subject: `[Khana security] ${doc.type}`, text, dedupe: false })).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

// Per process (a restart clears it): exposed on GET /security/health.
const recorderHealth = { lastSavedAt: null, lastSaveErrorAt: null, suppressedTotal: 0, startedAt: new Date() };

function throttleAllows(doc, now = Date.now()) {
  const ok = throttleDecide(doc, now);
  if (!ok) recorderHealth.suppressedTotal++;
  return ok;
}

function recorderStatus() {
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    per_process: true,
    process_started_at: iso(recorderHealth.startedAt),
    last_saved_at: iso(recorderHealth.lastSavedAt),
    last_save_error_at: iso(recorderHealth.lastSaveErrorAt),
    recording: !recorderHealth.lastSaveErrorAt || (!!recorderHealth.lastSavedAt && recorderHealth.lastSavedAt >= recorderHealth.lastSaveErrorAt),
    suppressed_this_window: throttleWindow.suppressed,
    window_started_at: throttleWindow.start ? iso(throttleWindow.start) : null,
    suppressed_since_start: recorderHealth.suppressedTotal,
  };
}

function throttleDecide(doc, now = Date.now()) {
  if (doc.type.startsWith('control.')) return true;
  if (now - throttleWindow.start > THROTTLE.windowMs) {
    if (throttleWindow.suppressed > 0) {
      console.warn(`[security-event] ${throttleWindow.suppressed} events dropped by the flood guard in the last minute`);
    }
    throttleWindow = { start: now, total: 0, keys: new Map(), suppressed: 0 };
  }
  if (throttleWindow.total >= THROTTLE.global) {
    throttleWindow.suppressed++;
    return false;
  }
  const key = `${doc.type}|${doc.ipHash}|${doc.clientID || ''}`;
  const n = throttleWindow.keys.get(key) || 0;
  if (n >= THROTTLE.perSource || (!n && throttleWindow.keys.size >= THROTTLE.maxKeys)) {
    throttleWindow.suppressed++;
    return false;
  }
  throttleWindow.keys.set(key, n + 1);
  throttleWindow.total++;
  return true;
}

function resetThrottle() {
  throttleWindow = { start: 0, total: 0, keys: new Map(), suppressed: 0 };
}

/** Fire-and-forget. Returns a promise that always resolves (true when saved). */
function recordSecurityEvent(type, opts = {}) {
  try {
    const doc = buildEvent(type, opts);
    if (!doc) {
      console.warn('[security-event] unknown type refused:', type);
      return Promise.resolve(false);
    }
    if (!throttleAllows(doc)) return Promise.resolve(false);
    return Promise.resolve(getStore().create(doc))
      .then(() => {
        recorderHealth.lastSavedAt = new Date();
        if (doc.severity === 'high') alertByEmail(doc);
        return true;
      })
      .catch((err) => {
        recorderHealth.lastSaveErrorAt = new Date();
        console.warn('[security-event] not saved:', err?.message || err);
        return false;
      });
  } catch (err) {
    console.warn('[security-event] build failed:', err?.message || err);
    return Promise.resolve(false);
  }
}

/**
 * After a good login: also flags a login from a network (ip prefix) this actor has not used in
 * 30 days. Platform-admin logins are always recorded as high.
 */
async function recordLoginSuccess(req, { clientID, actor, loginType, orgRole }) {
  // New network = no good login by this actor from this ip prefix in 30 days (unknown counts as new).
  let newNetwork = true;
  try {
    const prefix = ipPrefix(clientIp(req));
    if (prefix) {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const seen = await getStore().countRecent({
        actor,
        clientID,
        ipPrefix: prefix,
        type: { $in: ['auth.login_ok', 'auth.platform_admin_login'] },
        at: { $gte: since },
      });
      newNetwork = !(seen > 0);
    }
  } catch (err) {
    console.warn('[security-event] new-network check failed:', err?.message || err);
  }
  const base = { req, clientID, actor, status: 200, detail: { login_type: loginType, org_role: orgRole, new_network: newNetwork } };
  if (loginType === 'platform_admin') {
    // High only from a new network, so Jason's own daily logins don't train him to ignore alerts.
    await recordSecurityEvent('auth.platform_admin_login', { ...base, severity: newNetwork ? 'high' : 'info' });
  } else {
    await recordSecurityEvent('auth.login_ok', base);
  }
  if (newNetwork) await recordSecurityEvent('auth.login_new_network', base);
}

/**
 * Counts 401/403/429 answers per source and records one http.denied_burst when a source passes
 * the threshold inside the window. In memory, bounded; good enough to spot scripted probing.
 */
function createDeniedBurstTracker({ threshold = 20, windowMs = 5 * 60 * 1000, maxSources = 5000, now = Date.now, onBurst } = {}) {
  const buckets = new Map(); // ipHash -> { start, counts, fired }

  function note(req, status) {
    if (status !== 401 && status !== 403 && status !== 429) return false;
    const key = ipHash(clientIp(req)) || 'unknown';
    const t = now();
    let b = buckets.get(key);
    if (!b || t - b.start > windowMs) {
      if (!b && buckets.size >= maxSources) {
        // drop the oldest entry
        const first = buckets.keys().next().value;
        buckets.delete(first);
      }
      b = { start: t, counts: {}, total: 0, fired: false };
      buckets.set(key, b);
    }
    b.counts[status] = (b.counts[status] || 0) + 1;
    b.total += 1;
    if (!b.fired && b.total >= threshold) {
      b.fired = true;
      const fire = onBurst || ((r, detail) => recordSecurityEvent('http.denied_burst', { req: r, status, detail }));
      fire(req, { counts: { ...b.counts }, window_minutes: Math.round(windowMs / 60000) });
      return true;
    }
    return false;
  }

  function middleware(req, res, next) {
    res.on('finish', () => {
      try {
        note(req, res.statusCode);
      } catch {
        /* never break a response */
      }
    });
    next();
  }

  return { note, middleware, _buckets: buckets };
}

module.exports = {
  EVENT_TYPES,
  recordSecurityEvent,
  recordLoginSuccess,
  createDeniedBurstTracker,
  buildEvent,
  sanitizeDetail,
  ipPrefix,
  ipHash,
  emailHash,
  routeLabel,
  actorFromDecoded,
  setStore,
  throttleAllows,
  recorderStatus,
  alertByEmail,
  setAlertSender,
  resetThrottle,
};
