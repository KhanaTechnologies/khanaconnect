// routes/votingCampaigns.js
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const multer = require('multer');
const { FIELD_NAME_LIMITS } = require('../helpers/uploadLimits');
const VotingCampaign = require('../models/VotingCampaign');
const Vote = require('../models/Vote');
const Customer = require('../models/customer');
const { body, validationResult } = require('express-validator');
const { wrapRoute } = require('../helpers/failureEmail');
const { ownedUpdate } = require('../helpers/safeUpdate');
const { escapeRegex } = require('../helpers/escapeRegex');
const { verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const { createDashboardAuth } = require('../helpers/dashboardAuth');
const {
  processVotingImageFile,
  unlinkLocalVotingImageByUrl,
  resolveLegacyVotingAssetUrl,
  FILE_TYPE_MAP,
} = require('../helpers/votingImageStorage');

function findPublicCampaignQuery(id, extra = {}) {
  const filter = { isDeleted: false, ...extra };
  if (mongoose.Types.ObjectId.isValid(String(id))) {
    filter.$or = [{ _id: id }, { campaignId: id }];
  } else {
    filter.campaignId = id;
  }
  return filter;
}

function findActivePublicCampaignQuery(id) {
  return findPublicCampaignQuery(id, { campaignStatus: 'active' });
}

function plainVotingImage(img) {
  if (!img) return null;
  if (typeof img.toObject === 'function') return img.toObject();
  if (typeof img.toJSON === 'function') return img.toJSON();
  return { ...img };
}

/** Serialize one stored voting image for API/dashboard (absolute URLs + isPrimary). */
function serializeStoredVotingImage(img, req) {
  const plain = plainVotingImage(img);
  if (!plain) return null;
  const url = resolveLegacyVotingAssetUrl(plain.url || plain.medium || plain.thumbnail, req);
  const thumbnail = resolveLegacyVotingAssetUrl(
    plain.thumbnail || plain.medium || plain.url,
    req
  );
  const medium = resolveLegacyVotingAssetUrl(plain.medium || plain.url, req);
  return {
    ...plain,
    url,
    thumbnail,
    medium,
    original: resolveLegacyVotingAssetUrl(plain.original || plain.url, req),
    caption: plain.caption || '',
    isPrimary: !!plain.isPrimary,
  };
}

function serializeItemImages(item, req) {
  const images = Array.isArray(item.images)
    ? item.images
        .map((img) => serializeStoredVotingImage(img, req))
        .filter((img) => img && (img.url || img.thumbnail || img.medium))
    : [];
  const primary =
    images.find((img) => img.isPrimary) ||
    images[0] ||
    null;
  const mainImage = resolveLegacyVotingAssetUrl(
    item.mainImage || item.displayImage || (primary && primary.url) || null,
    req
  );
  const thumbnail = resolveLegacyVotingAssetUrl(
    item.thumbnail || (primary && primary.thumbnail) || mainImage,
    req
  );
  return {
    images,
    // Product-style fields storefronts already know how to render
    image: mainImage,
    mainImage,
    displayImage: mainImage,
    thumbnail,
    hasImages: images.length > 0 || Boolean(mainImage),
  };
}

function withResolvedCampaignImages(campaignLike, req) {
  if (!campaignLike || typeof campaignLike !== 'object') return campaignLike;
  const obj =
    typeof campaignLike.toObject === 'function'
      ? campaignLike.toObject()
      : { ...campaignLike };

  if (Array.isArray(obj.items)) {
    obj.items = obj.items.map((item) => {
      const imageFields = serializeItemImages(item, req);
      return { ...item, ...imageFields };
    });
  }

  if (Array.isArray(obj.itemsWithImages)) {
    obj.itemsWithImages = obj.itemsWithImages.map((item) => {
      const imageFields = serializeItemImages(item, req);
      return { ...item, ...imageFields };
    });
  }

  if (Array.isArray(obj.itemsWithStats)) {
    obj.itemsWithStats = obj.itemsWithStats.map((item) => {
      const imageFields = serializeItemImages(item, req);
      return { ...item, ...imageFields };
    });
  }

  if (obj.media) {
    obj.media = {
      ...obj.media,
      coverImage: resolveLegacyVotingAssetUrl(obj.media.coverImage, req),
      gallery: Array.isArray(obj.media.gallery)
        ? obj.media.gallery.map((entry) => ({
            ...entry,
            url: resolveLegacyVotingAssetUrl(entry.url, req),
          }))
        : obj.media.gallery,
    };
  }

  if (obj.settings?.visualSettings?.defaultItemImage) {
    obj.settings = {
      ...obj.settings,
      visualSettings: {
        ...obj.settings.visualSettings,
        defaultItemImage: resolveLegacyVotingAssetUrl(
          obj.settings.visualSettings.defaultItemImage,
          req
        ),
      },
    };
  }

  return obj;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { ...FIELD_NAME_LIMITS, fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!FILE_TYPE_MAP[file.mimetype]) {
      req.fileValidationError = 'Invalid file type. Use JPEG or PNG.';
      return cb(new Error('Invalid file type'), false);
    }
    cb(null, true);
  },
});

function respondMulterError(err, req, res, next) {
  if (req.fileValidationError) {
    return res.status(400).json({ success: false, error: req.fileValidationError });
  }
  if (err) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Image too large (max 10MB)'
        : err.message || 'Upload failed';
    return res.status(400).json({ success: false, error: message });
  }
  return next();
}

function pickFirstUploadedFile(req, fieldNames) {
  if (req.file) return req.file;
  if (!req.files) return null;
  for (const name of fieldNames) {
    const list = req.files[name];
    if (list && list[0]) return list[0];
  }
  return null;
}

/** Accept common multipart field names used by different clients */
function acceptSingleUpload(fieldNames) {
  const fields = fieldNames.map((name) => ({ name, maxCount: 1 }));
  return (req, res, next) => {
    upload.fields(fields)(req, res, (err) => {
      if (err || req.fileValidationError) {
        return respondMulterError(err, req, res, () => {});
      }
      req.file = pickFirstUploadedFile(req, fieldNames);
      return next();
    });
  };
}

function acceptBulkUpload(fieldNames, maxCount = 10) {
  const fields = fieldNames.map((name) => ({ name, maxCount }));
  return (req, res, next) => {
    upload.fields(fields)(req, res, (err) => {
      if (err || req.fileValidationError) {
        return respondMulterError(err, req, res, () => {});
      }
      const collected = [];
      for (const name of fieldNames) {
        if (req.files && req.files[name]) {
          collected.push(...req.files[name]);
        }
      }
      req.files = collected.length ? collected : null;
      return next();
    });
  };
}

function unlinkProcessedImage(processedImage) {
  if (!processedImage) return;
  unlinkLocalVotingImageByUrl(processedImage.url);
}

