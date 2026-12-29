/**
 * What a request body may change on a record the caller already owns.
 *
 * A body goes into `$set`, so a key like "clientId" would move the record to another shop and
 * "subscription.status" would reach inside a locked field. Both are dropped here, quietly:
 * forms that send the whole record back keep working.
 */
const { SECRET_IS_SET, CONNECTION_GROUPS } = require('./publicClientPayload');

const ALWAYS_LOCKED = ['_id', 'id', '__v', 'clientID', 'clientId', 'client_id', 'createdBy', 'createdAt'];

function ownedUpdate(body, locked = []) {
  const blocked = new Set([...ALWAYS_LOCKED, ...locked]);
  const out = {};
  for (const [key, value] of Object.entries(body && typeof body === 'object' ? body : {})) {
    if (key.startsWith('$') || blocked.has(key.split('.')[0])) continue;
    out[key] = value;
  }
  return out;
}

const isPlainObject = (value) => Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;

/**
 * Turns `{ metaAds: { pixelId } }` into `{ 'metaAds.pixelId': … }`, so saving a form that shows three
 * fields of a connection leaves the other fields (page, tokens, campaigns) alone. A secret that comes
 * back as '[set]' was never typed again, so it is left alone too.
 */
function mergeConnections(updates) {
  const out = {};
  const put = (path, value) => {
    if (value === SECRET_IS_SET) return;
    if (CONNECTION_GROUPS.includes(path.split('.')[0]) && isPlainObject(value)) {
      for (const [key, inner] of Object.entries(value)) {
        if (!key.startsWith('$')) put(`${path}.${key}`, inner);
      }
      return;
    }
    out[path] = value;
  };
  for (const [key, value] of Object.entries(updates)) put(key, value);
  return out;
}

module.exports = { ownedUpdate, mergeConnections };
