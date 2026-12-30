const express = require('express');
const { parsePlanInput, planIdForClient } = require('../helpers/clientPlan');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Client = require('../models/client');
const TrackingEvent = require('../models/TrackingEvent');
const router = express.Router();
const authJwt = require('../helpers/jwt');
const rateLimit = require('express-rate-limit');
const { wrapRoute } = require('../helpers/failureEmail');
const { ownedUpdate, mergeConnections } = require('../helpers/safeUpdate');
const { readOnlyBlockedResponse } = require('../helpers/readOnlyAccess');
const { getJwtSecret, verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const { BetaAnalyticsDataClient } = require('@google-analytics/data');
const metaService = require('../services/metaService');
const {
  sanitizeWhatsappSettings,
  publicWhatsappPayload,
} = require('../helpers/whatsappLink');
const googleService = require('../services/googleService');
const { authenticateClientLogin } = require('../helpers/teamLogin');
const {
  SESSION_PLACEHOLDER,
  canUseSessionCookie,
  setSessionCookie,
  clearSessionCookie,
} = require('../helpers/sessionCookie');
const { resolveSessionFromToken, requireTeamSession, requireTeamManager } = require('../helpers/teamAuth');
const { createDashboardAuth } = require('../helpers/dashboardAuth');
const { requireSelfOrAdmin } = require('../middleware/requireSelfOrAdmin');
const { requireAdmin: requirePlatformAdmin, resolvePlatformAdmin } = require('../middleware/requireAdmin');
const {
  publicClientPayload,
  stripClientSecrets,
  maskSecrets,
  SECRET_IS_SET,
  payfastPassphraseAccess,
} = require('../helpers/publicClientPayload');
const {
  applyLegalAcceptanceFromRequest,
  emptyLegalAcceptance,
  isAcceptedLegalFlag,
  missingLegalAcceptanceError,
  recordLegalAcceptance,
  serializeLegalStatus,
} = require('../helpers/legalAcceptance');

router.use(authJwt());

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Too many login attempts, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Helper function to generate a JWT token
function generateToken(client) {
  const secret = getJwtSecret();
  const payload = {
    clientID: client.clientID,
    companyName: client.companyName,
    merchant_id: client.merchant_id,
    role: client.role || 'client',
  };
  return jwt.sign(payload, secret, { expiresIn: '1y' });
}

// Middleware to authenticate token (dashboard team sessions)
const authenticateToken = createDashboardAuth('sales');

// Dashboard permission middleware
function checkDashboardPermission(requiredPermission = 'view') {
  return async (req, res, next) => {
    try {
      const token = req.headers.authorization?.split(' ')[1];
      if (!token) return res.status(401).json({ error: 'Unauthorized' });

      const { decoded } = verifyJwtWithAnySecret(jwt, token);
      const session = await resolveSessionFromToken(decoded);
      if (!session) return res.status(404).json({ error: 'Client not found' });

      const { client, permissions: sessionPermissions, platformAdmin } = session;

      // Tenant isolation: a /:clientId route only serves the caller's own business
      // (platform admins may look at any client).
      const targetClientId = req.params && req.params.clientId != null ? String(req.params.clientId) : '';
      if (!platformAdmin && targetClientId && targetClientId !== String(client.clientID)) {
        return res.status(403).json({ error: 'You can only access your own organization' });
      }

      if (platformAdmin) {
        req.user = decoded;
        req.clientPermissions = {
          view: true,
          analytics: true,
          reports: true,
          sales: true,
          bookings: true,
          orders: true,
          staff: true,
          categories: true,
          preorder: true,
          voting: true,
        };
        return next();
      }

      if (!session.member) {
        return res.status(403).json({
          error: 'Team member sign-in required. Please log out and sign in with your email and password.',
        });
      }

      const permissions = sessionPermissions || client.permissions || {};
      const hasDashboardAccess = permissions.dashboard || false;

      if (!hasDashboardAccess) {
        return res.status(403).json({ error: 'Dashboard access denied' });
      }

      if (requiredPermission === 'analytics' && !permissions.sales) {
        return res.status(403).json({ error: 'No permission to view analytics' });
      }

      if (requiredPermission === 'reports' && !permissions.sales) {
        return res.status(403).json({ error: 'No permission to view reports' });
      }

      req.user = decoded;
      req.clientPermissions = permissions;
      next();
    } catch (error) {
      next(error);
    }
  };
}

// --------------------
// ANALYTICS FUNCTIONS
// --------------------

/**
 * Get Website Performance Data
 */
async function getWebsitePerformance(clientId, startDate = '7daysAgo', endDate = 'today') {
  try {
    const client = await Client.findOne({ clientID: clientId });
    if (!client || !client.analyticsConfig?.googleAnalytics?.isEnabled) {
      throw new Error('Google Analytics not configured for this client');
    }

    const { propertyId } = client.analyticsConfig.googleAnalytics;
    if (!propertyId) throw new Error('Google Analytics Property ID not configured');

    const analyticsDataClient = new BetaAnalyticsDataClient();
    
    const [response] = await analyticsDataClient.runReport({
      property: `properties/${propertyId}`,
      dateRanges: [{ startDate, endDate }],
      dimensions: [
        { name: 'date' },
        { name: 'pageTitle' }
      ],
      metrics: [
        { name: 'sessions' },
        { name: 'activeUsers' },
        { name: 'engagedSessions' },
        { name: 'engagementRate' },
        { name: 'averageSessionDuration' },
        { name: 'screenPageViews' }
      ]
    });

    return formatPerformanceData(response);
  } catch (error) {
    console.error(`Performance data error for ${clientId}:`, error.message);
    throw error;
  }
}

/**
 * Get Traffic Sources Data
 */
async function getTrafficSources(clientId, startDate = '7daysAgo', endDate = 'today') {
  try {
    const client = await Client.findOne({ clientID: clientId });
    if (!client || !client.analyticsConfig?.googleAnalytics?.isEnabled) {
      throw new Error('Google Analytics not configured for this client');
    }

    const { propertyId } = client.analyticsConfig.googleAnalytics;
    if (!propertyId) throw new Error('Google Analytics Property ID not configured');

    const analyticsDataClient = new BetaAnalyticsDataClient();
    
    const [response] = await analyticsDataClient.runReport({
      property: `properties/${propertyId}`,
      dateRanges: [{ startDate, endDate }],
      dimensions: [
        { name: 'sessionSource' },
        { name: 'sessionMedium' }
      ],
      metrics: [
        { name: 'sessions' },
        { name: 'engagedSessions' },
        { name: 'engagementRate' },
        { name: 'totalUsers' }
      ]
    });

    return formatTrafficSourcesData(response);
  } catch (error) {
    console.error(`Traffic sources error for ${clientId}:`, error.message);
    throw error;
  }
}

/**
 * Format Performance Data
 */
function formatPerformanceData(response) {
  if (!response.rows || response.rows.length === 0) {
    return { summary: {}, pages: [] };
  }

  const summary = {
    totalSessions: 0,
    totalUsers: 0,
    totalPageViews: 0,
    avgEngagementRate: 0,
    avgSessionDuration: 0
  };

  const pages = [];

  response.rows.forEach(row => {
    const sessions = parseInt(row.metricValues[0].value);
    const users = parseInt(row.metricValues[1].value);
    const engagementRate = parseFloat(row.metricValues[3].value);
    const sessionDuration = parseFloat(row.metricValues[4].value);
    const pageViews = parseInt(row.metricValues[5].value);

    summary.totalSessions += sessions;
    summary.totalUsers += users;
    summary.totalPageViews += pageViews;
    summary.avgEngagementRate += engagementRate;
    summary.avgSessionDuration += sessionDuration;

    const pageTitle = row.dimensionValues[1].value;
    if (pageTitle && pageTitle !== '(not set)') {
      pages.push({
        pageTitle,
        sessions,
        users,
        pageViews,
        engagementRate: (engagementRate * 100).toFixed(1) + '%',
        avgTimeOnPage: formatDuration(sessionDuration)
      });
    }
  });

  // Calculate averages
  const rowCount = response.rows.length;
  summary.avgEngagementRate = (summary.avgEngagementRate / rowCount * 100).toFixed(1) + '%';
  summary.avgSessionDuration = formatDuration(summary.avgSessionDuration / rowCount);

  // Sort pages by sessions
  pages.sort((a, b) => b.sessions - a.sessions);

  return {
    summary,
    topPages: pages.slice(0, 10)
  };
}

/**
 * Format Traffic Sources Data
 */
function formatTrafficSourcesData(response) {
  if (!response.rows || response.rows.length === 0) {
    return { summary: {}, sources: [] };
  }

  const summary = {
    totalSessions: 0,
    totalSources: 0
  };

  const sources = [];
  const sourceMap = new Map();

  response.rows.forEach(row => {
    const source = row.dimensionValues[0].value || '(direct)';
    const medium = row.dimensionValues[1].value || '(none)';
    
    const sessions = parseInt(row.metricValues[0].value);
    const engagedSessions = parseInt(row.metricValues[1].value);
    const engagementRate = parseFloat(row.metricValues[2].value);
    const users = parseInt(row.metricValues[3].value);

    summary.totalSessions += sessions;

    const sourceKey = `${source} / ${medium}`;
    if (sourceMap.has(sourceKey)) {
      const existing = sourceMap.get(sourceKey);
      existing.sessions += sessions;
      existing.engagedSessions += engagedSessions;
      existing.users += users;
    } else {
      sourceMap.set(sourceKey, {
        source: source,
        medium: medium,
        sessions: sessions,
        engagedSessions: engagedSessions,
        engagementRate: engagementRate,
        users: users
      });
    }
  });

  // Convert map to array
  sources.push(...Array.from(sourceMap.values()).map(item => ({
    ...item,
    engagementRate: (item.engagementRate * 100).toFixed(1) + '%'
  })));

  // Sort and set summary
  sources.sort((a, b) => b.sessions - a.sessions);
  summary.totalSources = sources.length;

  return {
    summary,
    sources: sources.slice(0, 15)
  };
}

/**
 * Helper function to format duration
 */
function formatDuration(seconds) {
  if (!seconds) return '0s';
  
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.floor(seconds % 60);
  
  if (minutes > 0) {
    return `${minutes}m ${remainingSeconds}s`;
  }
  return `${remainingSeconds}s`;
}

// --------------------
// CLIENT ROUTES
// --------------------

// Create a new client (platform admin only — dashboard uses POST /admin/clients)
router.post('/', requirePlatformAdmin, wrapRoute(async (req, res) => {
  const { 
    clientID, 
    companyName, 
    merchant_id, 
    merchant_key, 
    password, 
    passphrase, 
    return_url, 
    cancel_url, 
    notify_url, 
    businessEmail, 
    businessEmailPassword, 
    plan,
    subscriptionPlan,
    tier,
    role, 
    permissions, 
    deliveryOptions,
    emailSignature,
    ga4PropertyId,
    imapHost,
    imapPort,
    smtpHost,
    smtpPort,
  } = req.body;
  
  const hashedPassword = await bcrypt.hash(password, 10);
  const token = generateToken({ clientID, companyName, merchant_id });

  const newClient = new Client({
    clientID,
    companyName,
    password: hashedPassword,
    merchant_id,
    merchant_key,
    passphrase,
    token,
    return_url,
    cancel_url,
    notify_url,
    businessEmail,
    businessEmailPassword,
    subscription: { plan: parsePlanInput(subscriptionPlan || plan || tier) || 'starter' },
    role: role || 'client',
    permissions: permissions || {
      bookings: false,
      orders: false,
      staff: false,
      categories: false,
      preorder: false,
      voting: false,
      sales: false,
      dashboard: false
    },
    deliveryOptions: deliveryOptions || [],
    emailSignature: emailSignature || '',
    imapHost: imapHost || '',
    imapPort: imapPort != null && imapPort !== '' ? Number(imapPort) : 993,
    smtpHost: smtpHost || '',
    smtpPort: smtpPort != null && smtpPort !== '' ? Number(smtpPort) : 465,
    ga4PropertyId: ga4PropertyId || '',
    analyticsConfig: {
      googleAnalytics: {
        measurementId: '',
        apiSecret: '',
        propertyId: ga4PropertyId || '',
        isEnabled: false
      }
    },
    // Initialize ad platforms with default values
    metaAds: {
      pixelId: '',
      accessToken: '',
      testEventCode: '',
      apiVersion: 'v18.0',
      enabled: false,
      status: 'inactive',
      errorMessage: ''
    },
    googleAds: {
      conversionId: '',
      apiKey: '',
      developerToken: '',
      clientId: '',
      clientSecret: '',
      refreshToken: '',
      customerId: '',
      conversionActionId: '',
      enabled: false,
      status: 'inactive',
      errorMessage: ''
    },
    tiktokAds: {
      pixelId: '',
      accessToken: '',
      enabled: false
    },
    pinterestAds: {
      adAccountId: '',
      accessToken: '',
      enabled: false
    },
    trackingSettings: {
      batchSize: 50,
      retryAttempts: 3,
      retryDelayMs: 5000,
      sendAnonymousEvents: true,
      sendAuthenticatedEvents: true,
      eventTypes: ['PAGE_VIEW', 'PRODUCT_VIEW', 'ADD_TO_CART', 'INITIATE_CHECKOUT', 'PURCHASE', 'LEAD']
    },
    trackingStats: {
      eventsSent: 0,
      eventsFailed: 0,
      dailyQuota: 10000,
      monthlyQuota: 300000
    },
    legalAcceptance:
      applyLegalAcceptanceFromRequest(req.body, req, {
        email: businessEmail,
        name: companyName,
        source: 'admin',
      }) || emptyLegalAcceptance(),
  });

  const savedClient = await newClient.save();
  
  // Remove sensitive data from response
  const clientResponse = stripClientSecrets(savedClient.toObject());
  
  res.json({ client: clientResponse, token });
}));

// Get all clients (platform admin only)
router.get('/', requirePlatformAdmin, wrapRoute(async (req, res) => {
  const clients = await Client.find().select('-password -token -sessionToken -businessEmailPassword');
  res.json({
    success: true,
    count: clients.length,
    clients: clients.map((c) => stripClientSecrets(c.toObject({ getters: true }))),
  });
}));

// Merchant clickwrap — must be registered before /:clientId
router.get('/legal-acceptance', requireTeamSession(), wrapRoute(async (req, res) => {
  res.json({ success: true, legalAcceptance: serializeLegalStatus(req.teamSession.client) });
}));

router.post('/legal-acceptance', requireTeamSession(), wrapRoute(async (req, res) => {
  const { client, member, platformAdmin, orgRole } = req.teamSession;
  const canBind = platformAdmin || orgRole === 'owner' || orgRole === 'admin';
  if (!canBind) {
    return res.status(403).json({
      success: false,
      error: 'Only the business owner or an organisation admin can accept the Terms.',
    });
  }
  if (!isAcceptedLegalFlag(req.body)) {
    return res.status(400).json(missingLegalAcceptanceError());
  }

  client.legalAcceptance = recordLegalAcceptance({
    email: member?.email || req.body.email || client.businessEmail,
    name: member?.displayName || client.companyName,
    ip: req.ip,
    userAgent: req.headers['user-agent'] || '',
    source: 'login',
  });
  await client.save();

  res.json({
    success: true,
    legalAcceptance: serializeLegalStatus(client),
  });
}));

// Get client by ID — unauthenticated callers only get public fields (return_url / WhatsApp).
// Authenticated owner or platform admin get account details (secrets masked).
router.get('/:clientId', wrapRoute(async (req, res) => {
  const client = await Client.findOne({ clientID: req.params.clientId })
    .select('-password -token -sessionToken');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.json({
      success: true,
      client: publicClientPayload(client),
    });
  }

  try {
    const tokenValue = auth.split(' ')[1];
    const { decoded } = verifyJwtWithAnySecret(jwt, tokenValue);
    const session = await resolveSessionFromToken(decoded);
    if (!session) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    // Real platform-admin session only: storefront / shopper tokens of the admin client
    // share its clientID and must not read other businesses' records.
    const isAdmin = !!(await resolvePlatformAdmin(decoded, session));
    if (!isAdmin && decoded.clientID !== req.params.clientId) {
      return res.status(403).json({ error: 'You can only access your own organization' });
    }

    // PayFast passphrase: owner settings view only (+ storefront tokens while the legacy
    // browser-signing switch is on). Shoppers and other roles never get it.
    const passAccess = payfastPassphraseAccess(session);
    const clientObj = stripClientSecrets(client.toObject({ getters: true }), {
      includePayfastPassphrase: passAccess.include,
    });
    const whatsapp = publicWhatsappPayload(clientObj.whatsapp);
    clientObj.whatsapp = whatsapp;
    clientObj.whatsappChatUrl = whatsapp.chatUrl;

    if (passAccess.legacy) {
      res.set('Deprecation', 'true');
      res.set('Link', '</api/v1/payments/payfast/checkout>; rel="successor-version"');
      clientObj.payfastSigning = {
        deprecated: true,
        note: 'Browser-side PayFast signing is going away. POST /api/v1/payments/payfast/checkout with { orderId } instead.',
      };
    }

    return res.json({
      success: true,
      client: clientObj,
    });
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}));

/** Public storefront-safe WhatsApp click-to-chat settings (no secrets). */
router.get('/:clientId/whatsapp', wrapRoute(async (req, res) => {
  const client = await Client.findOne({ clientID: req.params.clientId })
    .select('whatsapp companyName clientID');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  const whatsapp = publicWhatsappPayload(client.whatsapp);
  res.json({
    success: true,
    clientID: client.clientID,
    companyName: client.companyName,
    whatsapp,
    chatUrl: whatsapp.chatUrl,
  });
}));

/** Not for PUT /:clientId: sessions, access and billing each have their own route or are set by the server. */
const CLIENT_LOCKED_FIELDS = [
  'role',
  'permissions',
  'token',
  'sessionToken',
  'sessionExpires',
  'isLoggedIn',
  'teamLegacyResetToken',
  'teamLegacyResetExpires',
  'teamLegacyResetEmail',
  'legalAcceptance',
  'trackingStats',
  'valueReportLastSent',
  'whatsappChatUrl',
];

// Edit client details (owner or platform admin)
router.put('/:clientId', requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const session = req.teamSession;
  if (session?.permissions?.readOnly && !req.isPlatformAdmin) return readOnlyBlockedResponse(res);

  const updates = mergeConnections(
    ownedUpdate(req.body, req.isPlatformAdmin ? CLIENT_LOCKED_FIELDS : [...CLIENT_LOCKED_FIELDS, 'subscription'])
  );

  if (updates.password) {
    if (!req.isPlatformAdmin && !session?.canManageTeam) {
      return res.status(403).json({ error: 'Only an owner, admin or manager can change the organization password' });
    }
    updates.password = await bcrypt.hash(String(updates.password), 10);
  }

  // Non-owner views no longer receive the passphrase; never let a form that echoes the
  // client back blank or overwrite it. Only the owner (or platform owner) may change it.
  if (
    !payfastPassphraseAccess(req.teamSession).include ||
    req.teamSession?.isApiToken ||
    updates.passphrase == null ||
    String(updates.passphrase).trim() === ''
  ) {
    delete updates.passphrase;
  }
  if (updates.merchant_key != null && String(updates.merchant_key).trim() === '') {
    delete updates.merchant_key;
  }

  if (updates.whatsapp && typeof updates.whatsapp === 'object') {
    updates.whatsapp = sanitizeWhatsappSettings(updates.whatsapp);
  }
  
  const updatedClient = await Client.findOneAndUpdate(
    { clientID: req.params.clientId }, 
    { $set: updates }, 
    { returnDocument: 'after' }
  ).select('-password -token -sessionToken');
  
  if (!updatedClient) return res.status(404).json({ error: 'Client not found' });

  const clientObj = stripClientSecrets(updatedClient.toObject({ getters: true }), {
    includePayfastPassphrase: payfastPassphraseAccess(req.teamSession).include,
  });
  const whatsapp = publicWhatsappPayload(clientObj.whatsapp);
  clientObj.whatsapp = whatsapp;
  clientObj.whatsappChatUrl = whatsapp.chatUrl;

  res.json({
    success: true,
    message: 'Client updated successfully',
    client: clientObj,
  });
}));

