// routes/emailRouter.js
const express = require('express');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const { FIELD_NAME_LIMITS } = require('../helpers/uploadLimits');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Email = require('../models/Email');
const EmailSubscriber = require('../models/emailSubscriber');
const { sendMail, sendMailWithRetry } = require('../helpers/mailer');
const { wrapRoute } = require('../helpers/failureEmail');
const { escapeRegex } = require('../helpers/escapeRegex');
const { fetchClientEmails, fetchClientSentEmails, addFlags, removeFlags, normalizeMessageId } = require('../helpers/imapService');
const NewsletterService = require('../helpers/newsletterService');
const {
    buildPromotionalTemplateOneHtml,
    buildPromotionalTemplateOneText,
    parsePromoPayload,
    isAllowedAssetUrl,
} = require('../helpers/promoEmailTemplateOne');
const { mergeEmailSignature } = require('../helpers/signatureHtml');
const Client = require('../models/client');
const { sendContactUsEmail } = require('../utils/email');
const { resolveSmtpHost, resolveSmtpPort, resolveSmtpSecure } = require('../helpers/mailHost');
const { verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const { createDashboardAuth } = require('../helpers/dashboardAuth');
const { recordTeamActivityFromRequest } = require('../helpers/teamActivity');
const { uploadSignatureImage } = require('../helpers/signatureImageUpload');
const { uploadEmailLogoImage } = require('../helpers/emailLogoUpload');
const { buildKhanaEmail } = require('../helpers/transactionalEmailLayout');
const {
    wrapCommunicationEmailBody,
    plainTextToHtmlFragment,
    communicationLayoutEnabledForRequest,
} = require('../helpers/communicationEmailLayout');
const {
    isClientSubscriptionActive,
    subscriptionBlockedResponse,
} = require('../helpers/clientSubscription');
const newsletterBuilderRouter = require('./newsletterBuilder');
const { validateNewsletterHtml } = require('../helpers/newsletterBuilder');
const { isKnownTemplateId } = require('../helpers/newsletterTemplates');
const NewsletterDraft = require('../models/NewsletterDraft');
const { processNewsletterCampaign, wasInterrupted } = require('../jobs/handlers/processNewsletterCampaign');

const router = express.Router();

const contactFormLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    ok: false,
    message: 'Too many contact requests from this address. Please try again later.',
  },
});

// Helper function for extracting clean email (add this to routes/emailRouter.js)
function extractCleanEmail(emailString) {
    if (!emailString || typeof emailString !== 'string') return '';
    
    const trimmed = emailString.trim();
    if (trimmed === '') return '';
    
    const emailMatch = trimmed.match(/<([^>]+)>/);
    if (emailMatch && emailMatch[1]) {
        return emailMatch[1].trim().toLowerCase();
    }
    
    return trimmed.replace(/"/g, '').toLowerCase();
}

function normalizeIdList(val) {
    if (val == null || val === '') return [];
    if (Array.isArray(val)) return val.map(String).map(s => s.trim()).filter(Boolean);
    return String(val).split(',').map(s => s.trim()).filter(Boolean);
}

/** Split RFC-style comma-separated address list (simple; does not handle nested quotes). */
function splitRecipientList(str) {
    if (!str || typeof str !== 'string') return [];
    return str
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

function addrsEq(a, b) {
    return extractCleanEmail(a) === extractCleanEmail(b);
}

/**
 * Who should receive a single "Reply"? If we're replying to our own outbound, use the external To/Cc
 * instead of From (which is us). Otherwise use From (the person who wrote the message we're on).
 */
async function resolveReplyRecipient(clientID, businessEmail, originalEmail) {
    const selfClean = extractCleanEmail(businessEmail);
    const fromClean = extractCleanEmail(originalEmail.from || '');
    const weAreSender = originalEmail.direction === 'outbound' || (fromClean && fromClean === selfClean);

    if (!weAreSender && originalEmail.from) {
        return String(originalEmail.from).trim();
    }

    const merged = [...splitRecipientList(originalEmail.to), ...splitRecipientList(originalEmail.cc)];
    for (const raw of merged) {
        const c = extractCleanEmail(raw);
        if (c && c !== selfClean) return raw.trim();
    }

    if (originalEmail.threadId) {
        const prev = await Email.findOne({
            clientID,
            threadId: originalEmail.threadId,
            direction: 'inbound',
        })
            .sort({ date: -1 })
            .select('from')
            .lean();
        if (prev?.from) return String(prev.from).trim();
    }

    return (originalEmail.from || '').trim();
}

/** Merge reply-all recipients keyed by normalized email; To wins over Cc for the same address. */
function collectReplyAllRecipients(originalEmail, businessEmail, extraCcFromRequest) {
    const selfClean = extractCleanEmail(businessEmail);
    const toRawByClean = new Map();
    const ccRawByClean = new Map();

    const putTo = (raw) => {
        const c = extractCleanEmail(raw);
        if (!c || c === selfClean) return;
        ccRawByClean.delete(c);
        if (!toRawByClean.has(c)) toRawByClean.set(c, raw.trim());
    };
    const putCc = (raw) => {
        const c = extractCleanEmail(raw);
        if (!c || c === selfClean) return;
        if (toRawByClean.has(c)) return;
        if (!ccRawByClean.has(c)) ccRawByClean.set(c, raw.trim());
    };

    splitRecipientList(originalEmail.to).forEach((p) => {
        if (!addrsEq(p, businessEmail)) putTo(p);
    });
    splitRecipientList(originalEmail.cc).forEach((p) => {
        if (!addrsEq(p, businessEmail)) putCc(p);
    });

    const fromClean = extractCleanEmail(originalEmail.from || '');
    const weAreSender = originalEmail.direction === 'outbound' || (fromClean && fromClean === selfClean);
    if (originalEmail.from && !addrsEq(originalEmail.from, businessEmail) && !weAreSender) {
        putTo(originalEmail.from);
    }

    if (extraCcFromRequest) {
        splitRecipientList(extraCcFromRequest).forEach((p) => {
            if (!addrsEq(p, businessEmail)) putCc(p);
        });
    }

    return {
        finalTo: Array.from(toRawByClean.values()).join(', '),
        finalCc: Array.from(ccRawByClean.values()).join(', '),
    };
}

/** clientID -> last successful IMAP fetch (epoch ms) */
const imapSyncLastAt = new Map();

/** Serialize IMAP work per tenant so parallel GETs cannot open two full inbox syncs. */
const imapOpQueues = new Map();

function enqueueImapForClient(clientID, task) {
    const prev = imapOpQueues.get(clientID) || Promise.resolve();
    const next = prev.then(() => task()).catch((err) => {
        console.error('IMAP queue error:', err?.message || err);
    });
    imapOpQueues.set(clientID, next);
    return next;
}

/**
 * Pull INBOX (and related) from IMAP into Mongo so list/search matches the real mailbox.
 * - ?refresh=false — skip IMAP on this request (DB-only).
 * - ?refresh=true — force sync.
 * - default / omitted — sync if outside cooldown (EMAIL_IMAP_SYNC_COOLDOWN_MS; default 120000). Set to 0 to sync on every list GET.
 *
 * Note: do not default `refresh` to boolean `false` in route destructuring — Express leaves the query undefined when omitted;
 * boolean false only matches skip when callers explicitly send JSON; for query, use the string 'false'.
 */
async function maybeSyncImapMailbox(client, refreshParam, opts = {}) {
    const { syncSent = false } = opts;
    await enqueueImapForClient(client.clientID, async () => {
        if (refreshParam === false || refreshParam === 'false' || refreshParam === '0') return;

        const force = refreshParam === 'true' || refreshParam === true;
        const raw = process.env.EMAIL_IMAP_SYNC_COOLDOWN_MS;
        const cooldownMs =
            raw === undefined || raw === ''
                ? 120000
                : Math.max(0, parseInt(String(raw), 10) || 0);

        const now = Date.now();
        const last = imapSyncLastAt.get(client.clientID) || 0;
        if (!force && cooldownMs > 0 && now - last < cooldownMs) return;

        try {
            const imapEmails = await fetchClientEmails(client);
            let sentCount = 0;
            if (syncSent) {
                try {
                    const sent = await fetchClientSentEmails(client);
                    sentCount = Array.isArray(sent) ? sent.length : 0;
                } catch (sentErr) {
                    console.error('❌ IMAP Sent sync failed:', sentErr.message);
                }
            }
            imapSyncLastAt.set(client.clientID, Date.now());
            console.log(
                `✅ IMAP sync: ${Array.isArray(imapEmails) ? imapEmails.length : 0} inbox message(s)${
                    syncSent ? `, ${sentCount} sent message(s)` : ''
                } for ${client.clientID}`
            );
        } catch (error) {
            console.error('❌ IMAP sync failed:', error.message);
        }
    });
}

async function findOriginalMessageForThreading(clientID, inReplyTo, threadId) {
    if (inReplyTo) {
        const or = [];
        if (mongoose.Types.ObjectId.isValid(inReplyTo)) {
            or.push({ _id: new mongoose.Types.ObjectId(inReplyTo) });
        }
        const norm = normalizeMessageId(inReplyTo);
        const strip = inReplyTo.replace(/[<>]/g, '').trim();
        if (norm) {
            or.push({ remoteId: norm }, { messageId: norm });
        }
        if (strip) {
            or.push({ remoteId: strip }, { messageId: strip }, { remoteId: inReplyTo }, { messageId: inReplyTo });
        }
        const found = await Email.findOne({ clientID, $or: or }).sort({ date: -1 });
        if (found) return found;
    }
    if (threadId) {
        const tid = String(threadId).trim();
        const strip = tid.replace(/[<>]/g, '').trim();
        // Thread IDs in DB are often bare message-id (no <>); UI may send encoded <id@host>
        const or = [{ threadId: tid }, { threadId: strip }];
        if (strip.includes('@')) {
            const bracketed = tid.startsWith('<') && tid.endsWith('>') ? tid : `<${strip}>`;
            if (bracketed !== tid) or.push({ threadId: bracketed });
            or.push(
                { remoteId: strip },
                { messageId: strip },
                { remoteId: bracketed },
                { messageId: bracketed },
                { remoteId: tid },
                { messageId: tid }
            );
        }
        return Email.findOne({ clientID, $or: or }).sort({ date: -1 });
    }
    return null;
}

// --- Multer setup for attachments ---
const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { ...FIELD_NAME_LIMITS, fileSize: 10 * 1024 * 1024 } }); // 10MB limit

const signatureUpload = multer({
  storage: multer.memoryStorage(),
  limits: { ...FIELD_NAME_LIMITS, fileSize: 3 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /\.(png|jpg|jpeg|gif|webp)$/i.test(file.originalname);
    cb(ok ? null : new Error('Only PNG, JPG, GIF, or WebP images allowed'), ok);
  },
});

const emailLogoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { ...FIELD_NAME_LIMITS, fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(file.originalname) ||
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'].includes(file.mimetype);
    cb(ok ? null : new Error('Only PNG, JPG, GIF, WebP, or SVG images allowed'), ok);
  },
});