const processImage = async (req, res, next) => {
  if (!req.file) return next();

  try {
    req.processedImage = await processVotingImageFile(req.file, req);
    return next();
  } catch (error) {
    console.error('Image processing error:', error);
    return res.status(400).json({
      success: false,
      error: error.message || 'Image upload failed',
    });
  }
};

const uploadCover = acceptSingleUpload(['coverImage', 'cover', 'image', 'file', 'photo']);
const uploadItemImage = acceptSingleUpload(['image', 'images', 'file', 'photo']);
const uploadItemImagesBulk = acceptBulkUpload(['images', 'files', 'image'], 10);

const COVER_UPLOAD_FIELDS = new Set(['coverImage', 'cover', 'campaignCover']);
const ITEM_IMAGE_FIELD_PATTERNS = [
  /^itemImages_(\d+)$/i,
  /^items\[(\d+)\]\[images\]$/i,
  /^items\[(\d+)\]\[image\]$/i,
  /^item_(\d+)_images$/i,
];

function isMultipartRequest(req) {
  return (req.headers['content-type'] || '').includes('multipart/form-data');
}

/** Optional multipart on POST / (cover + per-item images in one request) */
function acceptCampaignCreateUpload(req, res, next) {
  if (!isMultipartRequest(req)) {
    req.uploadedFiles = [];
    return next();
  }

  upload.any()(req, res, (err) => {
    if (err || req.fileValidationError) {
      return respondMulterError(err, req, res, () => {});
    }
    req.uploadedFiles = Array.isArray(req.files) ? req.files : [];
    return next();
  });
}

function parseJsonField(value, fieldName) {
  if (value == null || value === '') return undefined;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_e) {
    throw new Error(`Invalid JSON in "${fieldName}" field`);
  }
}

function parseCampaignCreateBody(req) {
  const raw = { ...req.body };

  for (const key of ['campaign', 'data', 'payload']) {
    if (typeof raw[key] === 'string' && raw[key].trim()) {
      const parsed = parseJsonField(raw[key], key);
      const { [key]: _drop, ...rest } = raw;
      return { ...parsed, ...rest };
    }
  }

  const body = { ...raw };
  if (body.items == null && body.options != null) body.items = body.options;
  if (body.items == null && body.votingItems != null) body.items = body.votingItems;
  if (typeof body.items === 'string') body.items = parseJsonField(body.items, 'items');
  if (typeof body.votingRules === 'string') body.votingRules = parseJsonField(body.votingRules, 'votingRules');
  if (typeof body.settings === 'string') body.settings = parseJsonField(body.settings, 'settings');
  if (typeof body.media === 'string') body.media = parseJsonField(body.media, 'media');
  if (typeof body.categories === 'string') body.categories = parseJsonField(body.categories, 'categories');
  if (typeof body.tags === 'string') body.tags = parseJsonField(body.tags, 'tags');

  if (typeof body.campaignType === 'string') {
    body.campaignType = body.campaignType.trim().toLowerCase();
  }

  if (Array.isArray(body.items)) {
    body.items = body.items.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const next = { ...item };
      if ((next.title == null || next.title === '') && next.name != null) {
        next.title = next.name;
      }
      return next;
    });
  }

  for (const dateKey of ['startDate', 'endDate']) {
    if (body[dateKey] == null || body[dateKey] === '') continue;
    const d = new Date(body[dateKey]);
    if (!Number.isNaN(d.getTime())) {
      body[dateKey] = d.toISOString();
    }
  }

  return body;
}

function parseCampaignCreateBodyMiddleware(req, res, next) {
  try {
    req.campaignPayload = parseCampaignCreateBody(req);
    // Always sync so express-validator sees parsed JSON fields (items/dates/etc).
    req.body = req.campaignPayload;
    return next();
  } catch (err) {
    console.warn(
      '🗳️ Voting campaign create body parse failed:',
      JSON.stringify({
        contentType: req.headers['content-type'] || null,
        bodyKeys: req.body && typeof req.body === 'object' ? Object.keys(req.body) : [],
        error: err.message,
      })
    );
    return res.status(400).json({ success: false, error: err.message });
  }
}

function groupCreateUploads(files) {
  const coverCandidates = [];
  const itemsByIndex = new Map();

  for (const file of files || []) {
    const name = file.fieldname || '';
    let itemIndex = null;

    for (const pattern of ITEM_IMAGE_FIELD_PATTERNS) {
      const match = name.match(pattern);
      if (match) {
        itemIndex = parseInt(match[1], 10);
        break;
      }
    }

    if (itemIndex !== null && !Number.isNaN(itemIndex)) {
      if (!itemsByIndex.has(itemIndex)) itemsByIndex.set(itemIndex, []);
      itemsByIndex.get(itemIndex).push(file);
      continue;
    }

    if (COVER_UPLOAD_FIELDS.has(name)) {
      coverCandidates.push(file);
    }
  }

  return {
    coverFile: coverCandidates[0] || null,
    itemsByIndex,
  };
}

function getPrimaryImageIndexForItem(body, itemIndex, item) {
  if (item && item.primaryImageIndex != null && item.primaryImageIndex !== '') {
    const n = parseInt(item.primaryImageIndex, 10);
    if (!Number.isNaN(n)) return Math.max(0, n);
  }
  const fieldKey = `primaryImageIndex_${itemIndex}`;
  if (body[fieldKey] != null && body[fieldKey] !== '') {
    const n = parseInt(body[fieldKey], 10);
    if (!Number.isNaN(n)) return Math.max(0, n);
  }
  return 0;
}

function imageDataFromProcessed(processed, order, isPrimary, caption = '') {
  return {
    url: processed.url,
    thumbnail: processed.thumbnail,
    medium: processed.url,
    original: processed.original,
    publicId: processed.filename,
    caption,
    isPrimary: !!isPrimary,
    order,
    dimensions: {
      width: processed.width || 0,
      height: processed.height || 0,
    },
    fileSize: processed.size,
    format: processed.format,
    uploadedAt: new Date(),
  };
}

function applyPrimaryToItem(item, primaryImageIndex = 0) {
  if (!item.images || item.images.length === 0) {
    item.mainImage = null;
    item.thumbnail = null;
    return;
  }

  const idx = Math.min(Math.max(0, primaryImageIndex), item.images.length - 1);
  item.images.forEach((img, i) => {
    img.isPrimary = i === idx;
    img.order = i;
  });

  const primary = item.images[idx];
  item.mainImage = primary.medium || primary.url;
  item.thumbnail = primary.thumbnail || null;
}

function normalizeExistingItemImages(images) {
  if (!Array.isArray(images)) return [];
  return images
    .filter((img) => img && typeof img.url === 'string' && img.url.trim())
    .map((img, i) => ({
      url: img.url.trim(),
      thumbnail: img.thumbnail || null,
      medium: img.medium || img.url.trim(),
      original: img.original || null,
      publicId: img.publicId || null,
      caption: img.caption || '',
      isPrimary: !!img.isPrimary,
      order: img.order != null ? img.order : i,
      dimensions: img.dimensions || {},
      fileSize: img.fileSize,
      format: img.format,
      uploadedAt: img.uploadedAt || new Date(),
    }));
}

