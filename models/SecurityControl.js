const mongoose = require('mongoose');

/**
 * Emergency revocation state. key 'global' or 'client:<clientID>'.
 * A token issued (iat) before sessionsNotBefore / storefrontNotBefore is refused.
 */
const securityControlSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, maxlength: 100 },
    sessionsNotBefore: { type: Date, default: null },
    storefrontNotBefore: { type: Date, default: null },
    updatedBy: { type: String, default: '' },
    updatedAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

module.exports =
  mongoose.models.SecurityControl || mongoose.model('SecurityControl', securityControlSchema);