// --- JWT Middleware ---
const dashboardEmailAuth = createDashboardAuth('email_center');
const dashboardNewsletterAuth = createDashboardAuth(['newsletter', 'email_center']);
const dashboardNewsletterBuilderAuth = createDashboardAuth(['email_builder', 'newsletter', 'email_center']);

async function attachEmailClient(req, res, next) {
  try {
    const client = await Client.findOne({ clientID: req.clientId });
    if (!client) {
      return res.status(404).json({ ok: false, message: 'Client not found' });
    }

    req.client = {
      clientID: client.clientID,
      companyName: client.companyName,
      businessEmail: client.businessEmail,
      businessEmailPassword: client.businessEmailPassword,
      emailSignature: client.emailSignature || '',
      emailLogoUrl: client.emailLogoUrl || '',
      emailPrimaryColor: client.emailPrimaryColor || '',
      dashboardThemeColor: client.dashboardThemeColor || '',
      imapHost: client.imapHost,
      imapPort: client.imapPort,
      smtpHost: client.smtpHost,
      smtpPort: client.smtpPort,
      return_url: client.return_url,
      subscriptionActive: isClientSubscriptionActive(client),
      _clientDoc: client,
    };

    if (!isClientSubscriptionActive(client)) {
      const path = String(req.path || '');
      const allowWhenInactive = path === '/contact' || path.startsWith('/branding');
      if (!allowWhenInactive) {
        return subscriptionBlockedResponse(res, client);
      }
    }

    next();
  } catch (err) {
    return res.status(401).json({ ok: false, message: 'Unauthorized - Invalid token', error: err.message });
  }
}

async function validateClient(req, res, next) {
  return dashboardEmailAuth(req, res, () => attachEmailClient(req, res, next));
}

/**
 * Public contact forms post with the website's storefront token. Dashboard auth rejects
 * storefront tokens on POST, which silently broke every contact form — so /contact only
 * needs to know which client the website belongs to (rate-limited separately).
 */
async function validateContactClient(req, res, next) {
  try {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) {
      return res.status(401).json({ ok: false, message: 'Website token missing' });
    }
    const { decoded } = verifyJwtWithAnySecret(jwt, auth.slice(7).trim());
    if (!decoded?.clientID || decoded.purpose) {
      return res.status(403).json({ ok: false, message: 'Invalid website token' });
    }
    req.clientId = decoded.clientID;
    return attachEmailClient(req, res, next);
  } catch (_err) {
    return res.status(401).json({ ok: false, message: 'Invalid website token' });
  }
}

async function validateClientNewsletter(req, res, next) {
  return dashboardNewsletterAuth(req, res, () => attachEmailClient(req, res, next));
}

async function validateClientEmailBuilder(req, res, next) {
  return dashboardNewsletterBuilderAuth(req, res, () => attachEmailClient(req, res, next));
}

// --- Thread Helper Function ---
async function updateThreadMetadata(clientID, threadId) {
    try {
        // Use the improved method from Email model
        await Email.updateThreadMetadata(clientID, threadId);
    } catch (error) {
        console.error('Error updating thread metadata:', error.message);
    }
}

// ============================================================================
// UNIFIED EMAIL API ENDPOINT - Gmail-style interface
// ============================================================================

/**
 * MAIN UNIFIED EMAIL API
 * Supports: GET (list/fetch), POST (send), PUT (update), DELETE (delete)
 */
router.route('/')
    // GET: List emails/threads (like Gmail API)
    .get(validateClient, wrapRoute(async (req, res) => {
        try {
            const {
                view = 'threads', // 'threads', 'messages', or 'thread'
                format = 'gmail', // 'gmail' or 'simple'
                page = 1,
                limit = 10,
                search = '',
                label = '',
                folder = 'inbox', // inbox | sent | all
                threadId: specificThreadId = '',
                refresh, // undefined when omitted — do not default to boolean false (breaks skip vs debounced sync)
                includeSpamTrash = false,
                maxResults = 50
            } = req.query;

            const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
            const limitNum = Math.min(50, Math.max(1, parseInt(String(limit), 10) || 10));
            const folderLc = String(folder || 'inbox').toLowerCase();
            const syncSentImap =
                req.query.syncSent === 'true' ||
                (folderLc === 'sent' && (refresh === 'true' || refresh === true));

            console.log(`📧 Unified GET request:`, {
                view,
                format,
                page: pageNum,
                limit: limitNum,
                search,
                label,
                folder: folderLc,
                specificThreadId,
                refresh,
                clientID: req.client.clientID
            });

            // Opening a single thread is DB-only unless the client explicitly asks to refresh the mailbox.
            const threadOnly = Boolean(specificThreadId && String(specificThreadId).trim());
            const forceMailboxSync = refresh === 'true' || refresh === true;
            if (!threadOnly || forceMailboxSync) {
                await maybeSyncImapMailbox(req.client, refresh, { syncSent: syncSentImap });
            }

            // Prepare base query
            const baseQuery = { clientID: req.client.clientID };
            
            // Handle specific thread request
            if (specificThreadId) {
                console.log(`📨 Fetching specific thread: ${specificThreadId}`);
                
                const thread = await Email.getFullThread(req.client.clientID, specificThreadId);
                
                if (!thread) {
                    return res.status(404).json({
                        ok: false,
                        message: 'Thread not found'
                    });
                }

                // Mark as read if requested
                const markAsRead = req.query.markAsRead === 'true';
                if (markAsRead && thread.unreadCount > 0) {
                    await Email.updateMany(
                        { 
                            clientID: req.client.clientID, 
                            threadId: specificThreadId,
                            flags: { $nin: ['\\Seen'] }
                        },
                        { $addToSet: { flags: '\\Seen' } }
                    );
                    
                    // Update thread data
                    thread.unreadCount = 0;
                    thread.messages.forEach(msg => {
                        msg.isUnread = false;
                        if (!msg.flags.includes('\\Seen')) {
                            msg.flags.push('\\Seen');
                        }
                    });
                }

                return res.json({
                    ok: true,
                    data: thread,
                    view: 'thread',
                    format,
                    clientID: req.client.clientID,
                    timestamp: new Date().toISOString()
                });
            }

            // Handle different views
            if (view === 'threads' || view === 'gmail') {
                // Get Gmail-style threads
                const result = await Email.getGmailStyleThreads(
                    req.client.clientID,
                    pageNum,
                    limitNum,
                    search,
                    folderLc
                );

                // Apply label filter
                if (label) {
                    result.threads = result.threads.filter(thread => 
                        thread.labels && thread.labels.some(l => 
                            l.toUpperCase() === label.toUpperCase()
                        )
                    );
                    result.pagination.total = result.threads.length;
                    result.pagination.pages = Math.ceil(result.threads.length / limitNum) || 1;
                }

                return res.json({
                    ok: true,
                    data: result,
                    view: 'threads',
                    format: 'gmail',
                    clientID: req.client.clientID,
                    timestamp: new Date().toISOString()
                });

            } else if (view === 'messages') {
                // Get individual messages
                const messagesPage = pageNum;
                const messagesLimit = Math.min(50, limitNum);
                const skip = (messagesPage - 1) * messagesLimit;

                let messagesQuery = { ...baseQuery };
                if (folderLc === 'sent') {
                    messagesQuery.direction = 'outbound';
                } else if (folderLc === 'inbox') {
                    messagesQuery.direction = 'inbound';
                }
                
                // Add search filter
                if (search) {
                    messagesQuery.$or = [
                        { subject: { $regex: escapeRegex(search), $options: 'i' } },
                        { from: { $regex: escapeRegex(search), $options: 'i' } },
                        { to: { $regex: escapeRegex(search), $options: 'i' } },
                        { text: { $regex: escapeRegex(search), $options: 'i' } },
                        { html: { $regex: escapeRegex(search), $options: 'i' } }
                    ];
                }

                // Add label filter
                if (label) {
                    messagesQuery.flags = label;
                }

                const totalMessages = await Email.countDocuments(messagesQuery);
                
                const messages = await Email.find(messagesQuery)
                    .sort({ date: -1 })
                    .skip(skip)
                    .limit(messagesLimit)
                    .lean();

                const inboundCount = await Email.countDocuments({ 
                    clientID: req.client.clientID, 
                    direction: 'inbound' 
                });
                const outboundCount = await Email.countDocuments({ 
                    clientID: req.client.clientID, 
                    direction: 'outbound' 
                });

                return res.json({
                    ok: true,
                    data: {
                        messages,
                        pagination: {
                            page: messagesPage,
                            limit: messagesLimit,
                            total: totalMessages,
                            pages: Math.ceil(totalMessages / messagesLimit)
                        },
                        summary: {
                            total: totalMessages,
                            inbound: inboundCount,
                            outbound: outboundCount,
                            showing: messages.length
                        }
                    },
                    view: 'messages',
                    format,
                    clientID: req.client.clientID,
                    timestamp: new Date().toISOString()
                });
            }

            // Default response
            res.json({
                ok: true,
                message: 'Use view=threads or view=messages',
                clientID: req.client.clientID
            });

        } catch (error) {
            console.error('❌ Unified GET failed:', error.message);
            res.status(500).json({
                ok: false,
                message: 'Failed to fetch emails',
                error: error.message
            });
        }
    }))
    
    // POST: Send new email or reply (using JSON data) - FIXED VERSION
