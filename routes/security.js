/**
 * /api/v1/security
 *
 * Read-only feed (for Deskmate), authenticated by X-Security-Feed-Key (not a JWT):
 *   GET /health, GET /events, GET /summary
 *   The same reads also work for a platform-admin dashboard session.
 *
 * Platform admin only (requireAdmin), every use recorded as a control.* event:
 *   GET    /controls                          current revocation state
 *   POST   /controls/sign-out                 { client_id?, confirm: "SIGN OUT" }  all dashboard sessions, or one client's
 *   POST   /controls/members/:id/disable      { confirm: "DISABLE" }              stops a team member at once
 *   POST   /controls/storefront/:clientId/revoke { confirm: "REVOKE" }            refuses that client's storefront tokens
 *   GET    /feed-keys, POST /feed-keys { name }, DELETE /feed-keys/:id
 *
 * The feed holds no customer data (see helpers/securityEvents.js) and changes nothing.
 */
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const { wrapRoute } = require('../helpers/failureEmail');
const { verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const { requireAdmin, resolvePlatformAdmin } = require('../middleware/requireAdmin');
const securityEvents = require('../helpers/securityEvents');
const securityControls = require('../helpers/securityControls');

const FEED_VERSION = 'v1';
const HOLD_BACK_MS = 10 * 1000;

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function newFeedKey() {
  return `ksf_${crypto.randomBytes(32).toString('base64url')}`;
}

function createSecurityRouter(deps = {}) {
  const SecurityEvent = deps.SecurityEvent || require('../models/SecurityEvent');
  const SecurityFeedKey = deps.SecurityFeedKey || require('../models/SecurityFeedKey');
  const TeamMember = deps.TeamMember || require('../models/teamMember');
  const Client = deps.Client || require('../models/client');
  const adminGate = deps.requireAdmin || requireAdmin;
  const resolveAdmin = deps.resolvePlatformAdmin || resolvePlatformAdmin;
  const controls = deps.securityControls || securityControls;
  const record = deps.recordSecurityEvent || securityEvents.recordSecurityEvent;

  const router = express.Router();

  const feedLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.SECURITY_FEED_LIMIT_PER_15MIN) || 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const k = String(req.headers['x-security-feed-key'] || '');
      return k ? `feed:${sha256(k).slice(0, 16)}` : `ip:${req.ip}`;
    },
    message: { ok: false, error: 'Too many requests' },
  });

  const controlLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Too many requests' },
  });

  /** Feed key, or a platform-admin dashboard session. */
  async function feedAuth(req, res, next) {
    try {
      const key = String(req.headers['x-security-feed-key'] || '').trim();
      if (key) {
        if (key.length > 200) return res.status(401).json({ ok: false, error: 'Invalid feed key' });
        const row = await SecurityFeedKey.findOne({ keyHash: sha256(key), revokedAt: null });
        if (!row) return res.status(401).json({ ok: false, error: 'Invalid feed key' });
        // lastUsedAt at most once a minute
        if (!row.lastUsedAt || Date.now() - new Date(row.lastUsedAt).getTime() > 60 * 1000) {
          SecurityFeedKey.updateOne({ _id: row._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
        }
        req.feedReader = { kind: 'key', id: String(row._id) };
        return next();
      }
      const auth = String(req.headers.authorization || '');
      if (auth.startsWith('Bearer ')) {
        const { decoded } = verifyJwtWithAnySecret(jwt, auth.slice(7).trim());
        if (await resolveAdmin(decoded)) {
          req.user = decoded;
          req.feedReader = { kind: 'admin' };
          return next();
        }
        return res.status(403).json({ ok: false, error: 'Admin access required' });
      }
      return res.status(401).json({ ok: false, error: 'Feed key required' });
    } catch {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
  }

  function serialize(e) {
    return {
      id: String(e._id),
      at: new Date(e.at).toISOString(),
      type: e.type,
      severity: e.severity,
      client_id: e.clientID || null,
      actor: e.actor || 'anonymous',
      ip_prefix: e.ipPrefix || '',
      ip_hash: e.ipHash || '',
      route: e.route || '',
      status: e.status ?? null,
      detail: e.detail || {},
    };
  }

  // Three different answers: no response = API down; 401 = key missing or revoked;
  // 200 with recorder.recording false (or a stale last_saved_at) = API up but not recording.
  router.get('/health', feedLimiter, feedAuth, wrapRoute(async (req, res) => {
    let newest = null;
    try {
      newest = await SecurityEvent.findOne({}).sort({ _id: -1 }).select('_id at').lean();
    } catch {
      newest = null;
    }
    res.json({
      ok: true,
      feed: FEED_VERSION,
      server_time: new Date().toISOString(),
      commit: String(process.env.RENDER_GIT_COMMIT || '').slice(0, 40) || null,
      last_event_id: newest ? String(newest._id) : null,
      last_event_at: newest?.at ? new Date(newest.at).toISOString() : null,
      recorder: (deps.recorderStatus || securityEvents.recorderStatus)(),
    });
  }));

  router.get('/events', feedLimiter, feedAuth, wrapRoute(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    // Hold back the newest 10 seconds so an event written a moment late by another process
    // doesn't land behind the reader's cursor.
    const query = { at: { $lte: new Date(Date.now() - HOLD_BACK_MS) } };
    const after = String(req.query.after || '').trim();
    if (after) {
      if (!mongoose.Types.ObjectId.isValid(after)) return res.status(400).json({ ok: false, error: 'Bad cursor' });
      query._id = { $gt: new mongoose.Types.ObjectId(after) };
    } else if (req.query.since) {
      const since = new Date(String(req.query.since));
      if (Number.isNaN(since.getTime())) return res.status(400).json({ ok: false, error: 'Bad since' });
      query.at.$gte = since;
    }
    if (req.query.type) query.type = String(req.query.type).slice(0, 64);
    if (req.query.severity && ['info', 'warn', 'high'].includes(String(req.query.severity))) {
      query.severity = String(req.query.severity);
    }
    const rows = await SecurityEvent.find(query).sort({ _id: 1 }).limit(limit + 1).lean();
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    res.json({
      ok: true,
      events: page.map(serialize),
      next: page.length ? String(page[page.length - 1]._id) : after || null,
      more,
    });
  }));

  router.get('/summary', feedLimiter, feedAuth, wrapRoute(async (req, res) => {
    const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 168);
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    const [byType, bySeverity, topSources] = await Promise.all([
      SecurityEvent.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: '$type', n: { $sum: 1 } } }]),
      SecurityEvent.aggregate([{ $match: { at: { $gte: since } } }, { $group: { _id: '$severity', n: { $sum: 1 } } }]),
      SecurityEvent.aggregate([
        { $match: { at: { $gte: since }, severity: { $in: ['warn', 'high'] }, ipHash: { $ne: '' } } },
        { $group: { _id: '$ipHash', ip_prefix: { $first: '$ipPrefix' }, n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 10 },
      ]),
    ]);
    const counts = {};
    for (const r of byType) counts[r._id] = r.n;
    const sev = { info: 0, warn: 0, high: 0 };
    for (const r of bySeverity) if (r._id in sev) sev[r._id] = r.n;
    res.json({
      ok: true,
      window_hours: hours,
      counts,
      by_severity: sev,
      top_sources: topSources.map((r) => ({ ip_hash: r._id, ip_prefix: r.ip_prefix || '', n: r.n })),
      open_controls: controls.snapshot(),
    });
  }));

  // ---- Platform admin only below ----
  router.use(adminGate);
  router.use(controlLimiter);

  function by(req) {
    return securityEvents.actorFromDecoded(req.user);
  }

  router.get('/controls', (req, res) => {
    res.json({ ok: true, data: controls.snapshot() });
  });

  router.post('/controls/sign-out', wrapRoute(async (req, res) => {
    const body = req.body || {};
    if (body.confirm !== 'SIGN OUT') {
      return res.status(400).json({ ok: false, error: 'Send confirm: "SIGN OUT"' });
    }
    const clientID = body.client_id ? String(body.client_id).trim().slice(0, 80) : null;
    if (clientID && !(await Client.exists({ clientID }))) {
      return res.status(404).json({ ok: false, error: 'Client not found' });
    }
    const at = await controls.revokeSessions({ clientID, by: by(req) });
    await record('control.sessions_revoked', {
      req,
      detail: { scope: clientID ? 'client' : 'all', target_client_id: clientID || undefined },
    });
    res.json({
      ok: true,
      revoked_before: at.toISOString(),
      scope: clientID ? 'client' : 'all',
      note: 'Every dashboard login issued before this time is refused, including yours. Sign in again.',
    });
  }));

  router.post('/controls/members/:id/disable', wrapRoute(async (req, res) => {
    if ((req.body || {}).confirm !== 'DISABLE') {
      return res.status(400).json({ ok: false, error: 'Send confirm: "DISABLE"' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ ok: false, error: 'Bad id' });
    const member = await TeamMember.findById(req.params.id);
    if (!member) return res.status(404).json({ ok: false, error: 'Member not found' });
    if (req.user?.memberId && String(req.user.memberId) === String(member._id)) {
      return res.status(400).json({ ok: false, error: 'You cannot disable your own login here' });
    }
    member.status = 'disabled';
    await member.save();
    await record('control.member_disabled', {
      req,
      detail: { member_id: String(member._id), target_client_id: member.clientID, org_role: member.orgRole },
    });
    res.json({ ok: true, member_id: String(member._id), status: 'disabled' });
  }));

  router.post('/controls/storefront/:clientId/revoke', wrapRoute(async (req, res) => {
    if ((req.body || {}).confirm !== 'REVOKE') {
      return res.status(400).json({ ok: false, error: 'Send confirm: "REVOKE"' });
    }
    const clientID = String(req.params.clientId || '').trim().slice(0, 80);
    if (!(await Client.exists({ clientID }))) return res.status(404).json({ ok: false, error: 'Client not found' });
    const at = await controls.revokeStorefront({ clientID, by: by(req) });
    await record('control.storefront_revoked', { req, detail: { target_client_id: clientID } });
    res.json({
      ok: true,
      client_id: clientID,
      revoked_before: at.toISOString(),
      note: 'Their website stops working until it gets a new token (Admin > Clients > Generate client token).',
    });
  }));

  router.get('/feed-keys', wrapRoute(async (req, res) => {
    const rows = await SecurityFeedKey.find({}).sort({ createdAt: -1 }).lean();
    res.json({
      ok: true,
      data: rows.map((r) => ({
        id: String(r._id),
        name: r.name,
        key_hint: r.keyHint,
        created_at: r.createdAt,
        last_used_at: r.lastUsedAt,
        revoked_at: r.revokedAt,
      })),
    });
  }));

  router.post('/feed-keys', wrapRoute(async (req, res) => {
    const name = String((req.body || {}).name || '').trim().slice(0, 60);
    if (!name) return res.status(400).json({ ok: false, error: 'name is required' });
    const active = await SecurityFeedKey.countDocuments({ revokedAt: null });
    if (active >= 5) return res.status(400).json({ ok: false, error: 'Revoke an old key first (5 active at most)' });
    const raw = newFeedKey();
    const row = await SecurityFeedKey.create({
      name,
      keyHash: sha256(raw),
      keyHint: raw.slice(-4),
      createdBy: by(req),
    });
    await record('control.feed_key_created', { req, detail: { key_id: String(row._id), key_hint: row.keyHint } });
    res.status(201).json({
      ok: true,
      id: String(row._id),
      name,
      key: raw,
      note: 'Shown once. It can only read the security feed. Revoke it here if it leaks.',
    });
  }));

  router.delete('/feed-keys/:id', wrapRoute(async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ ok: false, error: 'Bad id' });
    const row = await SecurityFeedKey.findOneAndUpdate(
      { _id: req.params.id, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedBy: by(req) } },
      { new: true }
    );
    if (!row) return res.status(404).json({ ok: false, error: 'Key not found or already revoked' });
    await record('control.feed_key_revoked', { req, detail: { key_id: String(row._id), key_hint: row.keyHint } });
    res.json({ ok: true, id: String(row._id), revoked_at: row.revokedAt });
  }));

  return router;
}

module.exports = createSecurityRouter;
module.exports.createSecurityRouter = createSecurityRouter;
module.exports.sha256 = sha256;
