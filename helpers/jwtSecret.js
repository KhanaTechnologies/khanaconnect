/**
 * JWT signing / verification secrets.
 *
 * Use a dedicated JWT_SECRET (32+ random bytes). New tokens are signed with JWT_SECRET,
 * or ENCRYPTION_KEY when JWT_SECRET is missing (a warning is logged: that key also
 * encrypts stored credentials and should not double as a signing key).
 *
 * Verification accepts JWT_SECRET, ENCRYPTION_KEY and JWT_SECRET_PREVIOUS (for rotation).
 * The legacy `secret` env var is NOT accepted any more: it was exposed in the repository
 * history, so anyone holding it could forge sessions. Set JWT_ACCEPT_LEGACY_SECRET=true
 * only as a short emergency bridge while re-issuing old storefront tokens.
 */

const MIN_SECRET_LENGTH = 32;

let warnedFallback = false;

function trimmed(v) {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : '';
}

function legacySecretAccepted() {
  return String(process.env.JWT_ACCEPT_LEGACY_SECRET || '').trim().toLowerCase() === 'true';
}

function getConfiguredSecrets() {
  const raw = [
    trimmed(process.env.JWT_SECRET),
    trimmed(process.env.ENCRYPTION_KEY),
    trimmed(process.env.JWT_SECRET_PREVIOUS),
    legacySecretAccepted() ? trimmed(process.env.secret) : '',
  ].filter(Boolean);
  return [...new Set(raw)];
}

function getJwtSecrets() {
  return getConfiguredSecrets();
}

function getJwtSecret() {
  const preferred = trimmed(process.env.JWT_SECRET);
  const fallback = trimmed(process.env.ENCRYPTION_KEY);
  const secret = preferred || fallback;
  if (!secret) {
    throw new Error(
      'JWT_SECRET is not configured. Set a strong JWT_SECRET (32+ characters) in the environment.'
    );
  }

  if (!preferred && !warnedFallback) {
    warnedFallback = true;
    console.warn('[security] JWT_SECRET is not set; signing with ENCRYPTION_KEY. Set a separate JWT_SECRET.');
  }

  if (secret.length < MIN_SECRET_LENGTH && process.env.NODE_ENV === 'production') {
    console.warn(
      `[security] JWT signing secret is only ${secret.length} chars; use a 32+ character JWT_SECRET.`
    );
  }

  return secret;
}

function verifyJwtWithAnySecret(jwt, token) {
  const secrets = getConfiguredSecrets();
  if (!secrets.length) {
    throw new Error('No JWT secret configured');
  }

  let lastError = null;
  for (const secret of secrets) {
    let decoded;
    try {
      // Pin the algorithm: every token here is signed with HS256 (jsonwebtoken's default).
      decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    } catch (err) {
      lastError = err;
      // A token that verified but expired is not worth retrying with other secrets.
      if (err && err.name === 'TokenExpiredError') break;
      continue;
    }
    // Emergency controls (sign everyone out / revoke a storefront token): see helpers/securityControls.js.
    const reason = require('./securityControls').revokedReason(decoded);
    if (reason) {
      const revoked = new Error('Token revoked');
      revoked.name = 'TokenRevokedError';
      revoked.code = reason;
      throw revoked;
    }
    return { decoded, secretUsed: secret };
  }
  throw lastError || new Error('No JWT secret configured');
}

module.exports = { getJwtSecret, getJwtSecrets, verifyJwtWithAnySecret, legacySecretAccepted };