.post(validateClient, wrapRoute(async (req, res) => {
    try {
        // Add delay to prevent SMTP connection limits
        const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
        await delay(1000);

        const { 
            to, 
            subject, 
            html: reqHtml, 
            text: reqText,
            inReplyTo, 
            threadId, 
            references = [],
            action = 'send', // 'send', 'reply', 'replyAll', 'forward'
            attachments = [], // Base64 encoded attachments
            cc = '',
            bcc = ''
        } = req.body;

        let bodyHtml = reqHtml;
        let bodyText = reqText;

        console.log(`📧 Email action: ${action}`, {
            to,
            subject: subject?.substring(0, 50),
            hasInReplyTo: !!inReplyTo,
            hasThreadId: !!threadId,
            attachmentsCount: attachments?.length || 0
        });

        // Do not require `to` / `subject` here — reply and replyAll fill them from the original message.

        if (!bodyHtml && !bodyText) {
            return res.status(400).json({
                ok: false,
                message: 'Email content (html or text) is required'
            });
        }

        let originalEmail = null;
        let finalTo = to;
        let finalCc = cc;
        let finalBcc = bcc;
        let finalSubject = subject;
        let finalReferences = Array.isArray(references) ? references : Email.parseReferences(references);
        let finalThreadId = threadId;

        // Handle different actions
        if (action === 'reply' || action === 'replyAll') {
            originalEmail = await findOriginalMessageForThreading(
                req.client.clientID,
                inReplyTo,
                threadId
            );

            if (!originalEmail) {
                return res.status(404).json({
                    ok: false,
                    message: 'Original email not found for reply'
                });
            }

            // Set recipient(s): replying to our own outbound must target the external party (To/Cc), not From (us).
            if (action === 'reply') {
                finalTo = await resolveReplyRecipient(
                    req.client.clientID,
                    req.client.businessEmail,
                    originalEmail
                );
                finalCc = '';
                finalBcc = '';
            } else if (action === 'replyAll') {
                const merged = collectReplyAllRecipients(originalEmail, req.client.businessEmail, cc);
                finalTo = merged.finalTo;
                finalCc = merged.finalCc;
                finalBcc = '';
            }

            // Set subject
            const origSubj = (originalEmail.subject && String(originalEmail.subject).trim()) || '(no subject)';
            finalSubject = /^re:\s/i.test(origSubj) ? origSubj : `Re: ${origSubj}`;

            // Build References chain (normalized Message-IDs)
            const refNorms = (originalEmail.references || [])
                .map(r => normalizeMessageId(r))
                .filter(Boolean);
            const parentNorm = normalizeMessageId(originalEmail.remoteId || originalEmail.messageId);
            finalReferences = [...refNorms];
            if (parentNorm && !finalReferences.includes(parentNorm)) {
                finalReferences.push(parentNorm);
            }

            // Set thread ID
            finalThreadId = originalEmail.threadId || parentNorm || originalEmail.remoteId;

            console.log(`📨 Replying to: "${originalEmail.subject}"`, {
                threadId: finalThreadId,
                referencesCount: finalReferences.length,
                to: finalTo,
                cc: finalCc
            });
        } else if (action === 'forward') {
            // Handle forward action
            if (inReplyTo || threadId) {
                originalEmail = await findOriginalMessageForThreading(
                    req.client.clientID,
                    inReplyTo,
                    threadId
                );

                if (originalEmail) {
                    finalSubject = subject && String(subject).trim()
                        ? (subject.toLowerCase().startsWith('fwd:') ? subject : `Fwd: ${subject}`)
                        : `Fwd: ${originalEmail.subject}`;
                    finalThreadId = `fwd-${Date.now()}`; // New thread for forwarded emails
                    
                    // Include original content in forward
                    const forwardHeader = `<br><br>---------- Forwarded message ----------<br>
                    From: ${originalEmail.from}<br>
                    Date: ${originalEmail.date}<br>
                    Subject: ${originalEmail.subject}<br>
                    To: ${originalEmail.to}<br>`;
                    
                    const forwardCc = originalEmail.cc ? `<br>Cc: ${originalEmail.cc}` : '';
                    
                    bodyHtml = forwardHeader + forwardCc + `<br><br>` + (bodyHtml || '');
                }
            }
        }

        const toTrim = finalTo != null ? String(finalTo).trim() : '';
        if (!toTrim) {
            return res.status(400).json({
                ok: false,
                message:
                    action === 'reply' || action === 'replyAll'
                        ? 'Could not determine reply recipient. Ensure inReplyTo or threadId matches a stored message, and the original has a From address.'
                        : 'Recipient (to) is required',
            });
        }
        finalTo = toTrim;

        const subjTrim = finalSubject != null ? String(finalSubject).trim() : '';
        if (!subjTrim) {
            return res.status(400).json({
                ok: false,
                message: 'Subject is required',
            });
        }
        finalSubject = subjTrim;

        // Process attachments from base64
        const processedAttachments = [];
        if (Array.isArray(attachments)) {
            attachments.forEach((att) => {
                if (att.filename && att.content) {
                    let b64 = att.content;
                    if (typeof b64 === 'string' && b64.includes(',')) {
                        b64 = b64.split(',').pop().trim();
                    }
                    try {
                        const contentBuffer = Buffer.from(b64, 'base64');
                        processedAttachments.push({
                            filename: att.filename,
                            content: contentBuffer,
                            contentType: att.contentType || 'application/octet-stream'
                        });
                    } catch (e) {
                        console.warn('Skipping invalid attachment:', att.filename, e.message);
                    }
                }
            });
        }

        const clientSignature = req.client.emailSignature || '';
        if (!bodyHtml && bodyText) {
            bodyHtml = plainTextToHtmlFragment(bodyText);
        }
        const { html: mergedHtml, text: finalText } = mergeEmailSignature(bodyHtml, bodyText, clientSignature);
        let finalHtml = mergedHtml;
        if (communicationLayoutEnabledForRequest(req)) {
            finalHtml = wrapCommunicationEmailBody({
                subject: finalSubject,
                bodyHtml: mergedHtml,
                client: req.client,
            });
        }

        const host = resolveSmtpHost(req.client);
        const smtpPort = resolveSmtpPort(req.client, host);
        if (!host) {
            return res.status(500).json({
                ok: false,
                message:
                    'Could not determine SMTP server. In cPanel use the same host as Roundcube (usually mail.yourdomain.com). Set GLOBAL_SMTP_HOST in .env and/or Client.smtpHost to the full hostname from Email → Connect Devices.',
            });
        }

        // Send email using the updated sendMailWithRetry
        let result;
        try {
            const replyParentId = originalEmail
                ? normalizeMessageId(originalEmail.remoteId || originalEmail.messageId)
                : normalizeMessageId(inReplyTo);
            const headerInReplyTo = action === 'send' || action === 'forward'
                ? undefined
                : replyParentId || undefined;
            const refList = (finalReferences || [])
                .map(r => normalizeMessageId(r))
                .filter(Boolean);

            const mailOptions = {
                host,
                port: smtpPort,
                secure: resolveSmtpSecure(smtpPort),
                user: req.client.businessEmail,
                pass: req.client.businessEmailPassword,
                from: `"${req.client.companyName}" <${req.client.businessEmail}>`,
                to: finalTo,
                subject: finalSubject,
                text: finalText,
                html: finalHtml,
                attachments: processedAttachments,
                inReplyTo: headerInReplyTo,
                references: refList,
                cc: finalCc || undefined,
                bcc: finalBcc || undefined,
                clientID: req.client.clientID,
                saveToSent: true
            };

            result = await sendMailWithRetry(mailOptions, 3); // 3 retries
            
            console.log(`✅ Email sent successfully with Message-ID: ${result.messageId}`);
        } catch (error) {
            console.error('❌ SMTP failed:', error.message);
            return res.status(500).json({
                ok: false,
                message: 'Failed to send email. Please try again in a moment.',
                error: error.message
            });
        }

        // Determine final thread ID if not already set
        if (!finalThreadId) {
            finalThreadId = result.messageId;
        }

        // Prepare response
        const response = {
            ok: true,
            message: `Email ${action}ed successfully`,
            data: {
                messageId: result.messageId,
                threadId: finalThreadId,
                to: finalTo,
                cc: finalCc,
                bcc: finalBcc,
                subject: finalSubject,
                timestamp: new Date().toISOString(),
                action: action,
                savedToSentFolder: true
            }
        };

        // Mark original as answered if it's a reply
        if ((action === 'reply' || action === 'replyAll') && originalEmail?.uid) {
            try {
                const { addFlags } = require('../helpers/imapService');
                await addFlags(req.client, originalEmail.uid, ['\\Answered', '\\Seen']);
                console.log('✅ Original email marked as answered in IMAP');
            } catch (e) {
                console.warn('⚠️ Failed to mark original email as answered:', e.message);
            }
        }

        // Update thread metadata
        await Email.updateThreadMetadata(req.client.clientID, finalThreadId);

        res.json(response);

    } catch (error) {
        console.error('❌ Email POST failed:', error.message);
        res.status(500).json({
            ok: false,
            message: 'Failed to process email request',
            error: error.message
        });
    }
}))
    
    // PUT: Update email (mark as read/unread, add labels, move to trash, etc.)
    .put(validateClient, wrapRoute(async (req, res) => {
        try {
            const { 
                ids = [], // Array of email IDs or thread IDs
                threadIds = [],
                action, // 'markRead', 'markUnread', 'addLabel', 'removeLabel', 'trash', 'archive', 'spam'
                label,
                labels = [],
                destination,
                removeLabel
            } = req.body;

            let result = { modifiedCount: 0 };
            let emailIdsToUpdate = normalizeIdList(ids).filter((id) => mongoose.Types.ObjectId.isValid(id));

            // If thread IDs are provided, get all email IDs in those threads
            const threadIdList = normalizeIdList(threadIds);
            if (threadIdList.length > 0) {
                const emailsInThreads = await Email.find({
                    clientID: req.client.clientID,
                    threadId: { $in: threadIdList }
                }).select('_id uid');
                
                emailIdsToUpdate = [
                    ...emailIdsToUpdate,
                    ...emailsInThreads.map(e => e._id.toString())
                ];
            }

            // Remove duplicates
            emailIdsToUpdate = [...new Set(emailIdsToUpdate)];

            console.log(`✏️ Email UPDATE action: ${action}`, {
                emailIds: emailIdsToUpdate.length,
                threadIds: threadIdList.length,
                label,
                labels
            });

            if (emailIdsToUpdate.length === 0) {
                return res.status(400).json({
                    ok: false,
                    message: 'No email IDs or thread IDs provided'
                });
            }

            // Prepare update operations based on action
            let updateOperation = {};
            let imapFlagsToAdd = [];
            let imapFlagsToRemove = [];

            switch (action) {
                case 'markRead':
                    updateOperation = { $addToSet: { flags: '\\Seen' } };
                    imapFlagsToAdd = ['\\Seen'];
                    break;
                    
                case 'markUnread':
                    updateOperation = { $pull: { flags: '\\Seen' } };
                    imapFlagsToRemove = ['\\Seen'];
                    break;
                    
                case 'addLabel':
                    if (!label && (!labels || labels.length === 0)) {
                        return res.status(400).json({
                            ok: false,
                            message: 'Label or labels array required for addLabel action'
                        });
                    }
                    const labelsToAdd = label ? [label] : labels;
                    updateOperation = { $addToSet: { flags: { $each: labelsToAdd } } };
                    imapFlagsToAdd = labelsToAdd;
                    break;
                    
                case 'removeLabel':
                    if (!removeLabel && (!labels || labels.length === 0)) {
                        return res.status(400).json({
                            ok: false,
                            message: 'Label to remove or labels array required for removeLabel action'
                        });
                    }
                    const labelsToRemove = removeLabel ? [removeLabel] : labels;
                    updateOperation = { $pull: { flags: { $in: labelsToRemove } } };
                    imapFlagsToRemove = labelsToRemove;
                    break;
                    
                case 'trash':
                    updateOperation = { $addToSet: { flags: '\\Trash' } };
                    imapFlagsToAdd = ['\\Trash'];
                    break;
                    
                case 'archive':
                    updateOperation = { $pull: { flags: '\\Trash' } };
                    imapFlagsToRemove = ['\\Trash'];
                    break;
                    
                case 'spam':
                    updateOperation = { $addToSet: { flags: '\\Spam' } };
                    imapFlagsToAdd = ['\\Spam'];
                    break;
                    
                default:
                    return res.status(400).json({
                        ok: false,
                        message: 'Invalid action. Use: markRead, markUnread, addLabel, removeLabel, trash, archive, spam'
                    });
            }

            // Update in database
            result = await Email.updateMany(
                {
                    _id: { $in: emailIdsToUpdate },
                    clientID: req.client.clientID
                },
                updateOperation
            );

            // Update in IMAP (for emails with UIDs)
            const emailsWithUid = await Email.find({
                _id: { $in: emailIdsToUpdate },
                clientID: req.client.clientID,
                uid: { $exists: true, $ne: null }
            }).select('uid');

            let imapUpdates = 0;
            for (const email of emailsWithUid) {
                try {
                    if (imapFlagsToAdd.length > 0) {
                        await addFlags(req.client, email.uid, imapFlagsToAdd);
                    }
                    if (imapFlagsToRemove.length > 0) {
                        await removeFlags(req.client, email.uid, imapFlagsToRemove);
                    }
                    imapUpdates++;
                } catch (e) {
                    console.warn(`⚠️ Could not update IMAP flags for UID ${email.uid}:`, e.message);
                }
            }

            res.json({
                ok: true,
                message: `Action '${action}' completed successfully`,
                data: {
                    database: { modified: result.modifiedCount },
                    imap: { updated: imapUpdates },
                    totalEmails: emailIdsToUpdate.length
                }
            });

        } catch (error) {
            console.error('❌ Email UPDATE failed:', error.message);
            res.status(500).json({
                ok: false,
                message: 'Failed to update emails',
                error: error.message
            });
        }
    }))
    
    // DELETE: Delete emails
    .delete(validateClient, wrapRoute(async (req, res) => {
        try {
            const { 
                ids, // comma-separated or repeated query param
                threadIds,
                permanent = false // If true, delete from database; if false, move to trash
            } = req.query;

            const idList = normalizeIdList(ids);
            const threadIdListDel = normalizeIdList(threadIds);

            console.log(`🗑️ Email DELETE request:`, {
                emailIds: idList.length,
                threadIds: threadIdListDel.length,
                permanent
            });

            let emailIdsToProcess = idList.filter((id) => mongoose.Types.ObjectId.isValid(id));

            // If thread IDs are provided, get all email IDs in those threads
            if (threadIdListDel.length > 0) {
                const emailsInThreads = await Email.find({
                    clientID: req.client.clientID,
                    threadId: { $in: threadIdListDel }
                }).select('_id uid');
                
                emailIdsToProcess = [
                    ...emailIdsToProcess,
                    ...emailsInThreads.map(e => e._id.toString())
                ];
            }

            // Remove duplicates
            emailIdsToProcess = [...new Set(emailIdsToProcess)];

            if (emailIdsToProcess.length === 0) {
                return res.status(400).json({
                    ok: false,
                    message: 'No email IDs or thread IDs provided'
                });
            }

            let result;

            if (permanent) {
                // Permanent deletion from database
                result = await Email.deleteMany({
                    _id: { $in: emailIdsToProcess },
                    clientID: req.client.clientID
                });
                
                // TODO: Also delete from IMAP (requires IMAP DELETE command)
                console.log(`⚠️ IMAP deletion not implemented yet. Emails deleted from database only.`);
                
                res.json({
                    ok: true,
                    message: 'Emails permanently deleted',
                    data: {
                        deletedCount: result.deletedCount,
                        totalRequested: emailIdsToProcess.length
                    }
                });
            } else {
                // Move to trash (soft delete)
                result = await Email.updateMany(
                    {
                        _id: { $in: emailIdsToProcess },
                        clientID: req.client.clientID
                    },
                    { $addToSet: { flags: '\\Trash' } }
                );

                // Update IMAP flags to add \Trash
                const emailsWithUid = await Email.find({
                    _id: { $in: emailIdsToProcess },
                    clientID: req.client.clientID,
                    uid: { $exists: true, $ne: null }
                }).select('uid');

                let imapUpdates = 0;
                for (const email of emailsWithUid) {
                    try {
                        await addFlags(req.client, email.uid, ['\\Trash']);
                        imapUpdates++;
                    } catch (e) {
                        console.warn(`⚠️ Could not update IMAP flags for UID ${email.uid}:`, e.message);
                    }
                }

                res.json({
                    ok: true,
                    message: 'Emails moved to trash',
                    data: {
                        database: { modified: result.modifiedCount },
                        imap: { updated: imapUpdates },
                        totalEmails: emailIdsToProcess.length
                    }
                });
            }

        } catch (error) {
            console.error('❌ Email DELETE failed:', error.message);
            res.status(500).json({
                ok: false,
                message: 'Failed to delete emails',
                error: error.message
            });
        }
    }));