// Delete client (platform admin only — prefer DELETE /admin/clients/:id)
router.delete('/:clientId', requirePlatformAdmin, wrapRoute(async (req, res) => {
  const client = await Client.findOne({ clientID: req.params.clientId });
  
  if (!client) return res.status(404).json({ error: 'Client not found' });

  if (client.role === 'admin') {
    return res.status(403).json({ error: 'Cannot delete the platform admin account' });
  }

  await Client.findOneAndDelete({ clientID: req.params.clientId });
  
  res.json({
    success: true,
    message: 'Client deleted successfully'
  });
}));

// Update client default permissions for new team members (owner/manager only)
router.put('/:clientId/permissions', requireTeamSession(), requireTeamManager(), wrapRoute(async (req, res) => {
  const { permissions } = req.body;

  if (req.params.clientId !== req.clientID) {
    return res.status(403).json({ error: 'You can only update permissions for your own organization' });
  }
  
  const updatedClient = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { $set: { permissions } },
    { returnDocument: 'after' }
  ).select('permissions');

  if (!updatedClient) return res.status(404).json({ error: 'Client not found' });

  res.json({ 
    success: true, 
    message: 'Permissions updated',
    permissions: updatedClient.permissions
  });
}));

// Get client permissions (authenticated owner / member / admin only)
router.get('/:clientId/permissions', requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const client = await Client.findOne({ clientID: req.params.clientId })
    .select('permissions role companyName clientID');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  let permissions = client.permissions;
  let orgRole = null;

  const session = req.teamSession;
  if (session && session.client?.clientID === client.clientID) {
    permissions = session.permissions;
    orgRole = session.member?.orgRole || session.orgRole || null;
  }

  res.json({
    success: true,
    role: client.role,
    orgRole,
    permissions,
    isAdmin: client.role === 'admin',
    clientID: client.clientID,
    name: client.companyName,
  });
}));

