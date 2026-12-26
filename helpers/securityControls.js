/**
 * Emergency revocation (sign everyone out, revoke a client's storefront token).
 *
 * The state is tiny (one row per affected client plus a global row), so it is kept in memory and
 * refreshed from the database every 30 seconds; this process updates its copy at once when a
 * control is used. Checked synchronously in verifyJwtWithAnySecret, so every route that accepts a
 * JWT honours it.
 *
 * What is revoked:
 *  - "session" tokens: dashboard logins (team members and the platform-admin login).
 *  - "storefront" tokens: the long-lived client tokens in websites and integrations.
 * Shopper / B2B buyer sessions and one-purpose tokens (OAuth state, links) are not touched.
 */

const REFRESH_MS = 30 * 1000;

let state = { global: { sessionsNotBefore: 0, storefrontNotBefore: 0 }, clients: new Map(), loadedAt: 0 };
let timer = null;
let model = null; // injectable for tests

function getModel() {
  if (!model) model = require('../models/SecurityControl');
  return model;
}

function setModel(m) {
  model = m;
}

function ms(d) {
  if (!d) return 0;
  const t = new Date(d).getTime();
  return Number.isFinite(t) ? t : 0;
}

function applyRows(rows) {
  const next = { global: { sessionsNotBefore: 0, storefrontNotBefore: 0 }, clients: new Map(), loadedAt: Date.now() };
  for (const row of rows || []) {
    const entry = { sessionsNotBefore: ms(row.sessionsNotBefore), storefrontNotBefore: ms(row.storefrontNotBefore) };
    if (row.key === 'global') next.global = entry;
    else if (String(row.key || '').startsWith('client:')) next.clients.set(String(row.key).slice(7), entry);
  }
  state = next;
}

async function refresh() {
  try {
    const rows = await getModel().find({}).lean();
    applyRows(rows);
    return true;
  } catch (err) {
    // Keep the last known state; never lock everyone out because the read failed.
    console.warn('[security-controls] refresh failed:', err?.message || err);
    return false;
  }
}

function start() {
  if (timer) return;
  refresh();
  timer = setInterval(refresh, REFRESH_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

/** 'session' | 'storefront' | null (not revocable here) */
function tokenKind(decoded) {
  if (!decoded || typeof decoded !== 'object' || !decoded.clientID) return null;
  if (decoded.customerID || decoded.loginType === 'customer') return null;
  if (decoded.buyerId || decoded.role === 'b2b' || decoded.loginType === 'b2b') return null;
  if (decoded.purpose) return null;
  if (decoded.memberId || decoded.loginType === 'team' || decoded.loginType === 'platform_admin') return 'session';
  return 'storefront';
}

/** Reason string when the token is revoked, else null. */
function revokedReason(decoded) {
  const kind = tokenKind(decoded);
  if (!kind) return null;
  const issuedMs = Number.isFinite(Number(decoded.iat)) ? Number(decoded.iat) * 1000 : 0;
  const field = kind === 'session' ? 'sessionsNotBefore' : 'storefrontNotBefore';
  const client = state.clients.get(String(decoded.clientID));
  const cutoff = Math.max(state.global[field] || 0, client?.[field] || 0);
  if (!cutoff) return null;
  // iat has 1-second resolution: a token signed in the same second as the cutoff stays valid.
  if (issuedMs + 999 < cutoff) return kind === 'session' ? 'session_revoked' : 'storefront_token_revoked';
  return null;
}

async function setCutoff(key, field, by) {
  const now = new Date();
  await getModel().updateOne(
    { key },
    { $set: { [field]: now, updatedBy: String(by || '').slice(0, 80), updatedAt: now }, $setOnInsert: { key } },
    { upsert: true }
  );
  // Update this process at once.
  const entry = key === 'global' ? state.global : state.clients.get(key.slice(7)) || { sessionsNotBefore: 0, storefrontNotBefore: 0 };
  entry[field] = now.getTime();
  if (key !== 'global') state.clients.set(key.slice(7), entry);
  return now;
}

/** Sign out every dashboard session (clientID null) or one client's. */
function revokeSessions({ clientID = null, by } = {}) {
  return setCutoff(clientID ? `client:${clientID}` : 'global', 'sessionsNotBefore', by);
}

/** Refuse every storefront token issued so far for this client. */
function revokeStorefront({ clientID, by } = {}) {
  if (!clientID) throw new Error('clientID required');
  return setCutoff(`client:${clientID}`, 'storefrontNotBefore', by);
}

function snapshot() {
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const clients = [];
  for (const [clientID, e] of state.clients.entries()) {
    clients.push({ client_id: clientID, sessions_revoked_at: iso(e.sessionsNotBefore), storefront_revoked_at: iso(e.storefrontNotBefore) });
  }
  return {
    sessions_revoked_at: iso(state.global.sessionsNotBefore),
    storefront_revoked_at: iso(state.global.storefrontNotBefore),
    clients,
    loaded_at: iso(state.loadedAt),
  };
}

module.exports = {
  start,
  refresh,
  applyRows,
  tokenKind,
  revokedReason,
  revokeSessions,
  revokeStorefront,
  snapshot,
  setModel,
};