// ============================================================================
// SUPPORTING ENDPOINTS
// ============================================================================

// GET: Search emails (enhanced search)
router.get('/search', validateClient, wrapRoute(async (req, res) => {
    try {
        const { 
            q: query, 
            page = 1, 
            limit = 10,
            field = 'all' // 'all', 'subject', 'from', 'to', 'body' - CHANGED from 'in' to 'field'
        } = req.query;

        if (!query) {
            return res.status(400).json({
                ok: false,
                message: 'Search query (q) is required'
            });
        }

        const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
        const limitNum = Math.min(50, Math.max(1, parseInt(String(limit), 10) || 10));
        const skip = (pageNum - 1) * limitNum;
        
        // Build search query
        const searchConditions = { clientID: req.client.clientID };
        
        if (field === 'all' || !field) { // CHANGED from 'in' to 'field'
            searchConditions.$or = [
                { subject: { $regex: escapeRegex(query), $options: 'i' } },
                { from: { $regex: escapeRegex(query), $options: 'i' } },
                { to: { $regex: escapeRegex(query), $options: 'i' } },
                { text: { $regex: escapeRegex(query), $options: 'i' } },
                { html: { $regex: escapeRegex(query), $options: 'i' } }
            ];
        } else {
            // Only these fields can be searched one at a time. Any other value (e.g. clientID)
            // would replace the tenant filter above and expose other businesses' mail.
            const SEARCH_FIELDS = { subject: 'subject', from: 'from', to: 'to', body: 'text', text: 'text', html: 'html' };
            const searchField = SEARCH_FIELDS[String(field)];
            if (!searchField) {
                return res.status(400).json({ ok: false, message: 'Invalid search field' });
            }
            searchConditions[searchField] = { $regex: escapeRegex(query), $options: 'i' };
        }

        // Execute search
        const [messages, total] = await Promise.all([
            Email.find(searchConditions)
                .sort({ date: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean(),
            Email.countDocuments(searchConditions)
        ]);

        // Group by thread for better presentation
        const threadMap = new Map();
        messages.forEach(message => {
            const threadId = message.threadId;
            if (!threadMap.has(threadId)) {
                threadMap.set(threadId, {
                    threadId,
                    subject: message.subject.replace(/^Re:\s*/i, ''),
                    messages: [],
                    participants: new Set(),
                    lastDate: message.date,
                    messageCount: 0,
                    hasAttachments: false
                });
            }
            
            const thread = threadMap.get(threadId);
            thread.messages.push(message);
            thread.messageCount++;
            thread.participants.add(message.from);
            thread.participants.add(message.to);
            
            if (message.attachments?.length > 0) {
                thread.hasAttachments = true;
            }
            
            if (message.date > thread.lastDate) {
                thread.lastDate = message.date;
            }
        });

        const threads = Array.from(threadMap.values())
            .map(thread => ({
                ...thread,
                participants: Array.from(thread.participants).filter(p => p),
                snippet: thread.messages[0]?.text?.substring(0, 150) || ''
            }))
            .sort((a, b) => b.lastDate - a.lastDate);

        res.json({
            ok: true,
            data: {
                query,
                field, // CHANGED from 'in' to 'field'
                messages: {
                    data: messages,
                    total,
                    page: pageNum,
                    limit: limitNum,
                    pages: Math.ceil(total / limitNum) || 1
                },
                threads: {
                    data: threads,
                    total: threads.length
                },
                totalResults: total
            },
            clientID: req.client.clientID,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('❌ Search failed:', error.message);
        res.status(500).json({
            ok: false,
            message: 'Search failed',
            error: error.message
        });
    }
}));


// GET: Email statistics
router.get('/stats', validateClient, wrapRoute(async (req, res) => {
    try {
        const stats = await Email.aggregate([
            { $match: { clientID: req.client.clientID } },
            {
                $group: {
                    _id: null,
                    totalThreads: { $addToSet: '$threadId' },
                    totalMessages: { $sum: 1 },
                    unreadMessages: {
                        $sum: {
                            $cond: [
                                { $in: ['\\Seen', '$flags'] },
                                0,
                                1
                            ]
                        }
                    },
                    inboundMessages: {
                        $sum: {
                            $cond: [
                                { $eq: ['$direction', 'inbound'] },
                                1,
                                0
                            ]
                        }
                    },
                    outboundMessages: {
                        $sum: {
                            $cond: [
                                { $eq: ['$direction', 'outbound'] },
                                1,
                                0
                            ]
                        }
                    },
                    withAttachments: {
                        $sum: {
                            $cond: [
                                { $gt: [{ $size: '$attachments' }, 0] },
                                1,
                                0
                            ]
                        }
                    },
                    trashedMessages: {
                        $sum: {
                            $cond: [
                                { $in: ['\\Trash', '$flags'] },
                                1,
                                0
                            ]
                        }
                    },
                    spamMessages: {
                        $sum: {
                            $cond: [
                                { $in: ['\\Spam', '$flags'] },
                                1,
                                0
                            ]
                        }
                    }
                }
            },
            {
                $project: {
                    _id: 0,
                    totalThreads: { $size: '$totalThreads' },
                    totalMessages: 1,
                    unreadMessages: 1,
                    inboundMessages: 1,
                    outboundMessages: 1,
                    withAttachments: 1,
                    trashedMessages: 1,
                    spamMessages: 1,
                    readMessages: { $subtract: ['$totalMessages', '$unreadMessages'] }
                }
            }
        ]);

        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        const recentActivity = await Email.aggregate([
            {
                $match: {
                    clientID: req.client.clientID,
                    date: { $gte: thirtyDaysAgo }
                }
            },
            {
                $group: {
                    _id: {
                        $dateToString: { format: "%Y-%m-%d", date: "$date" }
                    },
                    count: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } },
            { $limit: 30 }
        ]);

        res.json({
            ok: true,
            data: {
                summary: stats[0] || {
                    totalThreads: 0,
                    totalMessages: 0,
                    unreadMessages: 0,
                    inboundMessages: 0,
                    outboundMessages: 0,
                    withAttachments: 0,
                    trashedMessages: 0,
                    spamMessages: 0,
                    readMessages: 0
                },
                recentActivity,
                timestamp: new Date().toISOString()
            },
            clientID: req.client.clientID
        });

    } catch (error) {
        console.error('❌ Stats fetch failed:', error.message);
        res.status(500).json({
            ok: false,
            message: 'Failed to fetch statistics',
            error: error.message
        });
    }
}));

// POST: Bulk operations
router.post('/batch', validateClient, wrapRoute(async (req, res) => {
    try {
        const { operations = [] } = req.body;

        if (!Array.isArray(operations) || operations.length === 0) {
            return res.status(400).json({
                ok: false,
                message: 'Operations array is required'
            });
        }

        const results = [];
        const errors = [];

        for (const op of operations) {
            try {
                let result;
                
                switch (op.action) {
                    case 'markRead': {
                        const validIds = normalizeIdList(op.ids).filter((id) => mongoose.Types.ObjectId.isValid(id));
                        if (!validIds.length) throw new Error('markRead requires valid MongoDB ids');
                        result = await Email.updateMany(
                            {
                                _id: { $in: validIds },
                                clientID: req.client.clientID
                            },
                            { $addToSet: { flags: '\\Seen' } }
                        );
                        break;
                    }
                    case 'markUnread': {
                        const validIds = normalizeIdList(op.ids).filter((id) => mongoose.Types.ObjectId.isValid(id));
                        if (!validIds.length) throw new Error('markUnread requires valid MongoDB ids');
                        result = await Email.updateMany(
                            {
                                _id: { $in: validIds },
                                clientID: req.client.clientID
                            },
                            { $pull: { flags: '\\Seen' } }
                        );
                        break;
                    }
                    case 'addLabel': {
                        const validIds = normalizeIdList(op.ids).filter((id) => mongoose.Types.ObjectId.isValid(id));
                        if (!validIds.length) throw new Error('addLabel requires valid MongoDB ids');
                        result = await Email.updateMany(
                            {
                                _id: { $in: validIds },
                                clientID: req.client.clientID
                            },
                            { $addToSet: { flags: { $each: op.labels || [op.label] } } }
                        );
                        break;
                    }
                    case 'removeLabel': {
                        const validIds = normalizeIdList(op.ids).filter((id) => mongoose.Types.ObjectId.isValid(id));
                        if (!validIds.length) throw new Error('removeLabel requires valid MongoDB ids');
                        result = await Email.updateMany(
                            {
                                _id: { $in: validIds },
                                clientID: req.client.clientID
                            },
                            { $pull: { flags: { $in: op.labels || [op.label] } } }
                        );
                        break;
                    }
                    case 'trash': {
                        const validIds = normalizeIdList(op.ids).filter((id) => mongoose.Types.ObjectId.isValid(id));
                        if (!validIds.length) throw new Error('trash requires valid MongoDB ids');
                        result = await Email.updateMany(
                            {
                                _id: { $in: validIds },
                                clientID: req.client.clientID
                            },
                            { $addToSet: { flags: '\\Trash' } }
                        );
                        break;
                    }
                        
                    default:
                        throw new Error(`Unknown action: ${op.action}`);
                }
                
                results.push({
                    action: op.action,
                    ids: op.ids,
                    modifiedCount: result.modifiedCount,
                    success: true
                });
                
            } catch (error) {
                errors.push({
                    action: op.action,
                    ids: op.ids,
                    error: error.message,
                    success: false
                });
                console.error(`❌ Batch operation failed for action ${op.action}:`, error.message);
            }
        }

        res.json({
            ok: true,
            data: {
                results,
                errors,
                totalOperations: operations.length,
                successful: results.length,
                failed: errors.length
            },
            clientID: req.client.clientID,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('❌ Batch operations failed:', error.message);
        res.status(500).json({
            ok: false,
            message: 'Batch operations failed',
            error: error.message
        });
    }
}));

// ============================================================================
// NEWSLETTER ROUTES
// ============================================================================

function mapDraftToCampaign(draft) {
    const doc = draft && typeof draft.toObject === 'function' ? draft.toObject() : draft;
    return {
        id: String(doc._id),
        name: doc.name || 'Untitled campaign',
        subject: doc.subject || '',
        content: doc.html || doc.text || '',
        status: doc.status || 'draft',
        scheduledFor: doc.scheduledFor ? new Date(doc.scheduledFor).toISOString() : undefined,
        sentAt: doc.sentAt ? new Date(doc.sentAt).toISOString() : undefined,
        recipientCount: doc.recipientCount || 0,
        lastSendError: doc.lastSendError || '',
        partlySent: wasInterrupted(doc),
    };
}

function plainTextToHtml(text) {
    if (!text) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br/>');
}

async function cancelNewsletterAgendaJob(jobId) {
    if (!jobId) return;
    try {
        const { getAgenda, isAgendaReady, JOB_NAMES } = require('../config/agenda');
        if (!isAgendaReady()) return;
        const agenda = getAgenda();
        const jobs = await agenda.jobs({
            name: JOB_NAMES.NEWSLETTER_CAMPAIGN,
            _id: jobId,
        });
        // Agenda may store ObjectId — also match by attrs
        if (jobs?.length) {
            await Promise.all(jobs.map((j) => j.remove()));
            return;
        }
        await agenda.cancel({
            name: JOB_NAMES.NEWSLETTER_CAMPAIGN,
            'data.draftId': String(jobId),
        });
    } catch (err) {
        console.warn('[newsletter] cancel agenda job:', err.message);
    }
}

async function scheduleNewsletterCampaignJob({ clientID, draftId, when }) {
    const { getAgenda, isAgendaReady, isSchedulerDisabled, JOB_NAMES } = require('../config/agenda');
    if (isSchedulerDisabled() || !isAgendaReady()) {
        const err = new Error(
            'Job scheduler is not running. Enable it on the server to schedule newsletters, or use Send Now.'
        );
        err.status = 503;
        throw err;
    }
    const agenda = getAgenda();
    await agenda.cancel({
        name: JOB_NAMES.NEWSLETTER_CAMPAIGN,
        'data.draftId': String(draftId),
        'data.clientID': String(clientID),
    });
    const job = agenda.create(JOB_NAMES.NEWSLETTER_CAMPAIGN, {
        clientID: String(clientID),
        draftId: String(draftId),
    });
    job.schedule(when);
    await job.save();
    return String(job.attrs._id);
}

// SEND NEWSLETTER TO SUBSCRIBERS
router.post('/newsletter/send', validateClientNewsletter, upload.array('attachments', 5), wrapRoute(async (req, res) => {
    const parseMaybeJson = (val, fallback) => {
        if (val == null || val === '') return fallback;
        if (Array.isArray(val)) return val;
        if (typeof val === 'object') return val;
        if (typeof val === 'string') {
            try {
                return JSON.parse(val);
            } catch {
                return val;
            }
        }
        return fallback;
    };

    const {
        subject,
        text,
        html
    } = req.body;

    const useSubscribers = req.body.useSubscribers !== 'false' && req.body.useSubscribers !== false;
    const enableTracking = req.body.enableTracking !== 'false' && req.body.enableTracking !== false;
    const customRecipients = parseMaybeJson(req.body.customRecipients, []);

    const attachments = (req.files || []).map(file => ({
        filename: file.originalname,
        content: file.buffer,
        contentType: file.mimetype || 'application/octet-stream'
    }));

    const promoTemplate = String(req.body.promoTemplate || '').trim().toLowerCase();
    const templateId = String(req.body.templateId || '').trim();
    const draftId = String(req.body.draftId || '').trim();
    const builderPayload = parseMaybeJson(req.body.builderPayload || req.body.payload, null);

    if (templateId && !isKnownTemplateId(templateId)) {
        return res.status(400).json({ ok: false, message: 'Unknown templateId' });
    }

    let htmlBody = html;
    let textBody = text;
    let resolvedSubject = subject;

    if (draftId) {
        const draft = await NewsletterDraft.findOne({
            _id: draftId,
            clientID: req.client.clientID,
            isDeleted: false,
        });
        if (!draft) {
            return res.status(404).json({ ok: false, message: 'Draft not found' });
        }
        if (!htmlBody) htmlBody = draft.html;
        if (!textBody) textBody = draft.text;
        if (!resolvedSubject) resolvedSubject = draft.subject;
    }

    const useServerPromo =
        !htmlBody &&
        (promoTemplate === 'one' ||
            promoTemplate === 'promo_one' ||
            promoTemplate === '1' ||
            templateId === 'promo_stack' ||
            templateId === 'khana_promo_stack');

    if (useServerPromo) {
        let rawPromo = req.body.promoPayload || builderPayload;
        if ((rawPromo == null || rawPromo === '') && Array.isArray(req.body.promoBlocks)) {
            rawPromo = { blocks: req.body.promoBlocks };
        } else if ((rawPromo == null || rawPromo === '') && req.body.promoBlocks != null && req.body.promoBlocks !== '') {
            rawPromo = parseMaybeJson(req.body.promoBlocks, null);
        }
        const payload = parsePromoPayload(rawPromo);
        if (!payload || !Array.isArray(payload.blocks) || payload.blocks.length === 0) {
            return res.status(400).json({
                ok: false,
                message:
                    'Server promo render requires promoPayload/builderPayload with blocks: [{ imageUrl, linkUrl?, alt? }], or send composed html from the builder',
            });
        }
        if (!payload.blocks.some((b) => isAllowedAssetUrl(b && b.imageUrl))) {
            return res.status(400).json({
                ok: false,
                message:
                    'Each block needs a safe imageUrl (https://, http://, or /public/uploads/...)',
            });
        }
        const templateOpts = {
          ...payload,
          companyName: req.client.companyName,
          logoUrl: req.client.emailLogoUrl,
          dashboardThemeColor: req.client.dashboardThemeColor,
        };
        htmlBody = buildPromotionalTemplateOneHtml(templateOpts);
        textBody = text || buildPromotionalTemplateOneText(templateOpts);
    } else if (htmlBody) {
        const validated = validateNewsletterHtml(htmlBody);
        if (!validated.ok) {
            return res.status(400).json({ ok: false, message: validated.error, warnings: validated.warnings });
        }
        htmlBody = validated.html;
        textBody = textBody || validated.text;
    }

    // Validate required fields
    if (!resolvedSubject || !htmlBody) {
        return res.status(400).json({ 
            ok: false, 
            message: 'Missing required fields: subject, and html (from builder, draftId, or promoTemplate one + promoPayload.blocks)' 
        });
    }

    try {
        const newsletterData = {
            subject: resolvedSubject,
            text: textBody || htmlBody.replace(/<[^>]*>/g, '').substring(0, 500),
            html: htmlBody,
            attachments,
            enableTracking,
            templateId: templateId || null,
            builderPayload: builderPayload || null,
        };

        const options = {
            useSubscribers,
            customRecipients: Array.isArray(customRecipients) ? customRecipients : []
        };

        let recipientEstimate = await NewsletterService.getSubscriberCount(req.client.clientID);
        if (!useSubscribers) {
            recipientEstimate = NewsletterService.parseRecipients(options.customRecipients).length;
        }

        const rateLimit = NewsletterService.checkRateLimit(req.client.clientID);
        const { batchSize, batchDelayMs, emailDelayMs } = NewsletterService.getDeliveryPacing();
        const totalBatches = Math.max(1, Math.ceil((recipientEstimate || 1) / batchSize));
        const estMs =
            (recipientEstimate || 0) * emailDelayMs + Math.max(0, totalBatches - 1) * batchDelayMs;
        const estMin = Math.max(1, Math.ceil(estMs / 60000));

        res.json({
            ok: true,
            message: 'Newsletter sending started',
            data: {
                recipientSource: useSubscribers ? 'subscribers' : 'custom',
                totalRecipients: recipientEstimate,
                totalBatches,
                estimatedTime: `~${estMin} min (sequential within each batch; see NEWSLETTER_* env)`,
                enableTracking,
                templateId: templateId || null,
                draftId: draftId || null,
                rateLimit: {
                    currentHour: rateLimit.hourly,
                    currentDay: rateLimit.daily
                }
            }
        });
        recordTeamActivityFromRequest(req, {
          category: 'email',
          action: 'newsletter.sent',
          summary: `Newsletter sent: "${resolvedSubject}" to ${recipientEstimate} recipient(s)`,
          metadata: { subject: resolvedSubject, recipientEstimate },
        });

        (async () => {
            try {
                const results = await NewsletterService.sendNewsletter(
                    req.client, 
                    newsletterData,
                    options
                );

                console.log(`✅ Newsletter completed:`, results);
                
            } catch (error) {
                console.error('💥 Newsletter processing failed:', error);
            }
        })();

    } catch (error) {
        console.error('❌ Newsletter setup failed:', error);
        res.status(400).json({ 
            ok: false, 
            message: error.message 
        });
    }
}));

// GET SUBSCRIBERS LIST
router.get('/newsletter/subscribers', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const { page = 1, limit = 50, activeOnly = 'false' } = req.query;
        const skip = (page - 1) * limit;
        const onlyActive = activeOnly === 'true' || activeOnly === true;

        const subscribers = await NewsletterService.getSubscribers(req.client.clientID, {
            skip: parseInt(skip),
            limit: parseInt(limit),
            activeOnly: onlyActive
        });

        const total = await NewsletterService.getSubscriberCount(req.client.clientID, onlyActive);

        res.json({
            ok: true,
            data: {
                subscribers,
                pagination: {
                    page: parseInt(page),
                    limit: parseInt(limit),
                    total,
                    pages: Math.ceil(total / limit)
                }
            }
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to fetch subscribers',
            error: error.message
        });
    }
}));

// ADD SINGLE SUBSCRIBER
router.post('/newsletter/subscribers', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const { email, name } = req.body || {};

        if (!email) {
            return res.status(400).json({
                ok: false,
                message: 'Email is required',
            });
        }

        if (!NewsletterService.isValidEmail(email)) {
            return res.status(400).json({
                ok: false,
                message: 'Invalid email address',
            });
        }

        const result = await NewsletterService.addSubscribers(req.client.clientID, [{ email, name }]);

        if (result.errors && result.errors.length > 0) {
            return res.status(500).json({
                ok: false,
                message: 'Failed to add subscriber',
                error: result.errors[0],
            });
        }

        const normalizedEmail = String(email).toLowerCase().trim();
        const subscriber = {
            id: normalizedEmail,
            email: normalizedEmail,
            name: name || '',
            subscribed: true,
            subscribedAt: new Date().toISOString(),
        };

        res.status(201).json({
            ok: true,
            data: subscriber,
            added: result.added,
            updated: result.updated,
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to add subscriber',
            error: error.message,
        });
    }
}));

