const crypto = require('crypto');

/**
 * One-time email tokens (team invites, password resets) are stored hashed, so someone who
 * reads the database cannot use the stored value as a working link.
 *
 * Stored form: "sha256:<hex>". Links issued before this change hold the raw 64-hex token in
 * the database; lookups still accept those until they expire. A stored hash can never be
 * replayed as a raw token, because raw tokens must be exactly 64 hex characters and stored
 * hashes carry the "sha256:" prefix.
 */
const PREFIX = 'sha256:';
const RAW_TOKEN = /^[a-f0-9]{64}$/i;

function newRawToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(raw) {
  return PREFIX + crypto.createHash('sha256').update(String(raw)).digest('hex');
}

/**
 * Values to match in a `{ field: { $in: values } }` lookup, or null when the token is malformed.
 * @param {string} raw token from the link
 */
function tokenLookupValues(raw) {
  const t = String(raw || '').trim();
  if (!RAW_TOKEN.test(t)) return null;
  return [hashToken(t), t.toLowerCase()];
}

module.exports = { newRawToken, hashToken, tokenLookupValues };
