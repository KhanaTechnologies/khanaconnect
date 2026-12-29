const BillingService = require('../../services/saas/BillingService');
const SaasUsageEvent = require('../../models/SaasUsageEvent');

/**
 * Voided (e.g. Meta reported the WhatsApp message as failed): it must not cost anything.
 * Gives the credits back if they were already taken; refundUsage never refunds twice.
 */
async function closeVoidedUsage(clientId, sourceRef) {
  const event = await SaasUsageEvent.findOneAndUpdate(
    { client_id: clientId, source_ref: sourceRef },
    { $set: { status: 'processed', 'metadata.billedCredits': 0 } }
  ).lean();
  await BillingService.refundUsage({ clientId, sourceRef, reason: event?.metadata?.voidReason });
  return { billedCredits: 0, voided: true };
}

async function processSaasUsageBilling({
  clientId,
  service,
  messageType,
  units,
  sourceRef,
  metadata,
}) {
  if (!clientId || !service || !sourceRef) {
    throw new Error('Invalid billing job payload');
  }

  const event = await SaasUsageEvent.findOne({ client_id: clientId, source_ref: sourceRef })
    .select('metadata')
    .lean();
  if (event?.metadata?.voided) return closeVoidedUsage(clientId, sourceRef);

  const result = await BillingService.chargeUsage({
    clientId,
    service,
    messageType,
    units,
    sourceRef,
    metadata,
  });

  const saved = await SaasUsageEvent.updateOne(
    { client_id: clientId, source_ref: sourceRef, 'metadata.voided': { $ne: true } },
    {
      $set: {
        status: 'processed',
        metadata: { ...(metadata || {}), billedCredits: result.deductedCredits },
      },
    }
  );

  // Voided while the charge was being made.
  if (event && !saved.matchedCount) return closeVoidedUsage(clientId, sourceRef);

  return { billedCredits: result.deductedCredits };
}

async function markSaasUsageBillingFailed({ clientId, sourceRef, metadata }, errorMessage) {
  if (!clientId || !sourceRef) return;

  await SaasUsageEvent.updateOne(
    { client_id: clientId, source_ref: sourceRef },
    {
      $set: {
        status: 'failed',
        metadata: { ...(metadata || {}), billingError: errorMessage },
      },
    }
  );
}

module.exports = { processSaasUsageBilling, markSaasUsageBillingFailed };
