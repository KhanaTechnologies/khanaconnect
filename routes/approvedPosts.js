/**
 * Posts approved in Deskmate, scheduled to Facebook / Instagram.
 *
 * One approval is one post: the approval id is unique per client, a repeat of the same request
 * (lost connection, power cut) returns the same post, and a different post under the same id is
 * refused. Failed posts are not retried by the server: a person looks and approves again.
 */
const express = require('express');
const multer = require('multer');
const { FIELD_NAME_LIMITS } = require('../helpers/uploadLimits');
const crypto = require('crypto');
const SaasSocialPost = require('../models/SaasSocialPost');
const { wrapRoute } = require('../helpers/failureEmail');
const { requirePostingKey } = require('../helpers/postingKey');
const { uploadPublicAsset } = require('../helpers/publicAssetUpload');
const { getAgenda, isAgendaReady, isSchedulerDisabled, cancelJobs, JOB_NAMES } = require('../config/agenda');
const rules = require('../helpers/approvedPost');

const router = express.Router();
const UPLOAD_LEASE_MS = 3 * 60 * 1000;

const pictures = multer({
  storage: multer.memoryStorage(),
  limits: { ...FIELD_NAME_LIMITS, files: rules.MAX_IMAGES, fileSize: rules.MAX_IMAGE_BYTES, fields: 10, fieldSize: 20 * 1024 },
}).array('images', rules.MAX_IMAGES);

function readPictures(req, res, next) {
  pictures(req, res, (err) => {
    if (err) return res.status(400).json({ ok: false, code: 'bad_pictures', message: err.message });
    return next();
  });
}

const no = (res, status, code, message, extra = {}) => res.status(status).json({ ok: false, code, message, ...extra });
const mine = (req, approvalId) => ({ client_id: req.posting.clientId, approvalId });

function connectedAccounts(client) {
  const meta = client.metaAds || {};
  return {
    facebook: meta.pageId ? { name: meta.pageName || 'Facebook Page' } : null,
    instagram: meta.instagramUserId ? { name: meta.instagramUsername ? `@${meta.instagramUsername}` : 'Instagram' } : null,
  };
}

async function queueJob(post) {
  const job = getAgenda().create(JOB_NAMES.SOCIAL_POST, {
    clientId: post.client_id,
    postId: String(post._id),
    _attempt: 2, // the runner's last attempt: an approved post is never sent again by itself
  });
  job.schedule(new Date(post.scheduledFor));
  await job.save();
  await SaasSocialPost.updateOne({ _id: post._id }, { $set: { agendaJobId: String(job.attrs._id) } });
}

router.use(requirePostingKey);

/** Which accounts a post would go to. Reads the database only; Meta is not called. */
router.get('/account', wrapRoute(async (req, res) => {
  res.json({
    ok: true,
    data: {
      business: req.posting.client.companyName || req.posting.clientId,
      accounts: connectedAccounts(req.posting.client),
      ready: isAgendaReady() && !isSchedulerDisabled(),
    },
  });
}));

