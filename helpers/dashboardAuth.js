const jwt = require('jsonwebtoken');
const { verifyJwtWithAnySecret } = require('./jwtSecret');
const { resolveSessionFromToken } = require('./teamAuth');
const { resolvePlatformAdmin } = require('../middleware/requireAdmin');
const {
  isClientSubscriptionActive,
  subscriptionBlockedResponse,
} = require('./clientSubscription');
const {
  isWriteMethod,
  isReadOnlyWriteAllowed,
  readOnlyBlockedResponse,
} = require('./readOnlyAccess');

/** Modules a public storefront never needs (business inbox, newsletter lists, email templates). */
const STOREFRONT_BLOCKED_MODULES = new Set(['email_center', 'newsletter', 'email_builder']);

/**
 * Dashboard API auth + team member permission enforcement.
 * @param {string|string[]|null} moduleKey - one key, or any-of list (e.g. ['newsletter','email_center'])
 */
function createDashboardAuth(moduleKey = null) {
  const moduleKeys = moduleKey == null
    ? []
    : Array.isArray(moduleKey)
      ? moduleKey
      : [moduleKey];

  const emailOnly = moduleKeys.length > 0 && moduleKeys.every((key) => STOREFRONT_BLOCKED_MODULES.has(key));

  function hasModuleAccess(permissions) {
    if (!moduleKeys.length) return true;
    return moduleKeys.some((key) => !!permissions[key]);
  }

  return async function dashboardAuthMiddleware(req, res, next) {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized - Token missing or invalid format' });
      }

      const tokenValue = authHeader.split(' ')[1];
      const { decoded } = verifyJwtWithAnySecret(jwt, tokenValue);
      if (!decoded?.clientID) {
        return res.status(403).json({ error: 'Forbidden - Invalid token' });
      }

      const session = await resolveSessionFromToken(decoded);
      if (!session) {
        return res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });
      }

      req.user = decoded;
      req.teamSession = session;
      req.clientId = session.client.clientID;
      req.clientID = session.client.clientID;

      if (session.platformAdmin) {
        return next();
      }

      // Khana's own Client ID + password login has no team member row, so teamAuth resolves it like a
      // storefront token. For the email modules, treat it as the admin it is (requireAdmin's check).
      if (emailOnly && !session.member && decoded.loginType === 'platform_admin' && (await resolvePlatformAdmin(decoded, session))) {
        req.teamSession = { ...session, platformAdmin: true, isApiToken: false };
        return next();
      }

      if (!isClientSubscriptionActive(session.client)) {
        return subscriptionBlockedResponse(res, session.client);
      }

      const permissions = session.permissions || {};

      if (!session.member) {
        if (session.isCustomerToken || session.isBuyerToken || session.isPurposeToken) {
          return res.status(403).json({
            error: 'Team member sign-in required. Please log out and sign in with your email and password.',
          });
        }

        if (session.isApiToken) {
          // Storefront tokens ship in public website code: never let them read inboxes / subscriber lists.
          // (The password-only platform-admin login also lands here for the other modules: read only.)
          if (req.user.loginType !== 'platform_admin') {
            req.storefrontToken = true; // recorded by the bandwidth meter as 'apitoken' usage
            if (emailOnly) {
              return res.status(403).json({
                error: 'Storefront tokens cannot access this data. Sign in to the dashboard instead.',
              });
            }
          }
          const method = String(req.method || '').toUpperCase();
          if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
            return res.status(403).json({
              error: 'Storefront tokens cannot create or change dashboard data.',
            });
          }
          if (moduleKeys.length && !hasModuleAccess(permissions)) {
            return res.status(403).json({
              error: `You do not have permission to access ${moduleKeys.join(' or ')}`,
            });
          }
          return next();
        }

        return res.status(403).json({
          error: 'Team member sign-in required. Please log out and sign in with your email and password.',
        });
      }

      if (!permissions.dashboard) {
        return res.status(403).json({ error: 'Dashboard access denied' });
      }

      if (moduleKeys.length && !hasModuleAccess(permissions)) {
        return res.status(403).json({
          error: `You do not have permission to access ${moduleKeys.join(' or ')}`,
        });
      }

      if (
        permissions.readOnly &&
        isWriteMethod(req.method) &&
        !isReadOnlyWriteAllowed(req)
      ) {
        return readOnlyBlockedResponse(res);
      }

      return next();
    } catch (_err) {
      return res.status(403).json({ error: 'Forbidden - Invalid token' });
    }
  };
}

module.exports = {
  createDashboardAuth,
};
