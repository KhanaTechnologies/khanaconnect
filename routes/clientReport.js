/** One client's monthly totals for Deskmate, read with that client's report key (helpers/reportKey.js). */
const express = require('express');
const { wrapRoute } = require('../helpers/failureEmail');
const { requireReportKey } = require('../helpers/reportKey');
const { getClientReport, monthRange } = require('../services/clientReportService');

const router = express.Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.use(requireReportKey);

router.get('/', wrapRoute(async (req, res) => {
  const range = monthRange(req.query.month);
  if (!range) {
    return res.status(400).json({ ok: false, code: 'bad_month', message: 'Give month as 2026-12: this month or one of the 13 before it.' });
  }
  const report = await getClientReport(req.report.clientId, range);
  return res.json({ ok: true, data: { client: req.report.companyName, ...report } });
}));

module.exports = router;