// Update client analytics configuration
router.put('/:clientId/analytics/config', requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { googleAnalytics } = req.body;
  
  const updatedClient = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { 
      $set: { 
        'analyticsConfig.googleAnalytics': googleAnalytics,
        ga4PropertyId: googleAnalytics.propertyId // Also update the legacy field
      } 
    },
    { returnDocument: 'after' }
  ).select('analyticsConfig ga4PropertyId');

  if (!updatedClient) return res.status(404).json({ error: 'Client not found' });

  const config = updatedClient.analyticsConfig;
  if (config?.googleAnalytics?.apiSecret) {
    config.googleAnalytics = { ...config.googleAnalytics, apiSecret: '[set]' };
  }

  res.json({ 
    success: true, 
    message: 'Analytics configuration updated',
    analyticsConfig: config,
  });
}));

// Get client analytics configuration
router.get('/:clientId/analytics/config', requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const client = await Client.findOne({ clientID: req.params.clientId })
    .select('analyticsConfig ga4PropertyId');
  
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const config = client.analyticsConfig ? JSON.parse(JSON.stringify(client.analyticsConfig)) : null;
  if (config?.googleAnalytics?.apiSecret) {
    config.googleAnalytics.apiSecret = '[set]';
  }

  res.json({
    success: true,
    analyticsConfig: config,
  });
}));