// ADD SUBSCRIBERS IN BULK
router.post('/newsletter/subscribers/bulk', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const { subscribers } = req.body;

        if (!Array.isArray(subscribers) || subscribers.length === 0) {
            return res.status(400).json({
                ok: false,
                message: 'Subscribers array is required and cannot be empty'
            });
        }

        const result = await NewsletterService.addSubscribers(req.client.clientID, subscribers);

        res.json({
            ok: true,
            data: result
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to add subscribers',
            error: error.message
        });
    }
}));

// UNSUBSCRIBE EMAILS
router.post('/newsletter/subscribers/unsubscribe', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const { emails } = req.body;

        if (!Array.isArray(emails) || emails.length === 0) {
            return res.status(400).json({
                ok: false,
                message: 'Emails array is required and cannot be empty'
            });
        }

        const result = await NewsletterService.unsubscribeEmails(req.client.clientID, emails);

        res.json({
            ok: true,
            data: result
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to unsubscribe emails',
            error: error.message
        });
    }
}));

// GET SUBSCRIBER STATISTICS
router.get('/newsletter/subscribers/stats', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const totalSubscribers = await NewsletterService.getSubscriberCount(req.client.clientID, false);
        const activeSubscribers = await NewsletterService.getSubscriberCount(req.client.clientID, true);

        // Get subscription growth (last 30 days)
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        const recentSubscribers = await EmailSubscriber.countDocuments({
            clientID: req.client.clientID,
            dateSubscribed: { $gte: thirtyDaysAgo }
        });

        res.json({
            ok: true,
            data: {
                total: totalSubscribers,
                active: activeSubscribers,
                inactive: totalSubscribers - activeSubscribers,
                recent: recentSubscribers,
                activeRate: totalSubscribers > 0 ? ((activeSubscribers / totalSubscribers) * 100).toFixed(1) : 0
            }
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to get subscriber statistics',
            error: error.message
        });
    }
}));

