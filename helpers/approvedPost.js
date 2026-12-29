const crypto = require('crypto');
const sharp = require('sharp');

/**
 * Rules for a post that was approved outside the dashboard.
 *
 * The approval is a hash of exactly what was on the screen: platforms, time, pictures and
 * caption. The server works the same hash out from the bytes it received and refuses the post
 * when they differ, so nothing can change between the approval and Meta.
 */
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_CAPTION = 2200; // Instagram's limit
const MIN_LEAD_MS = 2 * 60 * 1000; // always some time left to cancel
const MAX_LEAD_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_LATE_MS = 60 * 60 * 1000; // server was down at the time: don't post hours later
const MAX_PER_DAY = 10;
const APPROVAL_ID = /^[A-Za-z0-9_-]{16,64}$/;
const WHEN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const PLATFORMS = ['facebook', 'instagram'];

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Deskmate makes the same text: app/plugins/marketing/publish.py, approval_hash(). */
function approvalHash({ destinations, scheduledFor, imageHashes, caption }) {
  return sha256(['v1', [...destinations].sort().join(','), scheduledFor, imageHashes.join(','), caption].join('\n'));
}

/** null when fine, else what is wrong with the pictures (Instagram takes JPEG, 4:5 to 1.91:1). */
async function imageProblem(files) {
  if (!files.length || files.length > MAX_IMAGES) return `Send 1 to ${MAX_IMAGES} pictures.`;
  for (const [i, file] of files.entries()) {
    let meta;
    try {
      meta = await sharp(file.buffer).metadata();
    } catch {
      return `Picture ${i + 1} is not a picture.`;
    }
    if (meta.format !== 'jpeg') return `Picture ${i + 1} must be a JPEG.`;
    const ratio = meta.width / meta.height;
    if (ratio < 0.79 || ratio > 1.92) {
      return `Picture ${i + 1} is ${meta.width}x${meta.height}. A post needs a shape between 4:5 and 1.91:1.`;
    }
  }
  return null;
}

/** The post fields of a request, checked. @returns {{ error: string } | { post: object }} */
function readPost(body = {}, files = []) {
  const destinations = [...new Set(String(body.destinations || '').split(',').map((d) => d.trim()).filter(Boolean))].sort();
  const scheduledFor = String(body.scheduledFor || '');
  // Multipart senders may turn \n into \r\n on the way.
  const caption = typeof body.caption === 'string' ? body.caption.replace(/\r\n?/g, '\n') : '';
  if (!destinations.length || destinations.some((d) => !PLATFORMS.includes(d))) {
    return { error: 'destinations must be facebook, instagram or both.' };
  }
  if (!WHEN.test(scheduledFor) || Number.isNaN(new Date(scheduledFor).getTime())) {
    return { error: 'scheduledFor must look like 2026-12-16T07:30:00Z.' };
  }
  if (!caption.trim() || caption.length > MAX_CAPTION) return { error: `The caption must have 1 to ${MAX_CAPTION} characters.` };
  const hash = approvalHash({ destinations, scheduledFor, imageHashes: files.map((f) => sha256(f.buffer)), caption });
  if (hash !== String(body.approvedHash || '')) {
    return { error: 'What arrived is not exactly what was approved. Nothing was scheduled.' };
  }
  return { post: { destinations, scheduledFor, when: new Date(scheduledFor), caption, hash } };
}

const NO_ANSWER = /time(d)?[ -]?out|ETIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|socket hang up|network error/i;

/** A lost connection says nothing about whether Meta published it. */
const mayHaveGoneOut = (message) => NO_ANSWER.test(String(message || ''));

/** What the approver may see: the real outcome per platform, with a link where there is one. */
function approvedPostView(post) {
  const results = post.results || {};
  const errors = Array.isArray(results.errors) ? results.errors : [];
  const platforms = {};
  for (const name of post.destinations || []) {
    const done = results[name];
    const failed = errors.find((e) => e.platform === name);
    platforms[name] = {
      ok: !!done,
      link: !done
        ? ''
        : name === 'facebook'
          ? `https://www.facebook.com/${encodeURIComponent(done.postId || '')}`
          : done.instagramUsername
            ? `https://www.instagram.com/${encodeURIComponent(done.instagramUsername)}/`
            : '',
      error: done ? '' : String(failed?.message || (post.status === 'failed' ? post.lastError : '') || '').slice(0, 400),
    };
  }
  return {
    approvalId: post.approvalId,
    status: post.status,
    destinations: post.destinations,
    scheduledFor: post.scheduledFor,
    publishedAt: post.publishedAt || null,
    outcomeUnknown: !!post.outcomeUnknown,
    error: String(post.lastError || '').slice(0, 800),
    platforms,
  };
}

module.exports = {
  APPROVAL_ID,
  MAX_CAPTION,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_LATE_MS,
  MAX_LEAD_MS,
  MAX_PER_DAY,
  MIN_LEAD_MS,
  approvalHash,
  approvedPostView,
  imageProblem,
  mayHaveGoneOut,
  readPost,
  sha256,
};