async function processItemImagesForCreate(item, files, primaryImageIndex = 0, req) {
  const existing = normalizeExistingItemImages(item.images);
  const imageDataList = [...existing];

  for (const file of files || []) {
    const processed = await processVotingImageFile(file, req);
    imageDataList.push(
      imageDataFromProcessed(processed, imageDataList.length, false, '')
    );
  }

  item.images = imageDataList;
  applyPrimaryToItem(item, primaryImageIndex);
  return item;
}

function initializeCampaignItem(item) {
  return {
    ...item,
    images: Array.isArray(item.images) ? item.images : [],
    mainImage: item.mainImage || null,
    thumbnail: item.thumbnail || null,
    displaySettings: {
      imageFit: 'cover',
      showCaption: false,
      imageAspectRatio: '1:1',
      ...item.displaySettings,
    },
  };
}

const validateClient = createDashboardAuth('voting');

// Middleware to authenticate customer (for voting)
const validateCustomer = (req, res, next) => {
  const token = req.headers.authorization;
  if (!token || !token.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized - Customer token missing. Please sign in again.',
    });
  }

  const tokenValue = token.split(' ')[1];
  try {
    const { decoded } = verifyJwtWithAnySecret(jwt, tokenValue);
    const customerId = decoded.customerID || decoded.customerId;
    if (!customerId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden - Customer login required to vote',
      });
    }
    req.customerId = String(customerId);
    req.clientId = decoded.clientID || decoded.clientId;
    if (!req.clientId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden - Invalid customer token (missing client)',
      });
    }
    next();
  } catch (err) {
    const expired = err && err.name === 'TokenExpiredError';
    return res.status(401).json({
      success: false,
      error: expired
        ? 'Your session expired. Please sign in again to vote.'
        : 'Unauthorized - Invalid customer token. Please sign in again.',
    });
  }
};

// Validation rules
const campaignValidation = [
  body('title').notEmpty().withMessage('Campaign title is required'),
  body('description').notEmpty().withMessage('Description is required'),
  body('campaignType').isIn(['campaign', 'poll']).withMessage('Valid campaign type required (campaign or poll)'),
  body('startDate').isISO8601({ strict: false }).withMessage('Valid start date is required (ISO date)'),
  body('endDate').isISO8601({ strict: false }).withMessage('Valid end date is required (ISO date)'),
  body('items').isArray({ min: 2 }).withMessage('At least 2 voting items are required'),
  body('items.*.title').notEmpty().withMessage('Each item must have a title')
];

// ==================== VOTING CAMPAIGN MANAGEMENT ====================

function summarizeVotingCreateRequest(req, payload) {
  const items = Array.isArray(payload?.items) ? payload.items : null;
  return {
    contentType: req.headers['content-type'] || null,
    method: req.method,
    clientId: req.clientId || req.clientID || null,
    keys: payload && typeof payload === 'object' ? Object.keys(payload) : [],
    title: payload?.title ?? null,
    descriptionPresent: Boolean(payload?.description),
    campaignType: payload?.campaignType ?? null,
    startDate: payload?.startDate ?? null,
    endDate: payload?.endDate ?? null,
    itemsType: items ? 'array' : typeof payload?.items,
    itemsCount: items ? items.length : null,
    itemTitles: items
      ? items.slice(0, 10).map((item, i) => ({
          index: i,
          title: item?.title ?? null,
          name: item?.name ?? null,
          keys: item && typeof item === 'object' ? Object.keys(item) : [],
        }))
      : null,
    hasOptions: payload?.options != null,
    hasVotingItems: payload?.votingItems != null,
    uploadedFileCount: Array.isArray(req.uploadedFiles) ? req.uploadedFiles.length : 0,
    uploadedFields: Array.isArray(req.uploadedFiles)
      ? req.uploadedFiles.map((f) => f.fieldname).slice(0, 20)
      : [],
  };
}

// Create a new voting campaign (JSON or multipart with images)
router.post(
  '/',
  validateClient,
  acceptCampaignCreateUpload,
  parseCampaignCreateBodyMiddleware,
  campaignValidation,
  wrapRoute(async (req, res) => {
    const payload = req.campaignPayload || req.body;
    const summary = summarizeVotingCreateRequest(req, payload);
    console.log('🗳️ Voting campaign create request:', JSON.stringify(summary));

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      const validationErrors = errors.array();
      console.warn(
        '🗳️ Voting campaign create validation failed:',
        JSON.stringify({ summary, validationErrors })
      );
      return res.status(400).json({
        success: false,
        error: 'Invalid voting campaign payload',
        errors: validationErrors,
      });
    }

    payload.clientId = req.clientId;
    payload.createdBy = req.clientId;

    let startDate = new Date(payload.startDate);
    let endDate = new Date(payload.endDate);

    // Date-only pickers often send the same YYYY-MM-DD for start/end (both midnight UTC),
    // which previously failed start >= end. Treat same-day as through end-of-day.
    if (
      !Number.isNaN(startDate.getTime()) &&
      !Number.isNaN(endDate.getTime()) &&
      startDate >= endDate
    ) {
      const sameUtcDay =
        startDate.getUTCFullYear() === endDate.getUTCFullYear() &&
        startDate.getUTCMonth() === endDate.getUTCMonth() &&
        startDate.getUTCDate() === endDate.getUTCDate();
      if (sameUtcDay) {
        endDate = new Date(
          Date.UTC(
            startDate.getUTCFullYear(),
            startDate.getUTCMonth(),
            startDate.getUTCDate(),
            23,
            59,
            59,
            999
          )
        );
        payload.endDate = endDate.toISOString();
      }
    }

    if (startDate >= endDate) {
      console.warn(
        '🗳️ Voting campaign create rejected: end before start',
        JSON.stringify({
          startDate: payload.startDate,
          endDate: payload.endDate,
          startMs: startDate.getTime(),
          endMs: endDate.getTime(),
          summary,
        })
      );
      return res.status(400).json({
        success: false,
        error: 'End date must be after start date',
      });
    }

    const now = new Date();
    if (startDate <= now && endDate >= now) {
      payload.campaignStatus = 'active';
    } else if (startDate > now) {
      payload.campaignStatus = 'draft';
    }

    if (!payload.media) {
      payload.media = {};
    }

    const { coverFile, itemsByIndex } = groupCreateUploads(req.uploadedFiles || []);

    for (const [index] of itemsByIndex) {
      if (index < 0 || index >= payload.items.length) {
        return res.status(400).json({
          success: false,
          error: `Image field itemImages_${index} does not match any item (items length: ${payload.items.length})`,
        });
      }
    }

    payload.items = await Promise.all(
      payload.items.map(async (item, index) => {
        const initialized = initializeCampaignItem(item);
        const files = itemsByIndex.get(index) || [];
        const primaryImageIndex = getPrimaryImageIndexForItem(req.body, index, item);
        return processItemImagesForCreate(initialized, files, primaryImageIndex, req);
      })
    );

    if (coverFile) {
      const processedCover = await processVotingImageFile(coverFile, req);
      payload.media.coverImage = processedCover.url;
      payload.media.coverImagePublicId = processedCover.filename;
    }

    const campaign = new VotingCampaign(payload);
    await campaign.save();

    const data = withResolvedCampaignImages(
      {
        ...campaign.toObject(),
        itemsWithImages: campaign.itemsWithImages,
      },
      req
    );

  res.status(201).json({
    success: true,
    data,
    message: `${campaign.campaignType} created successfully`,
  });
  })
);