// Get Website Performance Data - Requires analytics permission (sales permission used for analytics)
router.get('/:clientId/analytics/performance', 
  checkDashboardPermission('analytics'),
  wrapRoute(async (req, res) => {
    try {
      const { startDate = '7daysAgo', endDate = 'today' } = req.query;
      
      const performanceData = await getWebsitePerformance(
        req.params.clientId, 
        startDate, 
        endDate
      );

      res.json({ 
        success: true, 
        period: { startDate, endDate },
        performance: performanceData 
      });
    } catch (error) {
      res.status(400).json({ 
        success: false, 
        error: error.message 
      });
    }
}));

// Get Traffic Sources Data - Requires analytics permission
router.get('/:clientId/analytics/traffic-sources',
  checkDashboardPermission('analytics'),
  wrapRoute(async (req, res) => {
    try {
      const { startDate = '7daysAgo', endDate = 'today' } = req.query;
      
      const trafficData = await getTrafficSources(
        req.params.clientId, 
        startDate, 
        endDate
      );

      res.json({ 
        success: true, 
        period: { startDate, endDate },
        traffic: trafficData 
      });
    } catch (error) {
      res.status(400).json({ 
        success: false, 
        error: error.message 
      });
    }
}));

// Get Analytics Dashboard - Requires dashboard view permission
router.get('/:clientId/analytics/dashboard',
  checkDashboardPermission('view'),
  wrapRoute(async (req, res) => {
    try {
      const { startDate = '7daysAgo', endDate = 'today' } = req.query;
      const client = await Client.findOne({ clientID: req.params.clientId });
      
      if (!client) return res.status(404).json({ error: 'Client not found' });

      const dashboardData = {
        clientInfo: {
          companyName: client.companyName,
          clientID: client.clientID,
          analyticsEnabled: client.analyticsConfig?.googleAnalytics?.isEnabled || false,
          plan: planIdForClient(client),
          tier: planIdForClient(client),
          role: client.role
        },
        period: { startDate, endDate },
        permissions: {
          ...client.permissions,
          hasDashboardAccess: client.permissions?.dashboard || false
        }
      };

      // Only fetch analytics if user has sales permission (for analytics) and GA is enabled
      if (client.permissions?.sales && client.analyticsConfig?.googleAnalytics?.isEnabled) {
        try {
          const [performance, traffic] = await Promise.all([
            getWebsitePerformance(client.clientID, startDate, endDate),
            getTrafficSources(client.clientID, startDate, endDate)
          ]);

          dashboardData.performance = performance;
          dashboardData.trafficSources = traffic;
          
        } catch (gaError) {
          dashboardData.analyticsError = `Analytics data unavailable: ${gaError.message}`;
        }
      } else if (!client.permissions?.sales) {
        dashboardData.analyticsMessage = 'Analytics access requires sales permission';
      }

      res.json({ success: true, dashboard: dashboardData });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
}));

// Client login — Client ID + email + password (platform admin may omit email)
router.post('/login', loginLimiter, wrapRoute(async (req, res) => {
  const result = await authenticateClientLogin({
    clientID: req.body.clientID,
    email: req.body.email,
    password: req.body.password,
  });

  if (!result.ok) {
    return res.status(result.status || 400).json({ error: result.message });
  }

  // On the API's own subdomain, keep the session in an HttpOnly cookie and give the
  // dashboard only a placeholder (see helpers/sessionCookie.js).
  if (canUseSessionCookie(req) && result.body?.token) {
    const { decoded } = verifyJwtWithAnySecret(jwt, result.body.token);
    const expiresAt = decoded.exp * 1000;
    setSessionCookie(res, result.body.token, expiresAt);
    return res.status(200).send({ ...result.body, token: SESSION_PLACEHOLDER, sessionExpiresAt: expiresAt });
  }

  res.status(200).send(result.body);
}));

// Client logout
router.post('/logout', wrapRoute(async (req, res) => {
  clearSessionCookie(res); // always drop the cookie, even if the session already expired
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const token = auth.split(' ')[1];
  let decoded;
  try {
    ({ decoded } = verifyJwtWithAnySecret(jwt, token));
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  const client = await Client.findOne({ clientID: decoded.clientID });
  if (!client) return res.status(400).send('Client not found');

  client.sessionToken = null;
  client.sessionExpires = null;
  client.isLoggedIn = false;
  await client.save();

  res.status(200).send({
    success: true,
    message: 'Logout successful'
  });
}));

// Test Google Analytics connection
router.post('/:clientId/analytics/test-connection', 
  checkDashboardPermission('analytics'),
  wrapRoute(async (req, res) => {
    const client = await Client.findOne({ clientID: req.params.clientId });
    if (!client) return res.status(404).json({ error: 'Client not found' });

    try {
      const { propertyId, measurementId, isEnabled } = client.analyticsConfig?.googleAnalytics || {};
      
      if (!isEnabled) {
        return res.json({
          success: false,
          message: 'Google Analytics is not enabled for this client',
          config: { propertyId, measurementId, isEnabled }
        });
      }

      if (!propertyId) {
        return res.json({
          success: false,
          message: 'Property ID is not configured',
          config: { propertyId, measurementId, isEnabled }
        });
      }

      // Test minimal API call
      const analyticsDataClient = new BetaAnalyticsDataClient();
      
      const [response] = await analyticsDataClient.runReport({
        property: `properties/${propertyId}`,
        dateRanges: [{ startDate: 'today', endDate: 'today' }],
        dimensions: [{ name: 'date' }],
        metrics: [{ name: 'sessions' }],
        limit: 1
      });

      const hasData = response.rows && response.rows.length > 0;
      
      res.json({
        success: true,
        message: hasData ? 'Connected successfully with data' : 'Connected but no data available',
        config: { propertyId, measurementId, isEnabled },
        testResult: {
          connected: true,
          hasData: hasData,
          sampleData: hasData ? {
            date: response.rows[0].dimensionValues[0].value,
            sessions: response.rows[0].metricValues[0].value
          } : null
        }
      });

    } catch (error) {
      console.error('GA Test Connection Error:', error);
      
      // Parse error for better messaging
      let errorMessage = error.message;
      let errorType = 'Unknown';
      
      if (error.message.includes('PERMISSION_DENIED')) {
        errorType = 'Authentication Error';
        errorMessage = 'Service account lacks permission to access this GA4 property';
      } else if (error.message.includes('NOT_FOUND')) {
        errorType = 'Property Not Found';
        errorMessage = 'GA4 property not found. Check Property ID';
      } else if (error.message.includes('invalid property')) {
        errorType = 'Invalid Property';
        errorMessage = 'Invalid Property ID format';
      }

      res.status(400).json({
        success: false,
        errorType,
        error: errorMessage,
        config: client.analyticsConfig?.googleAnalytics || {}
      });
    }
}));

// --------------------
// AD INTEGRATION ROUTES
// --------------------

// Get client ad integration settings
router.get('/:clientId/ad-integrations', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const client = await Client.findOne({ clientID: req.params.clientId })
    .select('metaAds googleAds tiktokAds pinterestAds trackingSettings trackingStats');
  
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const settings = stripClientSecrets(client.toObject({ getters: true }));
  res.json({
    success: true,
    metaAds: settings.metaAds,
    googleAds: settings.googleAds,
    tiktokAds: settings.tiktokAds,
    pinterestAds: settings.pinterestAds,
    trackingSettings: settings.trackingSettings,
    trackingStats: settings.trackingStats,
    hasEnabledPlatforms: client.hasEnabledAdPlatforms,
    enabledPlatforms: client.getEnabledAdPlatforms()
  });
}));

