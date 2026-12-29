const { publicWhatsappPayload } = require('./whatsappLink');

/** Fields safe to expose without authentication. */
function publicClientPayload(client) {
  if (!client) return null;
  const obj = client.toObject ? client.toObject({ getters: true }) : { ...client };
  const whatsapp = publicWhatsappPayload(obj.whatsapp);
  return {
    clientID: obj.clientID,
    companyName: obj.companyName,
    return_url: obj.return_url || '',
    cancel_url: obj.cancel_url || '',
    whatsapp,
    whatsappChatUrl: whatsapp.chatUrl,
  };
}

/**
 * Who may see the PayFast passphrase in a client payload.
 *  - organisation owner (team session) or the platform owner: yes (settings view)
 *  - storefront API token: only while PAYFAST_LEGACY_STOREFRONT_PASSPHRASE is not 'false',
 *    so storefronts that still sign in the browser keep working until they move to
 *    POST /payments/payfast/checkout. Set it to 'false' once every storefront has moved.
 *  - shopper / B2B buyer / purpose tokens, other team roles: never
 * @returns {{ include: boolean, legacy: boolean }}
 */
function payfastPassphraseAccess(session, env = process.env) {
  if (!session) return { include: false, legacy: false };
  if (session.platformAdmin) return { include: true, legacy: false };
  if (session.member && session.orgRole === 'owner') return { include: true, legacy: false };
  if (session.isApiToken && String(env.PAYFAST_LEGACY_STOREFRONT_PASSPHRASE || '').toLowerCase() !== 'false') {
    return { include: true, legacy: true };
  }
  return { include: false, legacy: false };
}

/** Shown instead of a stored secret. A form that sends it back means "keep what is there". */
const SECRET_IS_SET = '[set]';
/** Connections to other companies: each holds ids that may be shown and tokens that may not. */
const CONNECTION_GROUPS = ['metaAds', 'googleAds', 'tiktokAds', 'pinterestAds', 'analyticsConfig'];
const SECRET_NAME = /(token|secret|apikey|password)$/i;

/** Copy of a settings object with every token, key and secret replaced by '[set]' or ''. */
function maskSecrets(value) {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      SECRET_NAME.test(key) ? (inner ? SECRET_IS_SET : '') : maskSecrets(inner),
    ])
  );
}

/**
 * Strip credentials that must never leave the API.
 * PayFast merchant_key stays (it is posted to PayFast in the open checkout form anyway).
 * The PayFast passphrase signs checkouts, so it is removed unless the caller passes
 * { includePayfastPassphrase: true } (owner settings view; see payfastPassphraseAccess).
 * Ad tokens / mailbox password are masked (use dedicated update endpoints to set).
 */
function stripClientSecrets(clientObj, options = {}) {
  if (!clientObj || typeof clientObj !== 'object') return clientObj;
  const out = { ...clientObj };
  delete out.password;
  delete out.token;
  delete out.sessionToken;
  delete out.businessEmailPassword;
  if (!options.includePayfastPassphrase) delete out.passphrase;

  for (const group of CONNECTION_GROUPS) {
    if (out[group]) out[group] = maskSecrets(out[group]);
  }

  return out;
}

module.exports = {
  publicClientPayload,
  stripClientSecrets,
  payfastPassphraseAccess,
  maskSecrets,
  SECRET_IS_SET,
  CONNECTION_GROUPS,
};