// Upload cover image for campaign
router.post('/:id/upload-cover', validateClient, uploadCover, processImage, wrapRoute(async (req, res) => {
  if (req.fileValidationError) {
    return res.status(400).json({
      success: false,
      error: req.fileValidationError
    });
  }

  if (!req.file && !req.processedImage) {
    return res.status(400).json({
      success: false,
      error: 'No image file provided'
    });
  }

  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    unlinkProcessedImage(req.processedImage);
    return res.status(404).json({
      success: false,
      message: 'Campaign not found'
    });
  }

  // Delete old cover image if exists
  if (campaign.media && campaign.media.coverImage) {
    unlinkLocalVotingImageByUrl(campaign.media.coverImage);
  }

  if (!campaign.media) {
    campaign.media = {};
  }

  // Update campaign with new cover image
  campaign.media.coverImage = req.processedImage.url;
  campaign.media.coverImagePublicId = req.processedImage.filename;
  await campaign.save();

  res.json({
    success: true,
    data: {
      coverImage: campaign.media.coverImage,
      thumbnail: req.processedImage.thumbnail,
      original: req.processedImage.original
    },
    message: 'Cover image uploaded successfully'
  });
}));

// ==================== VOTING ITEMS IMAGE MANAGEMENT ====================

// Upload image for a specific voting item
router.post('/:id/items/:itemId/images', validateClient, uploadItemImage, processImage, wrapRoute(async (req, res) => {
  if (req.fileValidationError) {
    return res.status(400).json({
      success: false,
      error: req.fileValidationError
    });
  }

  if (!req.processedImage) {
    return res.status(400).json({
      success: false,
      error: 'No image file provided or processing failed'
    });
  }

  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    unlinkProcessedImage(req.processedImage);
    return res.status(404).json({
      success: false,
      message: 'Campaign not found'
    });
  }

  const item = campaign.items.find(i => 
    i.itemId === req.params.itemId || i._id.toString() === req.params.itemId
  );
  
  if (!item) {
    unlinkProcessedImage(req.processedImage);
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  const imageData = imageDataFromProcessed(
    req.processedImage,
    item.images.length,
    item.images.length === 0,
    req.body.caption || ''
  );

  await campaign.addItemImage(item.itemId || item._id, imageData);

  if (req.body.setAsPrimary === 'true' || req.body.setAsPrimary === true) {
    await campaign.setPrimaryImage(item.itemId || item._id, imageData.url);
  }

  // Get updated item with images
  const updatedItem = campaign.getItemWithImages(item.itemId || item._id);
  const imageFields = serializeItemImages(updatedItem, req);
  const serializedUpload = serializeStoredVotingImage(imageData, req);

  res.status(201).json({
    success: true,
    data: {
      image: serializedUpload,
      item: {
        itemId: updatedItem.itemId,
        title: updatedItem.title,
        imageCount: imageFields.images.length,
        mainImage: imageFields.mainImage,
        thumbnail: imageFields.thumbnail,
        images: imageFields.images,
        hasImages: imageFields.hasImages
      }
    },
    message: 'Image uploaded successfully'
  });
}));

// Upload multiple images for an item
router.post('/:id/items/:itemId/images/bulk', validateClient, uploadItemImagesBulk, wrapRoute(async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'No images provided'
    });
  }

  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Campaign not found'
    });
  }

  const item = campaign.items.find(i => 
    i.itemId === req.params.itemId || i._id.toString() === req.params.itemId
  );
  
  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  const uploadedImages = [];
  const errors = [];

  // Process each image
  for (let i = 0; i < req.files.length; i++) {
    const file = req.files[i];
    try {
      const processed = await processVotingImageFile(file, req);

      const imageData = {
        url: processed.url,
        thumbnail: processed.thumbnail,
        medium: processed.url,
        original: processed.original,
        publicId: processed.filename,
        caption: req.body.captions ? req.body.captions[i] : '',
        isPrimary: item.images.length === 0 && uploadedImages.length === 0,
        order: item.images.length + uploadedImages.length,
        dimensions: {
          width: processed.width,
          height: processed.height,
        },
        fileSize: processed.size,
        format: processed.format,
      };

      await campaign.addItemImage(item.itemId || item._id, imageData);
      uploadedImages.push(imageData);
    } catch (error) {
      errors.push({ file: file.originalname, error: error.message });
    }
  }

  const updatedItem = campaign.getItemWithImages(item.itemId || item._id);

  res.json({
    success: true,
    data: {
      uploaded: uploadedImages,
      errors: errors,
      item: {
        itemId: updatedItem.itemId,
        title: updatedItem.title,
        totalImages: updatedItem.images.length,
        mainImage: updatedItem.mainImage,
        thumbnail: updatedItem.thumbnail,
        hasImages: updatedItem.hasImages
      }
    },
    message: `${uploadedImages.length} images uploaded successfully`
  });
}));

// Get all images for an item
router.get('/:id/items/:itemId/images', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Campaign not found'
    });
  }

  const item = campaign.getItemWithImages(req.params.itemId);
  
  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  const imageFields = serializeItemImages(item, req);

  res.json({
    success: true,
    data: {
      itemId: item.itemId,
      title: item.title,
      images: imageFields.images,
      mainImage: imageFields.mainImage,
      image: imageFields.image,
      displayImage: imageFields.displayImage,
      thumbnail: imageFields.thumbnail,
      imageCount: imageFields.images.length,
      hasImages: imageFields.hasImages,
    }
  });
}));

// Set primary image for an item
router.patch('/:id/items/:itemId/images/primary', validateClient, wrapRoute(async (req, res) => {
  const { imageUrl } = req.body;
  
  if (!imageUrl) {
    return res.status(400).json({
      success: false,
      error: 'Image URL is required'
    });
  }

  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Campaign not found'
    });
  }

  const item = campaign.items.find(i => 
    i.itemId === req.params.itemId || i._id.toString() === req.params.itemId
  );
  
  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  await campaign.setPrimaryImage(item.itemId || item._id, imageUrl);

  const updatedItem = campaign.getItemWithImages(item.itemId || item._id);
  const imageFields = serializeItemImages(updatedItem, req);

  res.json({
    success: true,
    message: 'Primary image set successfully',
    data: {
      itemId: updatedItem.itemId,
      primaryImage: imageFields.mainImage,
      mainImage: imageFields.mainImage,
      thumbnail: imageFields.thumbnail,
      images: imageFields.images,
      hasImages: imageFields.hasImages,
    }
  });
}));