// Update Meta Ads configuration
router.put('/:clientId/ad-integrations/meta', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { 
    pixelId, 
    accessToken, 
    testEventCode, 
    apiVersion,
    enabled,
    adAccountId,
    ownershipType,
    metaBusinessId,
    partnerRequestId,
  } = req.body;

  const updateData = {
    'metaAds.pixelId': pixelId || '',
    'metaAds.accessToken': accessToken || '',
    'metaAds.testEventCode': testEventCode || '',
    ...(apiVersion ? { 'metaAds.apiVersion': apiVersion } : {}),
    'metaAds.enabled': enabled === true,
    'metaAds.lastSync': new Date(),
    'metaAds.status': enabled ? 'active' : 'inactive',
    'metaAds.errorMessage': ''
  };

  if (adAccountId !== undefined) {
    updateData['metaAds.adAccountId'] = String(adAccountId).trim().replace(/^act_/i, '');
  }
  if (ownershipType !== undefined) {
    updateData['metaAds.ownershipType'] = ownershipType === 'client' ? 'client' : 'agency';
  }
  if (metaBusinessId !== undefined) {
    updateData['metaAds.metaBusinessId'] = String(metaBusinessId || '').trim();
  }
  if (partnerRequestId !== undefined) {
    updateData['metaAds.partnerRequestId'] = String(partnerRequestId || '').trim();
  }

  // Validate configuration if enabling
  if (enabled && pixelId && accessToken && accessToken !== SECRET_IS_SET) {
    try {
      const validation = await metaService.validatePixel(pixelId, accessToken);
      if (!validation.valid) {
        updateData['metaAds.status'] = 'error';
        updateData['metaAds.errorMessage'] = validation.error || 'Invalid configuration';
      }
    } catch (error) {
      updateData['metaAds.status'] = 'error';
      updateData['metaAds.errorMessage'] = error.message;
    }
  }

  const client = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { $set: mergeConnections(updateData) },
    { returnDocument: 'after' }
  ).select('metaAds');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  res.json({
    success: true,
    message: 'Meta Ads configuration updated',
    metaAds: maskSecrets(client.toObject({ getters: true }).metaAds)
  });
}));

