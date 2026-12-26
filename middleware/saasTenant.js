const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const { resolvePlatformAdmin, noteAdminAction } = require('./requireAdmin');
const TeamMember = require('../models/teamMember');
const { recordSecurityEvent } = require('../helpers/securityEvents');

function resolveBearer(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return '';
  return auth.slice(7).trim();
}

async function tenantResolver(req, res, next) {
  try {
    const token = resolveBearer(req);
    let claims = {};
    if (token) {
      const { decoded } = verifyJwtWithAnySecret(jwt, token);
      claims = decoded;
    }

    const headerClientId = String(req.headers['x-client-id'] || '').trim();
    const bodyClientId = String(req.body?.client_id || '').trim();
    const tokenClientId = String(
      claims.clientID || claims.client_id || claims.clientId || ''
    ).trim();
    // Never let a purpose/state JWT pick tenant from headers (OAuth state is not a session).
    const clientId = tokenClientId || (claims.purpose ? '' : headerClientId || bodyClientId);

    if (!clientId) {
      return res.status(400).json({ ok: false, message: 'Missing tenant context (client_id)' });
    }

    if (headerClientId && tokenClientId && headerClientId !== tokenClientId) {
      recordSecurityEvent('tenant.cross_access_denied', {
        req,
        decoded: claims,
        status: 403,
        detail: { target_client_id: headerClientId },
      });
      return res.status(403).json({ ok: false, message: 'Tenant mismatch' });
    }

    // Team tokens live for a day: re-check the member so disabling / demoting someone applies
    // immediately, and use their current role rather than the one baked into the token.
    let memberOrgRole = claims.orgRole;
    if (claims.memberId) {
      const member = await TeamMember.findById(claims.memberId).select('clientID status orgRole').lean();
      if (!member || member.clientID !== tokenClientId || member.status !== 'active') {
        return res.status(401).json({ ok: false, message: 'Invalid or expired session. Please sign in again.' });
      }
      memberOrgRole = member.orgRole;
    }

    let inferredRole = 'user';
    const orgRole = String(memberOrgRole || '').toLowerCase();
    if (claims.customerID || claims.loginType === 'customer' || claims.buyerId || claims.role === 'b2b') {
      inferredRole = 'user';
    } else if (claims.purpose) {
      inferredRole = 'user';
    } else if (claims.loginType === 'platform_admin') {
      // Khana platform tenant (client.role admin) signing in without a team member row.
      inferredRole = 'owner';
    } else if (orgRole === 'admin') {
      inferredRole = 'owner';
    } else if (orgRole) {
      inferredRole = orgRole;
    } else if (claims.loginType === 'team' || claims.memberId) {
      inferredRole = 'member';
    }

    req.tenant = {
      clientId,
      role: inferredRole,
      userId: claims.userId || claims.id || claims.memberId || '',
    };
    next();
  } catch (e) {
    return res.status(401).json({ ok: false, message: 'Unauthorized tenant context' });
  }
}

function safeEqual(a, b) {
  const A = Buffer.from(String(a), 'utf8');
  const B = Buffer.from(String(b), 'utf8');
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

/**
 * Platform admin gate: SAAS_ADMIN_API_KEY, or a platform-admin dashboard session
 * (see resolvePlatformAdmin — shopper / storefront tokens of the admin client do not pass).
 */
async function adminOnly(req, res, next) {
  try {
    const role = String(req.tenant?.role || '').toLowerCase();
    const adminApiKey = process.env.SAAS_ADMIN_API_KEY || '';
    const incomingApiKey = String(req.headers['x-admin-api-key'] || '');
    if (role === 'admin' || (adminApiKey && safeEqual(incomingApiKey, adminApiKey))) {
      noteAdminAction(req, res);
      return next();
    }

    const token = resolveBearer(req);
    if (token) {
      const { decoded } = verifyJwtWithAnySecret(jwt, token);
      if (await resolvePlatformAdmin(decoded)) {
        req.tenant.role = 'admin';
        req.user = req.user || decoded;
        noteAdminAction(req, res);
        return next();
      }
    }

    return res.status(403).json({ ok: false, message: 'Admin access required' });
  } catch (e) {
    return res.status(500).json({ ok: false, message: 'Admin check failed', error: e.message });
  }
}

function requireRoles(...allowed) {
  const normalizedAllowed = allowed.map((r) => String(r).toLowerCase());
  return function (req, res, next) {
    const role = String(req.tenant?.role || 'user').toLowerCase();
    if (normalizedAllowed.includes(role)) return next();
    return res.status(403).json({
      ok: false,
      message: `Role ${role} is not allowed. Required one of: ${normalizedAllowed.join(', ')}`,
    });
  };
}

module.exports = { tenantResolver, adminOnly, requireRoles };