// Delete image from item
router.delete('/:id/items/:itemId/images', validateClient, wrapRoute(async (req, res) => {
  const { imageUrl } = req.body;
  
  if (!imageUrl) {
    return res.status(400).json({
      success: false,
      error: 'Image URL is required'
    });
  }

  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Campaign not found'
    });
  }

  const item = campaign.items.find(i => 
    i.itemId === req.params.itemId || i._id.toString() === req.params.itemId
  );
  
  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  unlinkLocalVotingImageByUrl(imageUrl);

  await campaign.removeItemImage(item.itemId || item._id, imageUrl);

  const updatedItem = campaign.getItemWithImages(item.itemId || item._id);

  res.json({
    success: true,
    message: 'Image deleted successfully',
    data: {
      itemId: updatedItem.itemId,
      remainingImages: updatedItem.images.length,
      mainImage: updatedItem.mainImage,
      thumbnail: updatedItem.thumbnail,
      hasImages: updatedItem.hasImages
    }
  });
}));

// Reorder images for an item
router.patch('/:id/items/:itemId/images/reorder', validateClient, wrapRoute(async (req, res) => {
  const { imageUrls } = req.body;
  
  if (!imageUrls || !Array.isArray(imageUrls) || imageUrls.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'Image URLs array is required'
    });
  }

  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Campaign not found'
    });
  }

  const item = campaign.items.find(i => 
    i.itemId === req.params.itemId || i._id.toString() === req.params.itemId
  );
  
  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  await campaign.reorderImages(item.itemId || item._id, imageUrls);

  const updatedItem = campaign.getItemWithImages(item.itemId || item._id);

  const imageFields = serializeItemImages(updatedItem, req);

  res.json({
    success: true,
    message: 'Images reordered successfully',
    data: {
      itemId: updatedItem.itemId,
      images: imageFields.images,
    }
  });
}));

// Get all campaigns for client
router.get('/', validateClient, wrapRoute(async (req, res) => {
  const {
    status,
    campaignType,
    category,
    search,
    startDate,
    endDate,
    limit = 20,
    page = 1,
    sortBy = 'createdAt',
    sortOrder = 'desc'
  } = req.query;

  const filter = { 
    clientId: req.clientId,
    isDeleted: false 
  };

  if (status) filter.campaignStatus = status;
  if (campaignType) filter.campaignType = campaignType;
  if (category) filter.categories = { $in: [category] };
  if (search) {
    const searchRx = escapeRegex(search);
    filter.$or = [
      { title: { $regex: searchRx, $options: 'i' } },
      { description: { $regex: searchRx, $options: 'i' } }
    ];
  }
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) filter.createdAt.$gte = new Date(startDate);
    if (endDate) filter.createdAt.$lte = new Date(endDate);
  }

  const sort = {};
  sort[sortBy] = sortOrder === 'desc' ? -1 : 1;

  const skip = (page - 1) * limit;

  const campaigns = await VotingCampaign.find(filter)
    .sort(sort)
    .limit(parseInt(limit))
    .skip(skip);

  const total = await VotingCampaign.countDocuments(filter);

  // Heal denormalized counters from ballots (in-memory for list speed)
  await Promise.all(campaigns.map((c) => c.syncVoteCountsFromBallots({ persist: false })));

  // Add virtuals
  const campaignsWithVirtuals = campaigns.map(c => {
    const obj = c.toObject();
    obj.daysRemaining = c.daysRemaining;
    obj.hoursRemaining = c.hoursRemaining;
    obj.isExpired = c.isExpired;
    obj.campaignActive = c.campaignActive;
    obj.itemsWithStats = c.itemsWithStats;
    obj.itemsWithImages = c.itemsWithImages;
    return withResolvedCampaignImages(obj, req);
  });

  res.json({
    success: true,
    data: campaignsWithVirtuals,
    pagination: {
      page: parseInt(page),
      limit: parseInt(limit),
      total,
      pages: Math.ceil(total / limit)
    }
  });
}));

// Get campaigns by type
router.get('/type/:type', validateClient, wrapRoute(async (req, res) => {
  const { type } = req.params;
  
  if (!['campaign', 'poll'].includes(type)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid campaign type'
    });
  }

  const campaigns = await VotingCampaign.find({
    clientId: req.clientId,
    campaignType: type,
    isDeleted: false
  }).sort({ createdAt: -1 });

  const campaignsWithImages = campaigns.map(c =>
    withResolvedCampaignImages(
      {
        ...c.toObject(),
        itemsWithImages: c.itemsWithImages,
      },
      req
    )
  );

  res.json({
    success: true,
    data: campaignsWithImages,
    count: campaigns.length,
    type
  });
}));

// Get active voting campaigns
router.get('/active', validateClient, wrapRoute(async (req, res) => {
  const { type } = req.query;
  
  const campaigns = await VotingCampaign.findActiveByClient(req.clientId, type);

  await Promise.all(campaigns.map((c) => c.syncVoteCountsFromBallots({ persist: false })));
  
  const campaignsWithVirtuals = campaigns.map(c => {
    const obj = c.toObject();
    obj.daysRemaining = c.daysRemaining;
    obj.hoursRemaining = c.hoursRemaining;
    obj.itemsWithStats = c.itemsWithStats;
    obj.itemsWithImages = c.itemsWithImages;
    return withResolvedCampaignImages(obj, req);
  });

  res.json({
    success: true,
    data: campaignsWithVirtuals,
    count: campaigns.length
  });
}));

// Get single voting campaign by ID
router.get('/:id', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  await campaign.syncVoteCountsFromBallots();

  // Increment view count
  await campaign.incrementView();

  const campaignObject = campaign.toObject();
  campaignObject.daysRemaining = campaign.daysRemaining;
  campaignObject.hoursRemaining = campaign.hoursRemaining;
  campaignObject.isExpired = campaign.isExpired;
  campaignObject.campaignActive = campaign.campaignActive;
  campaignObject.itemsWithStats = campaign.itemsWithStats;
  campaignObject.itemsWithImages = campaign.itemsWithImages;
  campaignObject.winningItem = campaign.getWinningItem();

  res.json({
    success: true,
    data: withResolvedCampaignImages(campaignObject, req)
  });
}));

// Update campaign
router.put('/:id', validateClient, wrapRoute(async (req, res) => {
  // Don't allow changing campaign type
  if (req.body.campaignType) {
    delete req.body.campaignType;
  }

  const campaign = await VotingCampaign.findOneAndUpdate(
    { 
      _id: req.params.id, 
      clientId: req.clientId 
    },
    { ...ownedUpdate(req.body), updatedAt: new Date() },
    { returnDocument: 'after', runValidators: true }
  );

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  res.json({
    success: true,
    data: campaign,
    message: 'Campaign updated successfully'
  });
}));