// REACTIVATE INACTIVE SUBSCRIBERS (legacy imports / old default isActive:false)
router.post('/newsletter/subscribers/reactivate', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const reactivated = await NewsletterService.reactivateInactiveSubscribers(req.client.clientID);

        res.json({
            ok: true,
            data: { reactivated },
            message: reactivated > 0
                ? `${reactivated} subscriber(s) marked as active`
                : 'No inactive subscribers to reactivate',
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to reactivate subscribers',
            error: error.message,
        });
    }
}));

// GET RATE LIMIT STATUS
router.get('/newsletter/rate-limit', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const rateLimit = NewsletterService.getRateLimitStatus(req.client.clientID);
        
        res.json({
            ok: true,
            limits: rateLimit
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to get rate limit status',
            error: error.message
        });
    }
}));

// NEWSLETTER CAMPAIGNS (dashboard legacy UI — backed by newsletter drafts)
router.get('/newsletter/campaigns', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const drafts = await NewsletterDraft.find({
            clientID: req.client.clientID,
            isDeleted: false,
        })
            .sort({ updatedAt: -1 })
            .lean();

        res.json({
            ok: true,
            campaigns: drafts.map(mapDraftToCampaign),
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to fetch campaigns',
            error: error.message,
        });
    }
}));

router.post('/newsletter/campaigns', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const { name, subject, content } = req.body || {};
        const textBody = content || '';
        const htmlBody = plainTextToHtml(textBody);

        const draft = await NewsletterDraft.create({
            clientID: req.client.clientID,
            name: name || 'Untitled campaign',
            subject: subject || '',
            html: htmlBody,
            text: textBody,
            payload: {},
        });

        const campaign = mapDraftToCampaign(draft);
        res.status(201).json({ ok: true, ...campaign, data: campaign });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to create campaign',
            error: error.message,
        });
    }
}));

router.put('/newsletter/campaigns/:id', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const draft = await NewsletterDraft.findOne({
            _id: req.params.id,
            clientID: req.client.clientID,
            isDeleted: false,
        });

        if (!draft) {
            return res.status(404).json({ ok: false, message: 'Campaign not found' });
        }

        const { name, subject, content, status } = req.body || {};
        if (name != null) draft.name = name;
        if (subject != null) draft.subject = subject;
        if (content != null) {
            draft.text = content;
            draft.html = plainTextToHtml(content);
        }
        if (status === 'draft') {
            // no-op — drafts remain drafts until sent via /newsletter/send
        }

        await draft.save();
        const campaign = mapDraftToCampaign(draft);
        res.json({ ok: true, ...campaign, data: campaign });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to update campaign',
            error: error.message,
        });
    }
}));

/** Send a saved campaign now to all active subscribers. */
router.post('/newsletter/campaigns/:id/send', validateClientNewsletter, wrapRoute(async (req, res) => {
    const draft = await NewsletterDraft.findOne({
        _id: req.params.id,
        clientID: req.client.clientID,
        isDeleted: false,
    });
    if (!draft) {
        return res.status(404).json({ ok: false, message: 'Campaign not found' });
    }
    if (!draft.subject || !(draft.html || draft.text)) {
        return res.status(400).json({
            ok: false,
            message: 'Campaign needs a subject and content before sending',
        });
    }

    const estimate = await NewsletterService.getSubscriberCount(req.client.clientID, true);
    if (!estimate) {
        return res.status(400).json({
            ok: false,
            message: 'No active subscribers found. Add subscribers before sending.',
        });
    }

    if (draft.agendaJobId || draft.status === 'scheduled') {
        try {
            const { getAgenda, isAgendaReady, JOB_NAMES } = require('../config/agenda');
            if (isAgendaReady()) {
                await getAgenda().cancel({
                    name: JOB_NAMES.NEWSLETTER_CAMPAIGN,
                    'data.draftId': String(draft._id),
                    'data.clientID': req.client.clientID,
                });
            }
        } catch (_) {
            /* ignore */
        }
        draft.agendaJobId = '';
        draft.scheduledFor = null;
    }

    draft.status = 'sending';
    draft.lastSendError = '';
    await draft.save();

    const { batchSize, batchDelayMs, emailDelayMs } = NewsletterService.getDeliveryPacing();
    const totalBatches = Math.max(1, Math.ceil(estimate / batchSize));
    const estMs = estimate * emailDelayMs + Math.max(0, totalBatches - 1) * batchDelayMs;
    const estMin = Math.max(1, Math.ceil(estMs / 60000));

    res.json({
        ok: true,
        message: 'Newsletter sending started',
        data: {
            campaignId: String(draft._id),
            status: 'sent',
            recipients: estimate,
            estimatedCompletion: `~${estMin} min`,
            campaign: mapDraftToCampaign(draft),
        },
    });
    recordTeamActivityFromRequest(req, {
        category: 'email',
        action: 'newsletter.sent',
        summary: `Newsletter campaign sent: "${draft.subject}" to ${estimate} subscriber(s)`,
        metadata: { campaignId: String(draft._id), recipientEstimate: estimate },
    });

    (async () => {
        try {
            await processNewsletterCampaign(
                { clientID: req.client.clientID, draftId: String(draft._id) },
                { sendNow: true }
            );
        } catch (err) {
            console.error('[newsletter] campaign send failed:', err.message);
        }
    })();
}));

/** Schedule a saved campaign for later (Agenda job). */
router.post('/newsletter/campaigns/:id/schedule', validateClientNewsletter, wrapRoute(async (req, res) => {
    const draft = await NewsletterDraft.findOne({
        _id: req.params.id,
        clientID: req.client.clientID,
        isDeleted: false,
    });
    if (!draft) {
        return res.status(404).json({ ok: false, message: 'Campaign not found' });
    }
    if (!draft.subject || !(draft.html || draft.text)) {
        return res.status(400).json({
            ok: false,
            message: 'Campaign needs a subject and content before scheduling',
        });
    }

    const whenRaw = req.body?.scheduledFor || req.body?.sendAt;
    const when = whenRaw ? new Date(whenRaw) : null;
    if (!when || Number.isNaN(when.getTime())) {
        return res.status(400).json({
            ok: false,
            message: 'scheduledFor must be a valid date/time (ISO string)',
        });
    }
    if (when.getTime() < Date.now() + 30 * 1000) {
        return res.status(400).json({
            ok: false,
            message: 'Choose a time at least 30 seconds in the future, or use Send Now',
        });
    }

    const estimate = await NewsletterService.getSubscriberCount(req.client.clientID, true);
    if (!estimate) {
        return res.status(400).json({
            ok: false,
            message: 'No active subscribers found. Add subscribers before scheduling.',
        });
    }

    try {
        const jobId = await scheduleNewsletterCampaignJob({
            clientID: req.client.clientID,
            draftId: String(draft._id),
            when,
        });
        draft.status = 'scheduled';
        draft.scheduledFor = when;
        draft.agendaJobId = jobId;
        draft.recipientCount = estimate;
        draft.lastSendError = '';
        await draft.save();

        const campaign = mapDraftToCampaign(draft);
        res.json({
            ok: true,
            message: `Newsletter scheduled for ${when.toISOString()}`,
            data: {
                campaignId: String(draft._id),
                status: 'scheduled',
                recipients: estimate,
                scheduledFor: when.toISOString(),
                campaign,
            },
        });
        recordTeamActivityFromRequest(req, {
            category: 'email',
            action: 'newsletter.scheduled',
            summary: `Newsletter scheduled: "${draft.subject}" for ${when.toISOString()}`,
            metadata: { campaignId: String(draft._id), scheduledFor: when.toISOString() },
        });
    } catch (err) {
        return res.status(err.status || 500).json({
            ok: false,
            message: err.message || 'Failed to schedule newsletter',
        });
    }
}));

