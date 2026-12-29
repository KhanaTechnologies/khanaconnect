const SaasSocialPost = require('../../models/SaasSocialPost');
const MetaAdsService = require('../../services/saas/MetaAdsService');
const failureEmail = require('../../helpers/failureEmail');
const { MAX_LATE_MS, mayHaveGoneOut } = require('../../helpers/approvedPost');

const STUCK_MS = 10 * 60 * 1000;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Email the error inbox when a scheduled post did not go out everywhere.
 * Never throws: a mail problem must not change the post's outcome.
 */
async function emailPostProblem(post, clientId) {
  try {
    const partial = post.status === 'partial';
    const errors = String(post.lastError || 'No error message saved')
      .split(' | ')
      .filter(Boolean);
    const okPlatforms = ['facebook', 'instagram'].filter((p) => post.results && post.results[p]);
    const when = post.scheduledFor ? new Date(post.scheduledFor).toISOString() : '(not set)';
    const subject = partial
      ? `Scheduled post partly posted (client ${clientId})`
      : `Scheduled post failed (client ${clientId})`;

    const html = `
      <h2>${partial ? 'Scheduled post only partly posted' : 'Scheduled post failed'}</h2>
      <p><strong>Client:</strong> ${escapeHtml(clientId)}<br>
      <strong>Post:</strong> ${escapeHtml(String(post._id))}<br>
      <strong>Scheduled for:</strong> ${escapeHtml(when)}<br>
      <strong>Destinations:</strong> ${escapeHtml((post.destinations || []).join(', '))}<br>
      <strong>Posted to:</strong> ${escapeHtml(okPlatforms.join(', ') || 'nothing')}</p>
      <h3>Errors</h3>
      <ul>${errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul>
      <h3>Caption</h3>
      <pre style="white-space:pre-wrap">${escapeHtml(post.caption || '(no caption)')}</pre>
      <p>The client sees this under Meta → Posts → "Scheduled posts that need attention".
      Reschedule only for the platform that failed, so the post does not go out twice.</p>
    `;
    const text = [
      subject,
      `Post ${post._id}, scheduled for ${when}`,
      `Posted to: ${okPlatforms.join(', ') || 'nothing'}`,
      ...errors.map((e) => `- ${e}`),
    ].join('\n');

    await failureEmail.sendErrorEmail({
      subject,
      html,
      text,
      dedupeKey: `scheduled-social-post:${post._id}:${post.status}`,
    });
  } catch (err) {
    console.error('[social post] could not send problem email:', err.message || err);
  }
}

/**
 * A post approved in Deskmate goes out at most once. Exactly one run may take it from scheduled
 * to publishing; a run that finds it already publishing follows a crash, and publishing again
 * could double it. @returns {Promise<{ skipped: true, reason: string } | null>} null = go ahead
 */
async function claimApprovedPost(post, clientId) {
  const mine = { _id: post._id, client_id: clientId };
  const close = async (from, fields) => {
    const closed = await SaasSocialPost.findOneAndUpdate(
      { ...mine, status: from },
      { $set: { status: 'failed', agendaJobId: '', ...fields } },
      { returnDocument: 'after' }
    );
    if (closed) await emailPostProblem(closed, clientId);
  };

  if (post.status === 'scheduled' && Date.now() - new Date(post.scheduledFor).getTime() > MAX_LATE_MS) {
    await close('scheduled', { lastError: 'The server was not running at the approved time, so it was not posted.' });
    return { skipped: true, reason: 'missed_time' };
  }
  const claimed = await SaasSocialPost.findOneAndUpdate(
    { ...mine, status: 'scheduled' },
    { $set: { status: 'publishing', lastError: '' } },
    { returnDocument: 'after' }
  );
  if (claimed) return null;

  if (post.status === 'publishing' && Date.now() - new Date(post.updatedAt).getTime() > STUCK_MS) {
    await close('publishing', {
      outcomeUnknown: true,
      lastError: 'The server stopped while posting. Check Facebook and Instagram: it may have gone out.',
    });
    return { skipped: true, reason: 'outcome_unknown' };
  }
  return { skipped: true, reason: 'not_scheduled' };
}

/**
 * @param {object} data { clientId, postId }
 * @param {object} [opts]
 * @param {boolean} [opts.isLastAttempt=true] a full failure is emailed only on the last try,
 *   because the job runner retries it once.
 */
async function processScheduledSocialPost(data = {}, { isLastAttempt = true } = {}) {
  const clientId = String(data.clientId || data.client_id || '').trim();
  const postId = String(data.postId || data.socialPostId || '').trim();
  if (!clientId || !postId) throw new Error('clientId and postId are required');

  const post = await SaasSocialPost.findOne({ _id: postId, client_id: clientId });
  if (!post) throw new Error(`Scheduled social post not found: ${postId}`);
  if (post.status === 'cancelled') return { skipped: true, reason: 'cancelled' };
  if (post.status === 'published') return { skipped: true, reason: 'already_published' };

  if (post.approvalId) {
    const skip = await claimApprovedPost(post, clientId);
    if (skip) return skip;
  }
  post.status = 'publishing';
  post.lastError = '';
  await post.save();

  try {
    const results = await MetaAdsService.publishSocialPost(clientId, {
      destinations: post.destinations,
      mediaType: post.mediaType,
      caption: post.caption,
      imageUrls: post.imageUrls,
      imageUrl: post.imageUrls?.[0] || '',
      videoUrl: post.videoUrl,
    });

    const hasOk = !!(results.facebook || results.instagram);
    const hasErr = Array.isArray(results.errors) && results.errors.length > 0;
    post.results = results;
    post.publishedAt = new Date();
    post.agendaJobId = '';
    post.status = hasOk && hasErr ? 'partial' : hasOk ? 'published' : 'failed';
    post.lastError = hasErr ? results.errors.map((e) => `${e.platform}: ${e.message}`).join(' | ') : '';
    if (post.approvalId && hasErr) post.outcomeUnknown = results.errors.some((e) => mayHaveGoneOut(e.message));
    await post.save();
    if (post.status === 'partial' || post.status === 'failed') {
      await emailPostProblem(post, clientId);
    }
    return results;
  } catch (err) {
    post.status = 'failed';
    post.lastError = err.message || 'Publish failed';
    if (post.approvalId) post.outcomeUnknown = mayHaveGoneOut(post.lastError);
    post.agendaJobId = '';
    await post.save();
    if (isLastAttempt) await emailPostProblem(post, clientId);
    throw err;
  }
}

module.exports = { processScheduledSocialPost };
