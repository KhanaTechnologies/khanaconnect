const mongoose = require('mongoose');

/**
 * Read-only key for the security feed (Deskmate). Only the sha256 of the key is stored;
 * the raw key is shown once when it is made. Revoked keys stay for the record.
 */
const securityFeedKeySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 60 },
    keyHash: { type: String, required: true, unique: true },
    keyHint: { type: String, default: '' },
    createdBy: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: String, default: '' },
  },
  { versionKey: false }
);

module.exports =
  mongoose.models.SecurityFeedKey || mongoose.model('SecurityFeedKey', securityFeedKeySchema);