// Update campaign status
router.patch('/:id/status', validateClient, wrapRoute(async (req, res) => {
  const { status } = req.body;
  
  if (!['draft', 'active', 'paused', 'ended', 'cancelled'].includes(status)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid status'
    });
  }

  const campaign = await VotingCampaign.findOneAndUpdate(
    { 
      _id: req.params.id, 
      clientId: req.clientId 
    },
    { campaignStatus: status, updatedAt: new Date() },
    { returnDocument: 'after' }
  );

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  res.json({
    success: true,
    data: campaign,
    message: `Campaign status updated to ${status}`
  });
}));

// Add item to campaign (JSON or multipart with item images)
router.post('/:id/items', validateClient, uploadItemImagesBulk, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false,
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found',
    });
  }

  let itemBody = req.body;
  if (typeof req.body.item === 'string') {
    try {
      itemBody = JSON.parse(req.body.item);
    } catch (_e) {
      return res.status(400).json({ success: false, error: 'Invalid JSON in "item" field' });
    }
  }

  const newItem = initializeCampaignItem({
    itemId: 'ITEM-' + Date.now() + '-' + Math.random().toString(36).substr(2, 8).toUpperCase(),
    ...itemBody,
    votesCount: 0,
  });

  const primaryImageIndex = getPrimaryImageIndexForItem(req.body, 0, itemBody);
  await processItemImagesForCreate(newItem, req.files || [], primaryImageIndex, req);

  campaign.items.push(newItem);
  await campaign.save();

  res.status(201).json({
    success: true,
    data: campaign.getItemWithImages(newItem.itemId),
    message: 'Item added successfully',
  });
}));

// Update item
router.put('/:id/items/:itemId', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  const item = campaign.items.find(i => 
    i.itemId === req.params.itemId || i._id.toString() === req.params.itemId
  );
  
  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  // Preserve images and votes
  const { images, votesCount, mainImage, thumbnail, ...updatableFields } = req.body;
  Object.assign(item, updatableFields);
  
  await campaign.save();

  res.json({
    success: true,
    data: campaign.getItemWithImages(item.itemId || item._id),
    message: 'Item updated successfully'
  });
}));

// Delete item (only if no votes)
router.delete('/:id/items/:itemId', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  const item = campaign.items.find(i => 
    i.itemId === req.params.itemId || i._id.toString() === req.params.itemId
  );
  
  if (!item) {
    return res.status(404).json({
      success: false,
      message: 'Item not found'
    });
  }

  if (item.votesCount > 0) {
    return res.status(400).json({
      success: false,
      error: 'Cannot delete item that has received votes'
    });
  }

  // Delete all images for this item
  if (item.images && item.images.length > 0) {
    item.images.forEach((image) => unlinkLocalVotingImageByUrl(image.url));
  }

  campaign.items = campaign.items.filter(i => 
    !(i.itemId === req.params.itemId || i._id.toString() === req.params.itemId)
  );
  
  await campaign.save();

  res.json({
    success: true,
    message: 'Item deleted successfully'
  });
}));

// Get campaign results
router.get('/:id/results', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  // Rebuild denormalized counters from ballots so Khana shows live totals
  const syncSummary = await campaign.syncVoteCountsFromBallots({
    persist: true,
    healBallotIds: true,
  });

  const results = campaign.getResults();
  if (Array.isArray(results.items)) {
    results.items = results.items.map((item) => ({
      ...item,
      itemId: item.itemId,
      title: item.title,
      votesCount: item.votesCount || 0,
      percentage:
        results.totalVotes > 0
          ? Math.round(((item.votesCount || 0) / results.totalVotes) * 100)
          : 0,
      isWinning: !!(item.isWinning && (item.votesCount || 0) > 0),
      displayImage: resolveLegacyVotingAssetUrl(item.displayImage, req),
      thumbnail: resolveLegacyVotingAssetUrl(item.thumbnail, req),
      mainImage: resolveLegacyVotingAssetUrl(item.mainImage, req),
    }));
  }
  // Get detailed vote stats
  const voteStats = await Vote.getCampaignStats(campaign._id);

  // Recent ballots with titles so Khana can show what was voted for
  const recentVotes = await Vote.find({
    campaignId: campaign._id,
    isDeleted: { $ne: true },
    $or: [
      { status: { $in: ['active', 'changed'] } },
      { status: { $exists: false } },
      { status: null },
    ],
  })
    .select('itemId itemTitle itemImageAtVote votedAt customerInfo status')
    .sort({ votedAt: -1 })
    .limit(50);

  res.json({
    success: true,
    data: {
      campaign: {
        id: campaign._id,
        title: campaign.title,
        type: campaign.campaignType,
        status: campaign.campaignStatus,
        totalVotes: campaign.totalVotes,
        uniqueVoters: campaign.uniqueVoters
      },
      results,
      voteStats,
      recentVotes,
      syncSummary,
    }
  });
}));

// Get campaign statistics
router.get('/:id/stats', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId,
    isDeleted: false
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  await campaign.syncVoteCountsFromBallots();

  // Get vote statistics
  const voteStats = await Vote.getCampaignStats(campaign._id);

  // Get voter list (paginated)
  const voters = await Vote.find({ 
    campaignId: campaign._id,
    isDeleted: false,
    status: { $in: ['active', 'changed'] },
  })
    .populate('customerId', 'customerFirstName customerLastName emailAddress')
    .select('-__v')
    .sort({ votedAt: -1 })
    .limit(100);

  res.json({
    success: true,
    data: {
      campaign: {
        id: campaign._id,
        title: campaign.title,
        type: campaign.campaignType,
        status: campaign.campaignStatus,
        views: campaign.views,
        totalVotes: campaign.totalVotes,
        uniqueVoters: campaign.uniqueVoters,
        startDate: campaign.startDate,
        endDate: campaign.endDate,
        daysRemaining: campaign.daysRemaining
      },
      voteStats,
      recentVoters: voters.map(v => ({
        voteId: v.voteId,
        customer: v.customerId,
        itemId: v.itemId,
        itemTitle: v.itemTitle,
        itemImage: v.itemImageAtVote,
        votedAt: v.votedAt
      }))
    }
  });
}));

// Duplicate campaign
router.post('/:id/duplicate', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne({
    _id: req.params.id,
    clientId: req.clientId
  });

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  const campaignData = campaign.toObject();
  delete campaignData._id;
  delete campaignData.__v;
  delete campaignData.campaignId;
  delete campaignData.createdAt;
  delete campaignData.updatedAt;
  delete campaignData.views;
  delete campaignData.totalVotes;
  delete campaignData.uniqueVoters;
  
  // Reset item votes but keep images
  campaignData.items = campaignData.items.map(item => ({
    ...item,
    votesCount: 0
  }));
  
  campaignData.title = `${campaignData.title} (Copy)`;
  campaignData.campaignStatus = 'draft';
  campaignData.startDate = new Date();
  campaignData.endDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

  const newCampaign = new VotingCampaign(campaignData);
  await newCampaign.save();

  res.status(201).json({
    success: true,
    data: newCampaign,
    message: 'Campaign duplicated successfully'
  });
}));

