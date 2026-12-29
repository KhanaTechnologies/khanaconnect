const ReportKey = require('../models/ReportKey');
const Client = require('../models/client');
const { newRawToken, hashToken } = require('./tokenHash');

/**
 * Report keys: "krk_" + 64 hex characters, shown once, stored hashed.
 *
 * A key is not a JWT, so every other route refuses it. It belongs to one client and can only
 * read that client's monthly totals: no names, no orders, nothing that can be changed.
 */
const PREFIX = 'krk_';
const RAW_KEY = /^krk_[a-f0-9]{64}$/;
const KEY_DAYS = 365;

async function createReportKey({ clientId, createdBy }) {
  const raw = PREFIX + newRawToken();
  const doc = await ReportKey.create({
    client_id: clientId,
    keyHash: hashToken(raw),
    last4: raw.slice(-4),
    createdBy: String(createdBy || ''),
    expiresAt: new Date(Date.now() + KEY_DAYS * 24 * 60 * 60 * 1000),
  });
  return { raw, doc };
}

function reportKeyView(doc, companyName = '') {
  return {
    id: String(doc._id),
    clientId: doc.client_id,
    companyName: companyName || doc.client_id,
    last4: doc.last4,
    createdAt: doc.createdAt,
    expiresAt: doc.expiresAt,
    lastUsedAt: doc.lastUsedAt,
    revokedAt: doc.revokedAt,
  };
}

/** Sets req.report = { clientId, companyName } or answers 401. */
async function requireReportKey(req, res, next) {
  try {
    const header = String(req.headers.authorization || '');
    const raw = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const refuse = () =>
      res.status(401).json({ ok: false, code: 'bad_key', message: 'This report key is not valid, has expired or was switched off.' });
    if (!RAW_KEY.test(raw)) return refuse();

    const key = await ReportKey.findOne({ keyHash: hashToken(raw) }).lean();
    if (!key || key.revokedAt || new Date(key.expiresAt).getTime() <= Date.now()) return refuse();

    const client = await Client.findOne({ clientID: key.client_id }).select('clientID companyName').lean();
    if (!client) return refuse();

    await ReportKey.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date() } });
    req.report = { clientId: client.clientID, companyName: client.companyName || client.clientID };
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { createReportKey, reportKeyView, requireReportKey, RAW_KEY };
