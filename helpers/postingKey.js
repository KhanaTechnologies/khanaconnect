const PostingKey = require('../models/PostingKey');
const Client = require('../models/client');
const { newRawToken, hashToken } = require('./tokenHash');

/**
 * Posting keys: "kpk_" + 64 hex characters, shown once, stored hashed.
 *
 * A key is not a JWT, so every other route refuses it. It belongs to the Khana platform
 * client that made it and can only schedule, read and cancel approved posts.
 */
const PREFIX = 'kpk_';
const RAW_KEY = /^kpk_[a-f0-9]{64}$/;
const KEY_DAYS = 365;

async function createPostingKey({ clientId, name, createdBy }) {
  const raw = PREFIX + newRawToken();
  const doc = await PostingKey.create({
    client_id: clientId,
    name: String(name || 'Deskmate').trim().slice(0, 60) || 'Deskmate',
    keyHash: hashToken(raw),
    last4: raw.slice(-4),
    createdBy: String(createdBy || ''),
    expiresAt: new Date(Date.now() + KEY_DAYS * 24 * 60 * 60 * 1000),
  });
  return { raw, doc };
}

function postingKeyView(doc) {
  return {
    id: String(doc._id),
    name: doc.name,
    last4: doc.last4,
    createdAt: doc.createdAt,
    expiresAt: doc.expiresAt,
    lastUsedAt: doc.lastUsedAt,
    revokedAt: doc.revokedAt,
  };
}

/** Sets req.posting = { clientId, keyId, client } or answers 401. */
async function requirePostingKey(req, res, next) {
  try {
    const header = String(req.headers.authorization || '');
    const raw = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const refuse = () =>
      res.status(401).json({ ok: false, code: 'bad_key', message: 'This posting key is not valid, has expired or was revoked.' });
    if (!RAW_KEY.test(raw)) return refuse();

    const key = await PostingKey.findOne({ keyHash: hashToken(raw) }).lean();
    if (!key || key.revokedAt || new Date(key.expiresAt).getTime() <= Date.now()) return refuse();

    const client = await Client.findOne({ clientID: key.client_id })
      .select('clientID role companyName metaAds.pageId metaAds.pageName metaAds.instagramUserId metaAds.instagramUsername')
      .lean();
    if (!client || client.role !== 'admin') return refuse();

    await PostingKey.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date() } });
    req.posting = { clientId: key.client_id, keyId: String(key._id), client };
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { createPostingKey, postingKeyView, requirePostingKey, RAW_KEY };
