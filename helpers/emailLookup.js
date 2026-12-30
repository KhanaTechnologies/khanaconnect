/**
 * Find a person by email without reading everybody.
 *
 * Emails are stored encrypted with a random IV, so the database can't search them. Next to each
 * one we keep `emailHash`: a keyed fingerprint (HMAC) of the lowercase address. The same address
 * always gives the same fingerprint, and without ENCRYPTION_KEY it says nothing about the address.
 *
 * Records from before this change get their fingerprint the first time somebody of that shop is
 * looked up. After a change of ENCRYPTION_KEY, unset `emailHash` once and it fills itself again.
 */
const crypto = require('crypto');
const { decrypt } = require('./encryption');

const KEY = crypto
  .createHmac('sha256', Buffer.from(process.env.ENCRYPTION_KEY, 'hex'))
  .update('khanaconnect email lookup v1')
  .digest();

const clean = (email) => String(email || '').trim().toLowerCase();

function emailFingerprint(email) {
  const text = clean(email);
  return text ? crypto.createHmac('sha256', KEY).update(text).digest('hex') : '';
}

/** From the stored (encrypted) value. Never empty, so an unreadable record isn't tried again each time. */
function fingerprintOfStored(value) {
  try {
    return emailFingerprint(decrypt(value)) || 'none';
  } catch (_err) {
    return 'unreadable';
  }
}

/** Keeps `emailHash` right on every save and update. Apply after the schema's own toJSON / toObject options. */
function emailLookupPlugin(schema, { path }) {
  schema.add({ emailHash: { type: String, select: false } });
  schema.index({ clientID: 1, emailHash: 1 });
  schema.set('emailLookupPath', path);

  schema.pre('save', function stampEmailHash() {
    if (this.isNew || this.isModified(path)) this.emailHash = emailFingerprint(this.get(path)) || 'none';
  });

  schema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], function stampEmailHashOnUpdate() {
    const update = this.getUpdate() || {};
    const value = update.$set && path in update.$set ? update.$set[path] : update[path];
    if (value !== undefined) this.set('emailHash', fingerprintOfStored(value));
  });

  // Internal: it never belongs in an answer.
  for (const kind of ['toJSON', 'toObject']) {
    const options = schema.get(kind) || {};
    const inner = options.transform;
    schema.set(kind, {
      ...options,
      transform(doc, ret, opts) {
        const out = typeof inner === 'function' ? inner(doc, ret, opts) || ret : ret;
        delete out.emailHash;
        return out;
      },
    });
  }
}

const filling = new Map(); // `${model}|${clientID}` -> the fill that is running
const filled = new Set(); // shops this process has already filled

/** Give this shop's older records their fingerprint. Resolves to how many there were. */
function fillMissing(Model, clientID) {
  const key = `${Model.modelName}|${clientID}`;
  if (filling.has(key)) return filling.get(key);

  const path = Model.schema.get('emailLookupPath');
  const work = (async () => {
    const rows = await Model.find({ clientID, emailHash: null }).select(`_id ${path}`).lean();
    if (rows.length) {
      // Straight to the collection: no setters, and updatedAt stays as it was.
      await Model.collection.bulkWrite(
        rows.map((row) => ({
          updateOne: {
            // Only while the email is still the one we read.
            filter: { _id: row._id, [path]: row[path] === undefined ? null : row[path] },
            update: { $set: { emailHash: fingerprintOfStored(row[path]) } },
          },
        })),
        { ordered: false }
      );
    }
    filled.add(key);
    return rows.length;
  })().finally(() => filling.delete(key));

  filling.set(key, work);
  return work;
}

/**
 * @param {object} [options]
 * @param {string} [options.select] extra fields, e.g. '+passwordHash'
 * @param {*} [options.exceptId] leave this record out (is the address taken by somebody else?)
 */
async function findByEmail(Model, clientID, email, { select, exceptId } = {}) {
  const emailHash = emailFingerprint(email);
  if (!emailHash || !clientID) return null;

  const path = Model.schema.get('emailLookupPath');
  const read = () => {
    const query = Model.findOne({ clientID, emailHash, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).sort({ _id: 1 });
    return select ? query.select(select) : query;
  };

  if (!filled.has(`${Model.modelName}|${clientID}`)) await fillMissing(Model, clientID);

  const person = await read();
  if (person) {
    if (clean(person[path]) === clean(email)) return person;
    // The address was changed by an older version of the server: make its fingerprint again.
    await Model.collection.updateOne({ _id: person._id }, { $unset: { emailHash: '' } });
  }
  if (!(await fillMissing(Model, clientID))) return null;
  const again = await read();
  return again && clean(again[path]) === clean(email) ? again : null;
}

module.exports = { emailFingerprint, emailLookupPlugin, findByEmail, fillMissing };