// Soft delete campaign
router.delete('/:id', validateClient, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOneAndUpdate(
    { 
      _id: req.params.id, 
      clientId: req.clientId 
    },
    { isDeleted: true, updatedAt: new Date() },
    { returnDocument: 'after' }
  );

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  // Soft delete all associated votes
  await Vote.updateMany(
    { campaignId: campaign._id },
    { isDeleted: true }
  );

  res.json({
    success: true,
    message: 'Campaign deleted successfully'
  });
}));

// ==================== PUBLIC VOTING ENDPOINTS ====================

// Get public campaign view
router.get('/public/:id', wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne(findActivePublicCampaignQuery(req.params.id));

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found or not active'
    });
  }

  await campaign.incrementView();

  // Prepare public data with images (product-style: images[] + mainImage/image)
  const publicData = {
    id: campaign._id,
    campaignId: campaign.campaignId,
    title: campaign.title,
    description: campaign.description,
    shortDescription: campaign.shortDescription,
    campaignType: campaign.campaignType,
    items: campaign.itemsWithImages.map(item => {
      const imageFields = serializeItemImages(item, req);
      return {
        itemId: item.itemId,
        _id: item.itemId,
        title: item.title,
        description: item.description,
        ...imageFields,
        icon: item.icon,
        votesCount: campaign.votingRules.resultsVisibility === 'public' ? item.votesCount : null,
        percentage: campaign.votingRules.resultsVisibility === 'public' ? 
          (campaign.totalVotes > 0 ? Math.round((item.votesCount / campaign.totalVotes) * 100) : 0) : null,
        displaySettings: item.displaySettings
      };
    }),
    startDate: campaign.startDate,
    endDate: campaign.endDate,
    daysRemaining: campaign.daysRemaining,
    hoursRemaining: campaign.hoursRemaining,
    totalVotes: campaign.votingRules.resultsVisibility === 'public' ? campaign.totalVotes : null,
    media: {
      coverImage: resolveLegacyVotingAssetUrl(campaign.media?.coverImage, req),
      gallery: Array.isArray(campaign.media?.gallery)
        ? campaign.media.gallery.map((entry) => ({
            ...entry,
            url: resolveLegacyVotingAssetUrl(entry.url, req),
          }))
        : campaign.media?.gallery
    },
    settings: {
      requireLogin: campaign.settings.requireLogin,
      showProgressBar: campaign.settings.showProgressBar,
      showLeaderboard: campaign.settings.showLeaderboard,
      visualSettings: {
        ...(campaign.settings.visualSettings || {}),
        defaultItemImage: resolveLegacyVotingAssetUrl(
          campaign.settings?.visualSettings?.defaultItemImage,
          req
        ),
      },
    },
    votingRules: {
      allowMultipleVotes: campaign.votingRules.allowMultipleVotes,
      maxVotesPerCustomer: campaign.votingRules.maxVotesPerCustomer,
      voteChangeAllowed: campaign.votingRules.voteChangeAllowed,
      resultsVisibility: campaign.votingRules.resultsVisibility
    }
  };

  res.json({
    success: true,
    data: publicData,
  });
}));

// Cast a vote
router.post('/public/:id/vote', validateCustomer, wrapRoute(async (req, res) => {
  const { itemId } = req.body;
  
  if (!itemId) {
    return res.status(400).json({
      success: false,
      error: 'Item ID is required'
    });
  }

  // Get campaign
  const campaign = await VotingCampaign.findOne(
    findPublicCampaignQuery(req.params.id, {
      clientId: req.clientId,
      campaignStatus: 'active',
    })
  );

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found or not active'
    });
  }

  // Check if campaign requires login
  if (campaign.settings.requireLogin && !req.customerId) {
    return res.status(401).json({
      success: false,
      error: 'Login required to vote'
    });
  }

  // Find the item
  const item = campaign.items.find(i => 
    i.itemId === itemId || i._id.toString() === itemId
  );
  
  if (!item) {
    return res.status(404).json({
      success: false,
      error: 'Voting item not found'
    });
  }

  // Get customer details (must belong to same tenant as the JWT)
  const customer = await Customer.findOne({
    _id: req.customerId,
    clientID: req.clientId
  });
  if (!customer) {
    return res.status(404).json({
      success: false,
      error: 'Customer not found'
    });
  }

  // Check if customer has already voted
  const hasVoted = await Vote.hasVoted(campaign._id, req.customerId);
  
  if (hasVoted && !campaign.votingRules.allowMultipleVotes) {
    // Check if they want to change their vote
    if (campaign.votingRules.voteChangeAllowed) {
      const existingVote = await Vote.findOne({
        campaignId: campaign._id,
        customerId: req.customerId,
        clientId: req.clientId,
        isDeleted: false,
        status: { $in: ['active', 'changed'] },
      });

      if (existingVote) {
        // Check if they're voting for the same item
        if (existingVote.itemId === itemId) {
          return res.status(400).json({
            success: false,
            error: 'You have already voted for this item',
            canChange: true
          });
        }

        // Get the item image
        const itemImage = item.mainImage || item.thumbnail || null;

        // Change the vote
        await existingVote.changeVote(item.itemId || item._id, item.title, itemImage);
        
        // Get updated campaign
        const updatedCampaign = await VotingCampaign.findById(campaign._id);
        
        return res.json({
          success: true,
          message: 'Your vote has been changed successfully',
          data: {
            voteId: existingVote.voteId,
            itemId: existingVote.itemId,
            itemTitle: existingVote.itemTitle,
            itemImage: existingVote.itemImageAtVote,
            votedAt: existingVote.votedAt,
            totalVotes: updatedCampaign.totalVotes,
            previousVotes: existingVote.previousVotes
          }
        });
      }
    }

    return res.status(400).json({
      success: false,
      error: 'You have already voted in this campaign',
      canChange: campaign.votingRules.voteChangeAllowed
    });
  }

  if (hasVoted && campaign.votingRules.allowMultipleVotes) {
    const voteCount = await Vote.getVoteCount(campaign._id, req.customerId);
    if (voteCount >= campaign.votingRules.maxVotesPerCustomer) {
      return res.status(400).json({
        success: false,
        error: `Maximum votes (${campaign.votingRules.maxVotesPerCustomer}) reached`
      });
    }
  }

  // Get item image for vote record (absolute URL, product-style)
  const itemImage = resolveLegacyVotingAssetUrl(
    item.mainImage ||
      (Array.isArray(item.images) && item.images[0]
        ? item.images[0].medium || item.images[0].url
        : null) ||
      item.thumbnail ||
      null,
    req
  );

  // Create new vote
  const customerEmail =
    (typeof customer.emailAddress === 'string' && customer.emailAddress) ||
    (customer.get && customer.get('emailAddress')) ||
    `customer-${req.customerId}@unknown.local`;

  const vote = new Vote({
    campaignId: campaign._id,
    itemId: String(item.itemId || item._id),
    itemTitle: item.title,
    itemImageAtVote: itemImage,
    customerId: req.customerId,
    customerInfo: {
      name: `${customer.customerFirstName || ''} ${customer.customerLastName || ''}`.trim() || 'Customer',
      email: String(customerEmail).toLowerCase(),
    },
    clientId: req.clientId,
    ipAddress: req.ip,
    userAgent: req.get('User-Agent'),
    source: req.body.source || 'web'
  });

  await vote.save();

  // Ensure counts are current even if post-save hook missed
  const updatedCampaign = await VotingCampaign.findById(campaign._id);

  res.status(201).json({
    success: true,
    message: 'Vote cast successfully',
    data: {
      voteId: vote.voteId,
      campaignId: campaign.campaignId,
      itemId: vote.itemId,
      itemTitle: vote.itemTitle,
      itemImage: itemImage,
      votedAt: vote.votedAt,
      totalVotes: updatedCampaign.totalVotes
    }
  });
}));

