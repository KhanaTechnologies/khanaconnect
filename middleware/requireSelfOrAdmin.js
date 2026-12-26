const jwt = require('jsonwebtoken');
const { verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const { resolveSessionFromToken } = require('../helpers/teamAuth');
const { resolvePlatformAdmin } = require('./requireAdmin');
const { recordSecurityEvent } = require('../helpers/securityEvents');

/**
 * Requires a valid Bearer JWT for the same clientID as :clientId (or :id),
 * or a platform-admin session. Attaches req.user and req.teamSession.
 *
 * "Platform admin" means a real Khana admin dashboard session (resolvePlatformAdmin), not
 * any token of the admin client: its storefront / shopper tokens share its clientID.
 */
function requireSelfOrAdmin(paramName = 'clientId') {
  return async function requireSelfOrAdminMiddleware(req, res, next) {
    try {
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
      }

      const token = auth.split(' ')[1];
      const { decoded } = verifyJwtWithAnySecret(jwt, token);
      if (!decoded?.clientID) {
        return res.status(403).json({ success: false, error: 'Forbidden - Invalid token' });
      }

      const targetClientId = String(req.params[paramName] || '').trim();
      if (!targetClientId) {
        return res.status(400).json({ success: false, error: 'Client ID required' });
      }

      let session = null;
      try {
        session = await resolveSessionFromToken(decoded);
      } catch (_err) {
        session = null;
      }
      if (!session) {
        return res.status(401).json({ success: false, error: 'Invalid or expired session' });
      }

      const isAdmin = !!(await resolvePlatformAdmin(decoded));
      if (!isAdmin && String(decoded.clientID) !== targetClientId) {
        recordSecurityEvent('tenant.cross_access_denied', {
          req,
          decoded,
          status: 403,
          detail: { target_client_id: targetClientId },
        });
        return res.status(403).json({
          success: false,
          error: 'You can only access your own organization',
        });
      }

      req.user = decoded;
      req.clientID = decoded.clientID;
      req.isPlatformAdmin = isAdmin;
      req.teamSession = session;

      const isTeamMember = !!session.member;
      if (!isTeamMember && !isAdmin) {
        return res.status(403).json({
          success: false,
          error: 'Team member sign-in required',
        });
      }

      return next();
    } catch (_err) {
      return res.status(401).json({ success: false, error: 'Invalid or expired token' });
    }
  };
}

module.exports = { requireSelfOrAdmin };