/** Cancel a scheduled campaign. */
router.delete('/newsletter/campaigns/:id/schedule', validateClientNewsletter, wrapRoute(async (req, res) => {
    const draft = await NewsletterDraft.findOne({
        _id: req.params.id,
        clientID: req.client.clientID,
        isDeleted: false,
    });
    if (!draft) {
        return res.status(404).json({ ok: false, message: 'Campaign not found' });
    }

    try {
        const { getAgenda, isAgendaReady, JOB_NAMES } = require('../config/agenda');
        if (isAgendaReady()) {
            await getAgenda().cancel({
                name: JOB_NAMES.NEWSLETTER_CAMPAIGN,
                'data.draftId': String(draft._id),
                'data.clientID': req.client.clientID,
            });
        }
    } catch (err) {
        console.warn('[newsletter] cancel schedule:', err.message);
    }

    draft.status = 'draft';
    draft.scheduledFor = null;
    draft.agendaJobId = '';
    await draft.save();

    res.json({
        ok: true,
        message: 'Schedule cancelled',
        data: { campaign: mapDraftToCampaign(draft) },
    });
}));

// GET NEWSLETTER STATISTICS
router.get('/newsletter/stats', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

        const stats = await Email.aggregate([
            {
                $match: {
                    clientID: req.client.clientID,
                    direction: 'outbound',
                    isNewsletter: true,
                    date: { $gte: thirtyDaysAgo }
                }
            },
            {
                $group: {
                    _id: {
                        $dateToString: { format: "%Y-%m-%d", date: "$date" }
                    },
                    count: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ]);

        const totalNewsletters = await Email.countDocuments({
            clientID: req.client.clientID,
            isNewsletter: true
        });

        // Get total emails sent via newsletter
        const totalNewsletterEmails = await Email.countDocuments({
            clientID: req.client.clientID,
            direction: 'outbound',
            isNewsletter: true
        });

        res.json({ 
            ok: true, 
            data: {
                stats,
                totalNewsletters,
                totalNewsletterEmails
            }
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to get newsletter statistics',
            error: error.message
        });
    }
}));

// Newsletter open tracking stats (requires Bearer — same as other /email routes)
router.get('/newsletter/opens/stats', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const data = await NewsletterService.getOpenStatsSummary(req.client.clientID, req.query);
        res.json({ ok: true, data, clientID: req.client.clientID });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to load newsletter open stats',
            error: error.message
        });
    }
}));

router.get('/newsletter/opens', validateClientNewsletter, wrapRoute(async (req, res) => {
    try {
        const data = await NewsletterService.listNewsletterOpens(req.client.clientID, req.query);
        res.json({ ok: true, data, clientID: req.client.clientID });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to list newsletter opens',
            error: error.message
        });
    }
}));

// Public: 1×1 tracking pixel (signed)
const NEWSLETTER_PIXEL_GIF = Buffer.from(
    'R0lGODlhAQABAIABAP///wAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
    'base64'
);

router.get('/newsletter/open.gif', wrapRoute(async (req, res) => {
    const { c, n, e, s } = req.query;
    const ok = NewsletterService.verifyOpenToken(c, n, e, s);
    if (ok) {
        try {
            await NewsletterService.recordOpen(c, n, e, req.get('user-agent') || '');
        } catch (err) {
            console.warn('Newsletter open log failed:', err.message);
        }
    }
    res.set('Content-Type', 'image/gif');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.send(NEWSLETTER_PIXEL_GIF);
}));

// Public: one-click unsubscribe (signed GET link from newsletter footer)
router.get('/newsletter/unsubscribe', wrapRoute(async (req, res) => {
    const { email, clientID, sig } = req.query;
    if (!email || !clientID || !sig || !NewsletterService.verifyUnsubscribeToken(clientID, email, sig)) {
        return res.status(400).type('html').send(
            '<html><body style="font-family:sans-serif;padding:2rem;text-align:center">' +
            '<h1>Invalid link</h1><p>This unsubscribe link is invalid or has expired.</p></body></html>'
        );
    }
    await EmailSubscriber.updateOne(
        { email: String(email).toLowerCase().trim(), clientID: String(clientID) },
        { $set: { isActive: false } }
    );
    return res.type('html').send(
        '<html><body style="font-family:sans-serif;padding:2rem;text-align:center">' +
        '<h1>You are unsubscribed</h1>' +
        '<p>You will no longer receive marketing emails from this list.</p>' +
        '</body></html>'
    );
}));

// Builder: templates, image upload, preview, drafts (HTML composed on dashboard)
// Mounted after specific /newsletter/* routes so subscribers/campaigns are not shadowed.
router.use('/newsletter', validateClientEmailBuilder, newsletterBuilderRouter);

// ============================================================================
// SUBSCRIBER MANAGEMENT ROUTES
// ============================================================================

// SUBSCRIBE email (public route - no auth required)
router.post('/subscribe', wrapRoute(async (req, res) => {
    try {
        const { email, name, clientID } = req.body;

        if (!email || !clientID) {
            return res.status(400).json({ 
                ok: false, 
                message: 'Email and clientID are required' 
            });
        }

        // Verify client exists
        const client = await Client.findOne({ clientID });
        if (!client) {
            return res.status(404).json({ 
                ok: false, 
                message: 'Client not found' 
            });
        }

        // Subscribe email
        const subscription = new EmailSubscriber({ 
            email, 
            name: name || '', 
            clientID,
            isActive: true 
        });
        
        await subscription.save();
        
        res.status(201).json({ 
            ok: true, 
            message: 'Subscription successful',
            data: { email, name, clientID }
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ 
                ok: false, 
                message: 'Email already subscribed' 
            });
        }
        res.status(500).json({ 
            ok: false, 
            message: 'Subscription failed', 
            error: error.message 
        });
    }
}));

// UNSUBSCRIBE email (public route - no auth required)
router.post('/unsubscribe', wrapRoute(async (req, res) => {
    try {
        const { email, clientID } = req.body;

        if (!email || !clientID) {
            return res.status(400).json({ 
                ok: false, 
                message: 'Email and clientID are required' 
            });
        }

        const result = await EmailSubscriber.updateOne(
            { email: email.toLowerCase(), clientID }, 
            { isActive: false }
        );

        if (result.modifiedCount === 0) {
            return res.status(404).json({ 
                ok: false, 
                message: 'Email not found in subscriptions' 
            });
        }

        res.json({ 
            ok: true, 
            message: 'Unsubscribed successfully',
            data: { email, clientID }
        });
    } catch (error) {
        res.status(500).json({ 
            ok: false, 
            message: 'Unsubscribe failed', 
            error: error.message 
        });
    }
}));

