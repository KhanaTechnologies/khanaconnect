const mongoose = require('mongoose');

/**
 * A key Deskmate (Khana's desktop assistant) uses to read one client's monthly totals.
 * Only the hash is stored. It opens GET /client-report and nothing else (helpers/reportKey.js).
 */
const reportKeySchema = new mongoose.Schema(
  {
    client_id: { type: String, required: true, index: true },
    keyHash: { type: String, required: true, unique: true },
    last4: { type: String, default: '' },
    createdBy: { type: String, default: '' },
    expiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model('ReportKey', reportKeySchema);