// Update Google Ads configuration
router.put('/:clientId/ad-integrations/google', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { 
    conversionId,
    apiKey,
    developerToken,
    clientId,
    clientSecret,
    refreshToken,
    customerId,
    conversionActionId,
    enabled 
  } = req.body;

  const updateData = {
    'googleAds.conversionId': conversionId || '',
    'googleAds.apiKey': apiKey || '',
    'googleAds.developerToken': developerToken || '',
    'googleAds.clientId': clientId || '',
    'googleAds.clientSecret': clientSecret || '',
    'googleAds.refreshToken': refreshToken || '',
    'googleAds.customerId': customerId || '',
    'googleAds.conversionActionId': conversionActionId || '',
    'googleAds.enabled': enabled === true,
    'googleAds.lastSync': new Date(),
    'googleAds.status': enabled ? 'active' : 'inactive',
    'googleAds.errorMessage': ''
  };

  // Validate configuration if enabling
  if (enabled && conversionId) {
    try {
      const validation = await googleService.validateConversion(conversionId, apiKey);
      if (!validation.valid) {
        updateData['googleAds.status'] = 'error';
        updateData['googleAds.errorMessage'] = validation.error || 'Invalid configuration';
      }
    } catch (error) {
      updateData['googleAds.status'] = 'error';
      updateData['googleAds.errorMessage'] = error.message;
    }
  }

  const client = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { $set: mergeConnections(updateData) },
    { returnDocument: 'after' }
  ).select('googleAds');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  res.json({
    success: true,
    message: 'Google Ads configuration updated',
    googleAds: maskSecrets(client.toObject({ getters: true }).googleAds)
  });
}));

