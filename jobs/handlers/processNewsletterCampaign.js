const Client = require('../../models/client');
const NewsletterDraft = require('../../models/NewsletterDraft');
const NewsletterService = require('../../helpers/newsletterService');

const INTERRUPTED_MESSAGE =
  'The server stopped while this was being sent. Some people may already have it.';

/** Campaigns this server is sending right now. */
const sendingNow = new Set();

/** True if the last send was cut off, so some people may already have this campaign. */
function wasInterrupted(draft) {
  return draft.status === 'failed' && draft.lastSendError === INTERRUPTED_MESSAGE;
}

/**
 * Agenda worker: send a saved newsletter campaign/draft to active subscribers.
 * Job data: { clientID, draftId }
 *
 * The scheduler runs a job again from the start when the server stopped halfway, so a job never
 * sends a campaign that is already sending or sent. Send Now marks the campaign as sending itself
 * and passes sendNow.
 */
async function processNewsletterCampaign(data = {}, { sendNow = false } = {}) {
  const clientID = String(data.clientID || '').trim();
  const draftId = String(data.draftId || '').trim();
  if (!clientID || !draftId) {
    throw new Error('clientID and draftId are required');
  }
  if (sendingNow.has(draftId)) return { skipped: true, reason: 'already sending' };

  sendingNow.add(draftId);
  try {
    return await sendCampaign({ clientID, draftId, sendNow });
  } finally {
    sendingNow.delete(draftId);
  }
}

async function sendCampaign({ clientID, draftId, sendNow }) {
  const client = await Client.findOne({ clientID });
  if (!client) {
    throw new Error(`Client not found: ${clientID}`);
  }

  const draft = await NewsletterDraft.findOne({
    _id: draftId,
    clientID,
    isDeleted: false,
  });
  if (!draft) {
    throw new Error(`Newsletter campaign not found: ${draftId}`);
  }

  if (!sendNow && draft.status === 'sent') return { skipped: true, reason: 'already sent' };
  if (!sendNow && wasInterrupted(draft)) return { skipped: true, reason: 'interrupted' };
  if (!sendNow && draft.status === 'sending') {
    await NewsletterDraft.updateOne(
      { _id: draft._id, status: 'sending' },
      { $set: { status: 'failed', lastSendError: INTERRUPTED_MESSAGE, agendaJobId: '' } }
    );
    console.warn(`[newsletter] campaign ${draftId} was interrupted; not sending it again`);
    return { skipped: true, reason: 'interrupted' };
  }

  if (!draft.subject || !(draft.html || draft.text)) {
    draft.status = 'failed';
    draft.lastSendError = 'Campaign is missing subject or content';
    await draft.save();
    throw new Error(draft.lastSendError);
  }

  // Only one run can take the campaign from the status it was read with.
  const claim = await NewsletterDraft.updateOne(
    { _id: draft._id, isDeleted: false, status: draft.status },
    { $set: { status: 'sending', lastSendError: '' } }
  );
  if (!claim.matchedCount) return { skipped: true, reason: 'changed by another run' };

  const html = draft.html || String(draft.text || '').replace(/\n/g, '<br/>');
  const text =
    draft.text ||
    String(html)
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);

  let result;
  try {
    result = await NewsletterService.sendNewsletter(
      client,
      {
        subject: draft.subject,
        html,
        text,
        enableTracking: true,
        newsletterId: `campaign_${draft._id}_${Date.now()}`,
      },
      { useSubscribers: true }
    );
  } catch (err) {
    // Nothing went out: sendNewsletter only throws before the first email.
    await NewsletterDraft.updateOne(
      { _id: draft._id },
      { $set: { status: 'failed', lastSendError: err.message || 'Send failed', agendaJobId: '' } }
    );
    throw err;
  }

  // The emails are out. If this save fails the campaign stays "sending", so a retry won't send it again.
  await NewsletterDraft.updateOne(
    { _id: draft._id },
    {
      $set: {
        status: 'sent',
        sentAt: new Date(),
        scheduledFor: null,
        agendaJobId: '',
        recipientCount: result?.totalSent ?? result?.totalRecipients ?? draft.recipientCount,
        lastSendError: '',
      },
    }
  );
  return result;
}

/**
 * Marks campaigns that an earlier server was still sending when it stopped. No job comes back for
 * Send Now, or after a normal stop, so they would show as "sending" forever. Sends nothing.
 * agendaJobId stays, so that Send Now still cancels a job that is waiting to run again.
 */
async function markInterruptedCampaigns(startedAt) {
  const { modifiedCount } = await NewsletterDraft.updateMany(
    { status: 'sending', updatedAt: { $lt: startedAt }, _id: { $nin: [...sendingNow] } },
    { $set: { status: 'failed', lastSendError: INTERRUPTED_MESSAGE } }
  );
  if (modifiedCount) console.warn(`[newsletter] ${modifiedCount} campaign(s) were interrupted`);
  return modifiedCount;
}

/** Call once at start. During a deploy the old server can go on sending for a while, so this waits first. */
function markInterruptedCampaignsAfterStart({ waitMs = 5 * 60 * 1000 } = {}) {
  const startedAt = new Date();
  setTimeout(() => {
    markInterruptedCampaigns(startedAt).catch((err) => {
      console.error('[newsletter] could not mark interrupted campaigns:', err.message);
    });
  }, waitMs).unref();
}

module.exports = {
  processNewsletterCampaign,
  markInterruptedCampaigns,
  markInterruptedCampaignsAfterStart,
  wasInterrupted,
  INTERRUPTED_MESSAGE,
};
