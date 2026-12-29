/** Posting keys for Deskmate. Platform admin only, used by /public/admin/posting-key.html. */
const express = require('express');
const mongoose = require('mongoose');
const PostingKey = require('../models/PostingKey');
const { requireAdmin } = require('../middleware/requireAdmin');
const { wrapRoute } = require('../helpers/failureEmail');
const { createPostingKey, postingKeyView } = require('../helpers/postingKey');

const router = express.Router();
router.use(requireAdmin);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/', wrapRoute(async (req, res) => {
  const rows = await PostingKey.find({ client_id: req.adminClient.clientID }).sort({ createdAt: -1 }).limit(20).lean();
  res.json({ ok: true, data: rows.map(postingKeyView) });
}));

router.post('/', wrapRoute(async (req, res) => {
  const { raw, doc } = await createPostingKey({
    clientId: req.adminClient.clientID,
    name: req.body?.name,
    createdBy: req.user.memberId || req.user.loginType || '',
  });
  // "token" is a field name the error emails always blank out (helpers/failureEmail.js).
  res.status(201).json({ ok: true, data: { ...postingKeyView(doc), token: raw } });
}));

router.delete('/:id', wrapRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ ok: false, message: 'No such key' });
  const row = await PostingKey.findOneAndUpdate(
    { _id: req.params.id, client_id: req.adminClient.clientID },
    { $set: { revokedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean();
  if (!row) return res.status(404).json({ ok: false, message: 'No such key' });
  return res.json({ ok: true, data: postingKeyView(row) });
}));

module.exports = router;
