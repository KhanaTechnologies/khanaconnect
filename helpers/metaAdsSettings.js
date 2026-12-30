const { decrypt } = require('./encryption');

const ENCRYPTED_FIELDS = ['pixelId', 'accessToken', 'testEventCode'];

/**
 * The client as a plain object, with its Meta settings readable.
 * Some records were encrypted twice, or come back without the getter: decrypt what still looks encrypted.
 */
function clientWithMetaSettings(clientDoc) {
  const client = clientDoc.toObject({ getters: true });
  if (!client.metaAds) return client;

  client.metaAds = { ...client.metaAds };
  for (const field of ENCRYPTED_FIELDS) {
    const value = client.metaAds[field];
    if (typeof value !== 'string' || !value.includes(':')) continue;
    try {
      client.metaAds[field] = decrypt(value);
    } catch (err) {
      console.error(`[meta] could not decrypt ${field} for ${client.clientID}:`, err.message);
    }
  }
  return client;
}

module.exports = { clientWithMetaSettings };