// EXPORT SUBSCRIBERS TO CSV
router.get('/subscribers/export', validateClient, wrapRoute(async (req, res) => {
    try {
        const { activeOnly = true } = req.query;
        
        const subscribers = await NewsletterService.getSubscribers(
            req.client.clientID, 
            { activeOnly: activeOnly !== 'false' }
        );

        // Convert to CSV format
        const csvData = subscribers.map(sub => ({
            name: sub.name,
            email: sub.address,
            dateSubscribed: sub.dateSubscribed.toISOString().split('T')[0],
            status: sub.isActive ? 'Active' : 'Inactive'
        }));

        // Set headers for CSV download
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=subscribers-${req.client.clientID}-${Date.now()}.csv`);

        // Create CSV content
        let csvContent = 'Name,Email,Date Subscribed,Status\n';
        csvContent += csvData.map(row => 
            `"${row.name}","${row.email}","${row.dateSubscribed}","${row.status}"`
        ).join('\n');

        res.send(csvContent);

    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Failed to export subscribers',
            error: error.message
        });
    }
}));

/**
 * GET /branding — current transactional email logo for this client
 */
router.get('/branding', validateClient, wrapRoute(async (req, res) => {
    const doc = await Client.findOne({ clientID: req.client.clientID }).select(
        'emailLogoUrl companyName dashboardThemeColor emailPrimaryColor'
    );
    const { resolveEmailBrand } = require('../helpers/emailDesignTokens');
    const brand = resolveEmailBrand(doc || req.client);
    res.json({
        ok: true,
        emailLogoUrl: (doc?.emailLogoUrl || '').trim(),
        companyName: doc?.companyName || req.client.companyName || '',
        dashboardThemeColor: (doc?.dashboardThemeColor || '').trim(),
        emailPrimaryColor: (doc?.emailPrimaryColor || '').trim(),
        effectivePrimaryColor: brand.primaryColor,
    });
}));

/**
 * PUT /branding/color — save email accent color (hex) or clear to use Khana default
 */
router.put('/branding/color', validateClient, wrapRoute(async (req, res) => {
    const raw = req.body?.emailPrimaryColor;
    const value = raw == null || raw === '' ? '' : String(raw).trim();

    if (value && !/^#[0-9a-fA-F]{3,8}$/.test(value)) {
        return res.status(400).json({
            ok: false,
            message: 'emailPrimaryColor must be a hex color (e.g. #2563eb) or empty to reset',
        });
    }

    await Client.updateOne(
        { clientID: req.client.clientID },
        { $set: { emailPrimaryColor: value } }
    );

    const { resolveEmailBrand } = require('../helpers/emailDesignTokens');
    const brand = resolveEmailBrand({
        emailPrimaryColor: value,
        dashboardThemeColor: req.client.dashboardThemeColor,
    });

    res.json({
        ok: true,
        message: value ? 'Email accent color saved' : 'Email accent color reset to default',
        emailPrimaryColor: value,
        effectivePrimaryColor: brand.primaryColor,
    });
}));

/**
 * POST /branding/preview — HTML preview of transactional email banner + sample body
 */
router.post('/branding/preview', validateClient, wrapRoute(async (req, res) => {
    const headline = String(req.body?.headline || 'Booking confirmed!').trim().slice(0, 120);
    const logoUrl = String(req.body?.logoUrl ?? req.client.emailLogoUrl ?? '').trim();
    const companyName = req.client.companyName || 'Your business';
    const { resolveEmailBrand } = require('../helpers/emailDesignTokens');
    const previewColor = String(req.body?.emailPrimaryColor ?? req.body?.primaryColor ?? '').trim();
    const brand = resolveEmailBrand({
        emailPrimaryColor: previewColor || req.client.emailPrimaryColor,
        dashboardThemeColor: req.client.dashboardThemeColor,
    });

    const bodyHtml = `
      <p style="margin:0 0 16px;">Hi Alex,</p>
      <p style="margin:0 0 16px;">This is a sample of how your automated emails will look to customers.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 20px;">
        <tr>
          <td style="padding:16px 18px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;font-size:14px;line-height:22px;color:#404d57;">
            <strong style="display:block;margin-bottom:8px;color:#111827;">Sample details</strong>
            Date: Tomorrow · 10:00 AM<br />
            Service: Consultation
          </td>
        </tr>
      </table>
      <p style="margin:0;">Warm regards,<br><strong>${String(companyName).replace(/</g, '')}</strong></p>
    `;

    const html = buildKhanaEmail({
        headline,
        title: `Email preview — ${companyName}`,
        preheader: `Preview of your ${companyName} transactional email.`,
        bodyHtml,
        brandName: companyName,
        logoUrl: logoUrl || undefined,
        showKhanaLogo: false,
        footerHtml: `Automated email from ${companyName}.`,
        primaryColor: brand.primaryColor,
    });

    res.json({ ok: true, html, emailLogoUrl: logoUrl, effectivePrimaryColor: brand.primaryColor });
}));

/**
 * POST /branding/logo — multipart field `logo`. Saves public URL on Client.emailLogoUrl
 */
router.post(
    '/branding/logo',
    validateClient,
    emailLogoUpload.single('logo'),
    wrapRoute(async (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                ok: false,
                message: 'Missing file field "logo" (multipart/form-data, max 2MB)',
            });
        }

        const { resolveEmailBrand } = require('../helpers/emailDesignTokens');
        const brand = resolveEmailBrand(req.client);

        const uploaded = await uploadEmailLogoImage(
            req.file.buffer,
            req.file.originalname,
            req.client.clientID,
            req,
            req.file.mimetype,
            { primaryColor: brand.primaryColor }
        );

        await Client.updateOne(
            { clientID: req.client.clientID },
            { $set: { emailLogoUrl: uploaded.url } }
        );

        res.json({
            ok: true,
            message: 'Email logo saved. It will appear in your automated customer emails.',
            emailLogoUrl: uploaded.url,
            logoUrl: uploaded.url,
            storage: uploaded.storage,
        });
    })
);

/**
 * DELETE /branding/logo — remove custom logo (banner falls back to company name text)
 */
router.delete('/branding/logo', validateClient, wrapRoute(async (req, res) => {
    await Client.updateOne({ clientID: req.client.clientID }, { $set: { emailLogoUrl: '' } });
    res.json({
        ok: true,
        message: 'Email logo removed. Automated emails will show your company name in the banner.',
        emailLogoUrl: '',
    });
}));

/**
 * POST /signature/image — multipart field `signature` (image). Saves HTML on Client.emailSignature
 * with a public `<img src>` URL for previews; outbound mail inlines the file from disk as a `cid:` attachment so Gmail always shows it (no fetch to localhost/private URLs).
 * Query: mode=append to keep existing HTML and add the image below it.
 */
router.post(
    '/signature/image',
    validateClient,
    signatureUpload.single('signature'),
    wrapRoute(async (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                ok: false,
                message: 'Missing file field "signature" (multipart/form-data, max 3MB)',
            });
        }

        const uploaded = await uploadSignatureImage(
            req.file.buffer,
            req.file.originalname,
            req.client.clientID,
            req,
            req.file.mimetype
        );
        const imgUrl = uploaded.url;

        const block = `<div class="crm-signature" style="margin-top:1em"><img src="${imgUrl}" alt="Signature" style="max-width:100%;height:auto" /></div>`;

        const doc = await Client.findOne({ clientID: req.client.clientID }).select('emailSignature');
        const prev = (doc?.emailSignature || '').trim();
        const append = String(req.query.mode || '').toLowerCase() === 'append' && prev;
        const emailSignature = append ? `${prev}\n${block}` : block;

        await Client.updateOne({ clientID: req.client.clientID }, { $set: { emailSignature } });

        res.json({
            ok: true,
            message: 'Signature saved on client profile; it will be appended to outgoing mail automatically.',
            emailSignature,
            imageUrl: imgUrl,
            storage: uploaded.storage,
        });
    })
);

// ============================================================================
// HEALTH CHECK ROUTE
// ============================================================================

// HEALTH CHECK
router.get('/health', validateClient, wrapRoute(async (req, res) => {
    try {
        const emailCount = await Email.countDocuments({ clientID: req.client.clientID });
        const subscriberCount = await NewsletterService.getSubscriberCount(req.client.clientID);
        const rateLimit = NewsletterService.getRateLimitStatus(req.client.clientID);

        // Get thread count
        const threadCount = await Email.aggregate([
            { $match: { clientID: req.client.clientID } },
            { $group: { _id: '$threadId' } },
            { $count: 'total' }
        ]);

        res.json({
            ok: true,
            data: {
                client: req.client.clientID,
                emails: {
                    total: emailCount,
                    inbox: await Email.countDocuments({ 
                        clientID: req.client.clientID, 
                        direction: 'inbound' 
                    }),
                    sent: await Email.countDocuments({ 
                        clientID: req.client.clientID, 
                        direction: 'outbound' 
                    })
                },
                threads: {
                    total: threadCount[0]?.total || 0
                },
                subscribers: {
                    total: subscriberCount,
                    active: await NewsletterService.getSubscriberCount(req.client.clientID, true)
                },
                rateLimit,
                timestamp: new Date().toISOString()
            }
        });
    } catch (error) {
        res.status(500).json({
            ok: false,
            message: 'Health check failed',
            error: error.message
        });
    }
}));

// ============================================================================
// CONTACT FORM ENDPOINT - Uses validateClient (requires token)
// ============================================================================

// ============================================================================
// CONTACT FORM ENDPOINT - Uses validateClient (requires token)
// ============================================================================

/**
 * POST /contact
 * Endpoint for contact forms from authenticated clients
 * Sends email to business and auto-reply to customer
 */
router.post('/contact', contactFormLimiter, validateContactClient, wrapRoute(async (req, res) => {
    try {
        const clip = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
        const name = clip(req.body.name, 120);
        const email = clip(req.body.email, 254);
        const phone = clip(req.body.phone, 40);
        const message = clip(req.body.message, 5000);
        const business = clip(req.body.business, 200);
        const websiteType = clip(req.body.websiteType, 100);
        const budget = clip(req.body.budget, 100);
        const timeline = clip(req.body.timeline, 100);
        const features = Array.isArray(req.body.features)
            ? req.body.features.filter((f) => typeof f === 'string').slice(0, 30).map((f) => f.slice(0, 80))
            : [];

        // Honeypot: a hidden "hp_field" input real visitors never see or fill; bots do. Pretend success.
        if (clip(req.body.hp_field, 200)) {
            return res.status(200).json({ ok: true, message: 'Thank you for contacting us. We will get back to you soon.' });
        }

        // Validate required fields
        if (!name || !email || !message) {
            return res.status(400).json({
                ok: false,
                message: 'Missing required fields. Name, email, and message are required.'
            });
        }

        // Basic email validation
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({
                ok: false,
                message: 'Invalid email format'
            });
        }

        // Build a comprehensive message including all fields
        let enhancedMessage = message;
        
        // Add additional fields to the message if they exist
        const additionalInfo = [];
        if (business) additionalInfo.push(`Business: ${business}`);
        if (websiteType) additionalInfo.push(`Website Type: ${websiteType}`);
        if (budget) additionalInfo.push(`Budget: ${budget}`);
        if (timeline) additionalInfo.push(`Timeline: ${timeline}`);
        if (features && features.length > 0) additionalInfo.push(`Features: ${features.join(', ')}`);
        
        if (additionalInfo.length > 0) {
            enhancedMessage = `${message}\n\n--- Additional Information ---\n${additionalInfo.join('\n')}`;
        }

        // Prepare contact data with default subject
        const contactData = {
            name,
            email,
            phone: phone || '',
            subject: 'Contact Form',
            message: enhancedMessage
        };

        // Send emails using the emailService
        await sendContactUsEmail(
            contactData,
            req.client.businessEmail,
            req.client.businessEmailPassword,
            req.client.companyName,
            req.client.emailSignature || '',
            req.client.clientID,
            req.client.emailLogoUrl || ''
        );

        // Return success response
        res.status(200).json({
            ok: true,
            message: 'Thank you for contacting us. We will get back to you soon.',
            data: {
                name,
                email,
                subject: 'Contact Form',
                timestamp: new Date().toISOString()
            }
        });

    } catch (error) {
        console.error('❌ Contact form submission failed:', error.message);
        // `details` reaches the alert email; browsers only get the generic message in production.
        res.status(500).json({
            ok: false,
            message: 'Failed to process your message. Please try again later.',
            details: `Contact form for ${req.client?.clientID}: ${error.message}`,
        });
    }
}));


// POST: Recalculate threads for a client (fix threading issues)
router.post('/rethread', validateClient, wrapRoute(async (req, res) => {
    try {
        console.log(`🔄 Recalculating threads for client: ${req.client.clientID}`);
        
        // Get all emails for this client
        const emails = await Email.find({ clientID: req.client.clientID })
            .select('remoteId messageId inReplyTo references clientID subject threadId')
            .sort({ date: 1 })
            .lean();

        let updatedCount = 0;
        let errors = [];

        for (const email of emails) {
            try {
                // Recompute threadId using latest logic
                const newThreadId = await Email.computeThreadId({
                    messageId: email.remoteId || email.messageId,
                    inReplyTo: email.inReplyTo,
                    references: email.references,
                    clientID: email.clientID
                });

                if (newThreadId !== email.threadId) {
                    await Email.updateOne(
                        { _id: email._id },
                        { 
                            $set: { 
                                threadId: newThreadId,
                                // Also fix isThreadStarter based on inReplyTo
                                isThreadStarter: !email.inReplyTo || email.inReplyTo.trim() === ''
                            }
                        }
                    );
                    updatedCount++;
                    console.log(`✅ Updated thread for: "${email.subject}"`);
                }
            } catch (error) {
                errors.push({ emailId: email._id, error: error.message });
                console.error(`❌ Failed to update thread for: "${email.subject}"`, error);
            }
        }

        // Update thread metadata for all threads
        const uniqueThreads = [...new Set(emails.map(e => e.threadId))];
        for (const threadId of uniqueThreads) {
            await Email.updateThreadMetadata(req.client.clientID, threadId);
        }

        res.json({
            ok: true,
            message: 'Thread recalculation complete',
            data: {
                totalEmails: emails.length,
                updated: updatedCount,
                errors: errors.length,
                errorDetails: errors
            }
        });

    } catch (error) {
        console.error('❌ Re-thread failed:', error.message);
        res.status(500).json({
            ok: false,
            message: 'Failed to recalculate threads',
            error: error.message
        });
    }
}));

module.exports = router;