router.post('/', readPictures, wrapRoute(async (req, res) => {
  const approvalId = String(req.headers['idempotency-key'] || '').trim();
  if (!rules.APPROVAL_ID.test(approvalId)) return no(res, 400, 'bad_id', 'Idempotency-Key is missing or malformed.');
  const files = Array.isArray(req.files) ? req.files : [];
  const { post: asked, error } = rules.readPost(req.body, files);
  if (error) return no(res, 400, 'bad_post', error);

  let post = await SaasSocialPost.findOne(mine(req, approvalId)).lean();
  if (post && post.approvedHash !== asked.hash && post.status !== 'cancelled') {
    return no(res, 409, 'other_post', 'This approval was already used for a different post.');
  }
  if (post && post.status !== 'draft') {
    if (post.status === 'scheduled' && !post.agendaJobId && asked.when.getTime() > Date.now()) await queueJob(post);
    return res.json({ ok: true, data: rules.approvedPostView(post) });
  }

  const lead = asked.when.getTime() - Date.now();
  // A repeat of a half-finished request may be closer to its time than a new one.
  if (lead < (post ? 20 * 1000 : rules.MIN_LEAD_MS)) {
    return no(res, 400, 'too_late', 'That time is too close or has passed. Choose a new time and approve it again.');
  }
  if (lead > rules.MAX_LEAD_MS) return no(res, 400, 'too_far', 'Choose a time within the next 60 days.');
  const accounts = connectedAccounts(req.posting.client);
  const missing = asked.destinations.filter((d) => !accounts[d]);
  if (missing.length) return no(res, 400, 'not_connected', `Not connected in the dashboard: ${missing.join(', ')}.`);
  const bad = await rules.imageProblem(files);
  if (bad) return no(res, 400, 'bad_pictures', bad);
  if (isSchedulerDisabled() || !isAgendaReady()) {
    return no(res, 503, 'scheduler_off', 'The job scheduler is not running on the server.', { retryable: true });
  }

  if (!post) {
    const today = await SaasSocialPost.countDocuments({
      client_id: req.posting.clientId,
      approvedHash: { $gt: '' },
      createdAt: { $gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    });
    if (today >= rules.MAX_PER_DAY) return no(res, 429, 'too_many', `At most ${rules.MAX_PER_DAY} approved posts a day.`);
    try {
      post = await SaasSocialPost.create({
        ...mine(req, approvalId),
        approvedHash: asked.hash,
        postingKeyId: req.posting.keyId,
        destinations: asked.destinations,
        mediaType: files.length > 1 ? 'CAROUSEL' : 'IMAGE',
        caption: asked.caption,
        status: 'draft',
        scheduledFor: asked.when,
      });
    } catch (err) {
      if (err?.code === 11000) return no(res, 409, 'in_progress', 'This approval is already being handled.', { retryable: true });
      throw err;
    }
  }

  // One request at a time uploads; a crashed one frees the post after three minutes.
  const now = Date.now();
  const claimed = await SaasSocialPost.findOneAndUpdate(
    { _id: post._id, status: 'draft', $or: [{ uploadLeaseUntil: null }, { uploadLeaseUntil: { $lt: new Date(now) } }] },
    { $set: { uploadLeaseUntil: new Date(now + UPLOAD_LEASE_MS) } },
    { returnDocument: 'after' }
  ).lean();
  if (!claimed) return no(res, 409, 'in_progress', 'This approval is already being handled.', { retryable: true });

  const imageUrls = [];
  try {
    for (const file of files) {
      const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.jpg`;
      const asset = await uploadPublicAsset(file.buffer, `public/uploads/instagram/${req.posting.clientId}/${name}`, req, {
        resourceType: 'image',
      });
      imageUrls.push(asset.url);
    }
  } catch (err) {
    console.error('[approved posts] picture upload failed:', err.message);
    await SaasSocialPost.updateOne({ _id: post._id }, { $set: { uploadLeaseUntil: null } });
    return no(res, 502, 'upload_failed', 'The pictures could not be uploaded. Nothing was scheduled.', { retryable: true });
  }

  // Only a post that is still a draft becomes scheduled: a cancel during the upload wins.
  const scheduled = await SaasSocialPost.findOneAndUpdate(
    { _id: post._id, status: 'draft' },
    { $set: { status: 'scheduled', imageUrls, uploadLeaseUntil: null } },
    { returnDocument: 'after' }
  ).lean();
  if (!scheduled) {
    const current = await SaasSocialPost.findById(post._id).lean();
    return res.json({ ok: true, data: rules.approvedPostView(current) });
  }
  try {
    await queueJob(scheduled);
  } catch (err) {
    console.error('[approved posts] could not queue:', err.message);
    await SaasSocialPost.updateOne({ _id: post._id, status: 'scheduled' }, { $set: { status: 'draft' } });
    return no(res, 503, 'scheduler_off', 'The post could not be scheduled. Nothing will go out.', { retryable: true });
  }
  return res.status(201).json({ ok: true, data: rules.approvedPostView(scheduled) });
}));

router.param('approvalId', (req, res, next, value) =>
  rules.APPROVAL_ID.test(value) ? next() : no(res, 404, 'not_found', 'No such post.')
);

router.get('/:approvalId', wrapRoute(async (req, res) => {
  const post = await SaasSocialPost.findOne(mine(req, req.params.approvalId)).lean();
  if (!post) return no(res, 404, 'not_found', 'No such post.');
  return res.json({ ok: true, data: rules.approvedPostView(post) });
}));

router.post('/:approvalId/cancel', wrapRoute(async (req, res) => {
  const key = mine(req, req.params.approvalId);
  const open = { ...key, status: { $in: ['draft', 'scheduled'] } };
  const close = { $set: { status: 'cancelled', agendaJobId: '' } };
  let post = await SaasSocialPost.findOneAndUpdate(open, close, { returnDocument: 'after' }).lean();
  if (!post) {
    post = await SaasSocialPost.findOne(key).lean();
    if (!post) {
      // Never arrived, or still on its way: keep the id as cancelled so it can't be scheduled later.
      try {
        post = (await SaasSocialPost.create({ ...key, destinations: [], status: 'cancelled' })).toObject();
      } catch (err) {
        if (err?.code !== 11000) throw err;
        post = (await SaasSocialPost.findOneAndUpdate(open, close, { returnDocument: 'after' }).lean()) || (await SaasSocialPost.findOne(key).lean());
      }
    }
  }
  if (post.status !== 'cancelled') {
    return no(res, 409, 'too_late', 'It is already going out or has gone out.', { data: rules.approvedPostView(post) });
  }
  try {
    if (isAgendaReady()) await cancelJobs(JOB_NAMES.SOCIAL_POST, { postId: String(post._id) });
  } catch (err) {
    console.warn('[approved posts] job not removed (it will skip the cancelled post):', err.message);
  }
  return res.json({ ok: true, data: rules.approvedPostView(post) });
}));

module.exports = router;