// Get customer's vote status
router.get('/public/:id/my-vote', validateCustomer, wrapRoute(async (req, res) => {
  const campaign = await VotingCampaign.findOne(
    findPublicCampaignQuery(req.params.id, {
      clientId: req.clientId,
    })
  );

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  const voteStatus = await VotingCampaign.checkCustomerVote(campaign._id, req.customerId);

  // If they have voted, get the item details including image
  let votedItem = null;
  if (voteStatus.hasVoted && voteStatus.vote) {
    const item = campaign.items.find(i => 
      i.itemId === voteStatus.vote.itemId || i._id.toString() === voteStatus.vote.itemId
    );
    
    if (item) {
      votedItem = {
        itemId: item.itemId || item._id,
        title: item.title,
        image: resolveLegacyVotingAssetUrl(item.mainImage || item.thumbnail, req),
        description: item.description,
        hasImages: item.images && item.images.length > 0
      };
    }
  }

  res.json({
    success: true,
    data: {
      campaignId: campaign.campaignId,
      campaignTitle: campaign.title,
      ...voteStatus,
      votedItem
    }
  });
}));

// Get customer's vote history
router.get('/customer/votes', validateCustomer, wrapRoute(async (req, res) => {
  const votes = await Vote.getCustomerVotes(req.customerId);

  // A vote from before pictures were stored with it: take the picture from the campaign.
  const campaignIds = votes.filter((v) => !v.itemImageAtVote && v.campaignId).map((v) => v.campaignId._id);
  const campaigns = campaignIds.length
    ? await VotingCampaign.find({ _id: { $in: campaignIds } }).select('items').lean()
    : [];
  const itemsByCampaign = new Map(campaigns.map((c) => [String(c._id), c.items || []]));

  const enhancedVotes = votes.map((vote) => {
    const item = (itemsByCampaign.get(String(vote.campaignId?._id)) || []).find(
      (i) => i.itemId === vote.itemId || String(i._id) === vote.itemId
    );
    return {
      ...vote.toObject(),
      itemImage: vote.itemImageAtVote || item?.mainImage || item?.thumbnail,
      campaignTitle: vote.campaignId?.title,
      campaignType: vote.campaignId?.campaignType
    };
  });

  res.json({
    success: true,
    data: enhancedVotes,
    count: enhancedVotes.length
  });
}));

// Cancel vote (if allowed)
router.delete('/public/:id/vote', validateCustomer, wrapRoute(async (req, res) => {
  const { reason } = req.body;

  const campaign = await VotingCampaign.findOne(
    findPublicCampaignQuery(req.params.id, {
      clientId: req.clientId,
      campaignStatus: 'active',
    })
  );

  if (!campaign) {
    return res.status(404).json({
      success: false,
      message: 'Voting campaign not found'
    });
  }

  const vote = await Vote.findOne({
    campaignId: campaign._id,
    customerId: req.customerId,
    clientId: req.clientId,
    isDeleted: false,
    status: { $in: ['active', 'changed'] },
  });

  if (!vote) {
    return res.status(404).json({
      success: false,
      error: 'No active vote found'
    });
  }

  // Check if vote change is allowed
  if (!campaign.votingRules.voteChangeAllowed) {
    return res.status(400).json({
      success: false,
      error: 'Vote cancellation is not allowed for this campaign'
    });
  }

  await vote.cancel(reason);

  res.json({
    success: true,
    message: 'Vote cancelled successfully'
  });
}));

// ==================== ANALYTICS ====================

// Get client voting statistics
router.get('/analytics/overview', validateClient, wrapRoute(async (req, res) => {
  const stats = await VotingCampaign.getClientStats(req.clientId);
  
  // Get overall vote activity
  const voteActivity = await Vote.aggregate([
    { $match: { clientId: req.clientId, isDeleted: false, status: 'active' } },
    { $group: {
      _id: {
        year: { $year: '$votedAt' },
        month: { $month: '$votedAt' },
        day: { $dayOfMonth: '$votedAt' }
      },
      count: { $sum: 1 }
    }},
    { $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1 } },
    { $limit: 30 }
  ]);

  // Get top performing campaigns
  const topCampaigns = await VotingCampaign.aggregate([
    { $match: { clientId: req.clientId, isDeleted: false } },
    { $project: {
      title: 1,
      campaignType: 1,
      totalVotes: 1,
      uniqueVoters: 1,
      views: 1,
      itemCount: { $size: '$items' },
      itemsWithImages: {
        $size: {
          $filter: {
            input: '$items',
            as: 'item',
            cond: { $gt: [{ $size: { $ifNull: ['$$item.images', []] } }, 0] }
          }
        }
      },
      conversionRate: {
        $cond: [
          { $gt: ['$views', 0] },
          { $multiply: [{ $divide: ['$totalVotes', '$views'] }, 100] },
          0
        ]
      }
    }},
    { $sort: { totalVotes: -1 } },
    { $limit: 10 }
  ]);

  // Get image statistics
  const imageStats = await VotingCampaign.aggregate([
    { $match: { clientId: req.clientId, isDeleted: false } },
    { $unwind: '$items' },
    { $project: {
      itemId: '$items.itemId',
      imageCount: { $size: { $ifNull: ['$items.images', []] } }
    }},
    { $group: {
      _id: null,
      totalItems: { $sum: 1 },
      itemsWithImages: { 
        $sum: { $cond: [{ $gt: ['$imageCount', 0] }, 1, 0] }
      },
      totalImages: { $sum: '$imageCount' }
    }}
  ]);

  res.json({
    success: true,
    data: {
      summary: stats,
      recentActivity: voteActivity,
      topCampaigns,
      imageStats: imageStats[0] || { totalItems: 0, itemsWithImages: 0, totalImages: 0 }
    }
  });
}));

module.exports = router;