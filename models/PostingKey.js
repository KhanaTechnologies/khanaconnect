const mongoose = require('mongoose');

/**
 * A key Deskmate (Khana's desktop assistant) uses to schedule posts that were approved there.
 * Only the hash is stored. It opens /approved-posts and nothing else (helpers/postingKey.js).
 */
const postingKeySchema = new mongoose.Schema(
  {
    client_id: { type: String, required: true, index: true },
    name: { type: String, default: 'Deskmate', maxlength: 60 },
    keyHash: { type: String, required: true, unique: true },
    last4: { type: String, default: '' },
    createdBy: { type: String, default: '' },
    expiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('PostingKey', postingKeySchema);
