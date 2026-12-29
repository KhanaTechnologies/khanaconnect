/** Report keys for Deskmate, one client each. Platform admin only, used by /public/admin/report-key.html. */
const express = require('express');
const mongoose = require('mongoose');
const Client = require('../models/client');
const ReportKey = require('../models/ReportKey');
const { requireAdmin } = require('../middleware/requireAdmin');
const { wrapRoute } = require('../helpers/failureEmail');
const { createReportKey, reportKeyView } = require('../helpers/reportKey');

const router = express.Router();
router.use(requireAdmin);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/** The clients a key can be made for, and the keys there are. */
router.get('/', wrapRoute(async (_req, res) => {
  const [clients, rows] = await Promise.all([
    Client.find({ clientID: { $not: /^temp_/i } }).select('clientID companyName').sort({ companyName: 1 }).limit(500).lean(),
    ReportKey.find({}).sort({ createdAt: -1 }).limit(200).lean(),
  ]);
  const names = new Map(clients.map((c) => [c.clientID, c.companyName || c.clientID]));
  res.json({
    ok: true,
    data: {
      clients: [...names].map(([clientId, companyName]) => ({ clientId, companyName })),
      keys: rows.map((k) => reportKeyView(k, names.get(k.client_id))),
    },
  });
}));

router.post('/', wrapRoute(async (req, res) => {
  const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
  const client = clientId ? await Client.findOne({ clientID: clientId }).select('clientID companyName').lean() : null;
  if (!client) return res.status(404).json({ ok: false, message: 'Choose one of the clients.' });
  const { raw, doc } = await createReportKey({
    clientId: client.clientID,
    createdBy: req.user.memberId || req.user.loginType || '',
  });
  // "token" is a field name the error emails always blank out (helpers/failureEmail.js).
  return res.status(201).json({ ok: true, data: { ...reportKeyView(doc, client.companyName), token: raw } });
}));

router.delete('/:id', wrapRoute(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ ok: false, message: 'No such key' });
  const row = await ReportKey.findOneAndUpdate(
    { _id: req.params.id },
    { $set: { revokedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean();
  if (!row) return res.status(404).json({ ok: false, message: 'No such key' });
  return res.json({ ok: true, data: reportKeyView(row) });
}));

module.exports = router;