// Update TikTok Ads configuration (for future expansion)
router.put('/:clientId/ad-integrations/tiktok', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { pixelId, accessToken, enabled } = req.body;

  const updateData = {
    'tiktokAds.pixelId': pixelId || '',
    'tiktokAds.accessToken': accessToken || '',
    'tiktokAds.enabled': enabled === true
  };

  const client = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { $set: mergeConnections(updateData) },
    { returnDocument: 'after' }
  ).select('tiktokAds');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  res.json({
    success: true,
    message: 'TikTok Ads configuration updated',
    tiktokAds: maskSecrets(client.toObject({ getters: true }).tiktokAds)
  });
}));

// Update Pinterest Ads configuration (for future expansion)
router.put('/:clientId/ad-integrations/pinterest', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { adAccountId, accessToken, enabled } = req.body;

  const updateData = {
    'pinterestAds.adAccountId': adAccountId || '',
    'pinterestAds.accessToken': accessToken || '',
    'pinterestAds.enabled': enabled === true
  };

  const client = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { $set: mergeConnections(updateData) },
    { returnDocument: 'after' }
  ).select('pinterestAds');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  res.json({
    success: true,
    message: 'Pinterest Ads configuration updated',
    pinterestAds: maskSecrets(client.toObject({ getters: true }).pinterestAds)
  });
}));

// Update tracking settings
router.put('/:clientId/tracking-settings', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { 
    batchSize,
    retryAttempts,
    retryDelayMs,
    sendAnonymousEvents,
    sendAuthenticatedEvents,
    eventTypes 
  } = req.body;

  // Validate inputs
  if (batchSize && (batchSize < 1 || batchSize > 100)) {
    return res.status(400).json({ error: 'batchSize must be between 1 and 100' });
  }
  
  if (retryAttempts && (retryAttempts < 1 || retryAttempts > 10)) {
    return res.status(400).json({ error: 'retryAttempts must be between 1 and 10' });
  }
  
  if (retryDelayMs && (retryDelayMs < 1000 || retryDelayMs > 60000)) {
    return res.status(400).json({ error: 'retryDelayMs must be between 1000 and 60000' });
  }

  const updateData = {};
  if (batchSize !== undefined) updateData['trackingSettings.batchSize'] = batchSize;
  if (retryAttempts !== undefined) updateData['trackingSettings.retryAttempts'] = retryAttempts;
  if (retryDelayMs !== undefined) updateData['trackingSettings.retryDelayMs'] = retryDelayMs;
  if (sendAnonymousEvents !== undefined) updateData['trackingSettings.sendAnonymousEvents'] = sendAnonymousEvents;
  if (sendAuthenticatedEvents !== undefined) updateData['trackingSettings.sendAuthenticatedEvents'] = sendAuthenticatedEvents;
  if (eventTypes !== undefined) updateData['trackingSettings.eventTypes'] = eventTypes;

  const client = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { $set: mergeConnections(updateData) },
    { returnDocument: 'after' }
  ).select('trackingSettings');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  res.json({
    success: true,
    message: 'Tracking settings updated',
    trackingSettings: client.trackingSettings
  });
}));

// Test Meta connection
router.post('/:clientId/ad-integrations/meta/test', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { pixelId, accessToken } = req.body;
  
  if (!pixelId || !accessToken) {
    return res.status(400).json({ 
      success: false, 
      error: 'pixelId and accessToken are required' 
    });
  }
  
  try {
    const result = await metaService.validatePixel(pixelId, accessToken);
    
    res.json({
      success: result.valid,
      ...result
    });
  } catch (error) {
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
}));

// Test Google connection
router.post('/:clientId/ad-integrations/google/test', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { conversionId, apiKey } = req.body;
  
  if (!conversionId) {
    return res.status(400).json({ 
      success: false, 
      error: 'conversionId is required' 
    });
  }
  
  try {
    const result = await googleService.validateConversion(conversionId, apiKey);
    
    res.json({
      success: result.valid,
      ...result
    });
  } catch (error) {
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
}));

