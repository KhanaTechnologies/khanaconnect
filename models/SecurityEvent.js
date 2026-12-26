const mongoose = require('mongoose');

/**
 * One security-relevant thing that happened (failed login, role change, emergency control...).
 * Never holds passwords, tokens, emails, phone numbers, names or message text: helpers/securityEvents.js
 * strips those before saving. Kept for 90 days.
 */
const securityEventSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    type: { type: String, required: true, maxlength: 64 },
    severity: { type: String, enum: ['info', 'warn', 'high'], default: 'info' },
    clientID: { type: String, default: null, maxlength: 80 },
    actor: { type: String, default: 'anonymous', maxlength: 80 },
    ipPrefix: { type: String, default: '', maxlength: 64 },
    ipHash: { type: String, default: '', maxlength: 32 },
    route: { type: String, default: '', maxlength: 160 },
    status: { type: Number, default: null },
    detail: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { versionKey: false, minimize: true }
);

securityEventSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });
securityEventSchema.index({ type: 1, at: -1 });
securityEventSchema.index({ actor: 1, clientID: 1, ipPrefix: 1, at: -1 });

module.exports =
  mongoose.models.SecurityEvent || mongoose.model('SecurityEvent', securityEventSchema);
