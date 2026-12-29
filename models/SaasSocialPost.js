const mongoose = require('mongoose');

const saasSocialPostSchema = new mongoose.Schema(
  {
    client_id: { type: String, required: true, index: true },
    destinations: {
      type: [String],
      default: ['instagram'],
    },
    mediaType: {
      type: String,
      enum: ['IMAGE', 'CAROUSEL', 'VIDEO', 'REELS', 'TEXT'],
      default: 'IMAGE',
    },
    caption: { type: String, default: '' },
    imageUrls: { type: [String], default: [] },
    videoUrl: { type: String, default: '' },
    status: {
      type: String,
      enum: ['draft', 'scheduled', 'publishing', 'published', 'partial', 'failed', 'cancelled'],
      default: 'draft',
      index: true,
    },
    scheduledFor: { type: Date, default: null, index: true },
    publishedAt: { type: Date, default: null },
    agendaJobId: { type: String, default: '' },
    results: { type: mongoose.Schema.Types.Mixed, default: null },
    lastError: { type: String, default: '' },
    // Posts approved in Deskmate (routes/approvedPosts.js). Unset on dashboard posts.
    approvalId: { type: String, default: undefined },
    approvedHash: { type: String, default: undefined },
    postingKeyId: { type: String, default: undefined },
    uploadLeaseUntil: { type: Date, default: undefined },
    /** The connection broke while publishing: it may or may not be on Facebook / Instagram. */
    outcomeUnknown: { type: Boolean, default: undefined },
  },
  { timestamps: true }
);

saasSocialPostSchema.index({ client_id: 1, status: 1, scheduledFor: 1 });
// One approval, one post.
saasSocialPostSchema.index(
  { client_id: 1, approvalId: 1 },
  { unique: true, partialFilterExpression: { approvalId: { $type: 'string' } } }
);

module.exports = mongoose.model('SaasSocialPost', saasSocialPostSchema);