// Get ad integration stats and performance
router.get('/:clientId/ad-integrations/stats', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const client = await Client.findOne({ clientID: req.params.clientId });
  if (!client) return res.status(404).json({ error: 'Client not found' });

  // Get recent event stats (last 7 days)
  const last7Days = new Date();
  last7Days.setDate(last7Days.getDate() - 7);

  const eventStats = await TrackingEvent.aggregate([
    {
      $match: {
        clientID: req.params.clientId,
        timestamp: { $gte: last7Days }
      }
    },
    {
      $group: {
        _id: {
          deliveryStatus: '$deliveryStatus',
          eventType: '$eventType'
        },
        count: { $sum: 1 },
        avgProcessingTime: { 
          $avg: { 
            $cond: [
              { $and: ['$processedAt', '$timestamp'] },
              { $subtract: ['$processedAt', '$timestamp'] },
              null
            ]
          }
        }
      }
    },
    {
      $sort: { '_id.deliveryStatus': 1, '_id.eventType': 1 }
    }
  ]);

  // Get daily breakdown
  const dailyStats = await TrackingEvent.aggregate([
    {
      $match: {
        clientID: req.params.clientId,
        timestamp: { $gte: last7Days }
      }
    },
    {
      $group: {
        _id: {
          date: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp' } },
          platform: '$deliveryStatus'
        },
        count: { $sum: 1 }
      }
    },
    {
      $sort: { '_id.date': -1 }
    }
  ]);

  const platformStats = {
    meta: {
      configured: !!(client.metaAds?.pixelId && client.metaAds?.accessToken),
      enabled: client.metaAds?.enabled || false,
      status: client.metaAds?.status || 'inactive',
      lastSync: client.metaAds?.lastSync,
      errorMessage: client.metaAds?.errorMessage
    },
    google: {
      configured: !!(client.googleAds?.conversionId),
      enabled: client.googleAds?.enabled || false,
      status: client.googleAds?.status || 'inactive',
      lastSync: client.googleAds?.lastSync,
      errorMessage: client.googleAds?.errorMessage
    }
  };

  res.json({
    success: true,
    trackingStats: client.trackingStats,
    platformStats,
    eventStats,
    dailyStats,
    hasEnabledPlatforms: client.hasEnabledAdPlatforms,
    enabledPlatforms: client.getEnabledAdPlatforms()
  });
}));

// Bulk enable/disable ad platforms
router.post('/:clientId/ad-integrations/bulk-update', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { platforms } = req.body; // e.g., { meta: true, google: false }

  const updateData = {};
  const validationErrors = [];
  
  // Get current client to validate before updating
  const client = await Client.findOne({ clientID: req.params.clientId });
  if (!client) return res.status(404).json({ error: 'Client not found' });

  // Process Meta
  if (platforms.meta !== undefined) {
    if (platforms.meta && !client.metaAds?.pixelId) {
      validationErrors.push('Cannot enable Meta Ads: pixelId not configured');
    } else {
      updateData['metaAds.enabled'] = platforms.meta;
      updateData['metaAds.status'] = platforms.meta ? 'active' : 'inactive';
      updateData['metaAds.lastSync'] = new Date();
    }
  }
  
  // Process Google
  if (platforms.google !== undefined) {
    if (platforms.google && !client.googleAds?.conversionId) {
      validationErrors.push('Cannot enable Google Ads: conversionId not configured');
    } else {
      updateData['googleAds.enabled'] = platforms.google;
      updateData['googleAds.status'] = platforms.google ? 'active' : 'inactive';
      updateData['googleAds.lastSync'] = new Date();
    }
  }

  // If there are validation errors, return them
  if (validationErrors.length > 0) {
    return res.status(400).json({
      success: false,
      errors: validationErrors
    });
  }

  // Only update if there are changes
  if (Object.keys(updateData).length === 0) {
    return res.json({
      success: true,
      message: 'No changes to apply',
      metaEnabled: client.metaAds.enabled,
      googleEnabled: client.googleAds.enabled
    });
  }

  const updatedClient = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    { $set: mergeConnections(updateData) },
    { returnDocument: 'after' }
  );

  res.json({
    success: true,
    message: 'Ad platforms updated',
    metaEnabled: updatedClient.metaAds.enabled,
    googleEnabled: updatedClient.googleAds.enabled,
    metaStatus: updatedClient.metaAds.status,
    googleStatus: updatedClient.googleAds.status
  });
}));

// Get event delivery logs for a client
router.get('/:clientId/event-logs', authenticateToken, requireSelfOrAdmin('clientId'), wrapRoute(async (req, res) => {
  const { 
    limit = 100, 
    page = 1,
    status,
    eventType,
    startDate,
    endDate 
  } = req.query;

  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
  const safePage = Math.max(parseInt(page, 10) || 1, 1);
  const skip = (safePage - 1) * safeLimit;
  
  // Build query
  const query = { clientID: req.params.clientId };
  
  if (status) {
    query.deliveryStatus = String(status);
  }
  
  if (eventType) {
    query.eventType = String(eventType);
  }
  
  if (startDate || endDate) {
    query.timestamp = {};
    if (startDate) query.timestamp.$gte = new Date(startDate);
    if (endDate) query.timestamp.$lte = new Date(endDate);
  }

  const [events, total] = await Promise.all([
    TrackingEvent.find(query)
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(safeLimit)
      .select('eventType timestamp deliveryStatus deliveryErrors metadata processedAt'),
    TrackingEvent.countDocuments(query)
  ]);

  res.json({
    success: true,
    events,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit)
    }
  });
}));

// Reset tracking stats for a client
router.post('/:clientId/reset-stats', authenticateToken, wrapRoute(async (req, res) => {
  // Check if user is admin
  // Platform owner session only (a storefront token of the admin client must not pass).
  if (!req.teamSession || !req.teamSession.platformAdmin) {
    return res.status(403).json({ error: 'Only admins can reset stats' });
  }

  const client = await Client.findOneAndUpdate(
    { clientID: req.params.clientId },
    {
      $set: {
        'trackingStats.eventsSent': 0,
        'trackingStats.eventsFailed': 0,
        'trackingStats.lastEventSent': null
      }
    },
    { returnDocument: 'after' }
  ).select('trackingStats');

  if (!client) return res.status(404).json({ error: 'Client not found' });

  res.json({
    success: true,
    message: 'Tracking stats reset successfully',
    trackingStats: client.trackingStats
  });
}));

module.exports = router;