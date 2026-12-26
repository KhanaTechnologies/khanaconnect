const express = require('express');
const Customer = require('../models/customer');
const Client = require('../models/client');
const Product = require('../models/product');
const WishList = require('../models/wishList');
const TrackingEvent = require('../models/TrackingEvent');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { sendVerificationEmail } = require('../utils/sendVerificationEmail');
const { sendResetPasswordEmail } = require('../utils/email');
const { sendCartReminderEmail } = require('../utils/cartReminderEmail');
const { wrapRoute } = require('../helpers/failureEmail');
const { clientEmailBrandingPayload } = require('../helpers/clientEmailBranding');
const { getJwtSecret, verifyJwtWithAnySecret } = require('../helpers/jwtSecret');
const { resolvePlatformAdmin } = require('../middleware/requireAdmin');
const { resolveSessionFromToken } = require('../helpers/teamAuth');
const router = express.Router();
const { findCustomerByEmail, replaceCustomerCart } = require('../helpers/customerCart');
const { encrypt, decrypt } = require('../helpers/encryption');
const {
  isClientSubscriptionActive,
  subscriptionBlockedResponse,
} = require('../helpers/clientSubscription');

// Rate limiter for login attempts
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Too many login attempts, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    // Shopper credential stuffing shows up here first. No email kept, only a hash.
    require('../helpers/securityEvents').recordSecurityEvent('auth.customer_login_rate_limited', {
      req,
      status: options.statusCode,
      detail: { email: req.body?.email },
    });
    res.status(options.statusCode).json(options.message);
  },
});

// Password-reset / verification emails: per-IP cap so the endpoints can't be used to
// spam inboxes or probe which emails have accounts.
const emailActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Same reply whether or not the email has an account (no account enumeration).
const RESET_SENT_MESSAGE = 'If an account exists for that email address, a password reset link has been sent.';
const VERIFY_SENT_MESSAGE = 'If that email address has an unverified account, a verification link has been sent.';

/** Reset tokens are stored hashed, so a database leak does not hand out working reset links. */
function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Enhanced token validation middleware
const validateTokenAndExtractClientID = (req, res, next) => {
  try {
    const token = req.headers.authorization;
    if (!token || !token.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Unauthorized - Token missing or invalid format' });
    }

    const tokenValue = token.split(' ')[1];
    try {
      const { decoded } = verifyJwtWithAnySecret(jwt, tokenValue);
      if (!decoded?.clientID) {
        return res.status(403).json({ error: 'Forbidden - Invalid token' });
      }
      req.clientID = decoded.clientID;
      req.authClaims = decoded;
      req.customerID = decoded.customerID ? String(decoded.customerID) : '';
      next();
    } catch (err) {
      console.error('Token verification error:', err);
      return res.status(403).json({ error: 'Forbidden - Invalid token' });
    }
  } catch (error) {
    console.error('Token validation error:', error);
    return res.status(401).json({ error: 'Unauthorized - Token validation failed' });
  }
};

async function requireStorefrontSubscription(req, res, next) {
  try {
    if (!req.clientID) {
      return res.status(401).json({ error: 'Client context missing' });
    }
    const client = await Client.findOne({ clientID: req.clientID }).select('role subscription clientID companyName');
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }
    if (!isClientSubscriptionActive(client)) {
      return subscriptionBlockedResponse(res, client);
    }
    req.storefrontClient = client;
    return next();
  } catch (err) {
    return res.status(500).json({ error: 'Subscription check failed', details: err.message });
  }
}

const validatePaidStorefrontToken = [validateTokenAndExtractClientID, requireStorefrontSubscription];

/** Staff = a team session whose member is still active on this tenant (re-checked, not trusted from the token). */
async function isStaffCustomerRequest(req) {
  const claims = req.authClaims || {};
  if (!claims.memberId) return false;
  const session = await resolveSessionFromToken(claims);
  return !!(session?.member && session.client.clientID === req.clientID);
}

async function requireStaffOrSelfCustomer(req, res, next) {
  if (await isStaffCustomerRequest(req)) return next();
  const selfId = String(req.customerID || '');
  if (!selfId) {
    return res.status(403).json({ error: 'Customer sign-in required' });
  }
  if (req.params.id && String(req.params.id) !== selfId) {
    return res.status(403).json({ error: 'You can only access your own account' });
  }
  return next();
}

async function requireStaffCustomerAccess(req, res, next) {
  if (await isStaffCustomerRequest(req)) return next();
  return res.status(403).json({ error: 'Staff sign-in required' });
}

// Admin check middleware
const requireAdmin = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    const { decoded } = verifyJwtWithAnySecret(jwt, token);

    // Platform-admin sessions only: shopper / storefront tokens of the admin client must not pass.
    if (!(await resolvePlatformAdmin(decoded))) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    req.clientID = decoded.clientID;
    next();
  } catch (error) {
    if (error && (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError')) {
      return res.status(403).json({ error: 'Invalid token' });
    }
    next(error);
  }
};

// Input validation middleware
const validateCustomerInput = (req, res, next) => {
  const { customerFirstName, customerLastName, emailAddress, password } = req.body;
  
  if (!customerFirstName || !customerLastName) {
    return res.status(400).json({ error: 'First name and last name are required' });
  }
  
  if (!emailAddress || !/\S+@\S+\.\S+/.test(emailAddress)) {
    return res.status(400).json({ error: 'Valid email address is required' });
  }
  
  if (password && password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters long' });
  }
  
  next();
};

// Email domain normalization function
const normalizeEmailDomain = (email) => {
  if (!email) return email;
  
  // Replace common domain variations with standard gmail.com
  return email
    .replace(/@gmail\.co\.za$/i, '@gmail.com')
    .replace(/@googlemail\.com$/i, '@gmail.com')
    .replace(/@gmai\.com$/i, '@gmail.com')
    .replace(/@gmal\.com$/i, '@gmail.com');
};

/**
 * Get wish lists for a specific customer inside the authenticated tenant.
 * Endpoint: GET /api/v1/customer/wishlists?customerID=<mongoId>
 */
router.get('/wishlists', validatePaidStorefrontToken, wrapRoute(async (req, res) => {
  let customerID = String(req.query.customerID || '').trim();
  if (!(await isStaffCustomerRequest(req))) {
    if (!req.customerID) {
      return res.status(403).json({ error: 'Customer sign-in required' });
    }
    customerID = req.customerID;
  }
  if (!customerID) {
    return res.status(400).json({ error: 'customerID query parameter is required' });
  }

  const customer = await Customer.findOne({ _id: customerID, clientID: req.clientID }).lean();
  if (!customer) {
    return res.status(404).json({ error: 'Customer not found for this client' });
  }

  const wishlists = await WishList.find({
    clientID: req.clientID,
    customerID,
  })
    .sort({ sortOrder: 1, updatedAt: -1 })
    .populate('items.product', 'name image countInStock price salePercentage saleEndDate')
    .lean();

  return res.json({
    success: true,
    clientID: req.clientID,
    customerID,
    count: wishlists.length,
    wishlists,
  });
}));

// --------------------
// CUSTOMER ENCRYPTION MIGRATION (Admin only)
// --------------------

/**
 * Migration endpoint to encrypt existing customer data
 * This should be run once when deploying encryption for the first time
 * Only accessible by admin users
 */
router.post('/migrate/encrypt-existing-data', requireAdmin, wrapRoute(async (req, res) => {
  try {
    const customers = await Customer.find({ clientID: req.clientID });
    const results = {
      total: customers.length,
      processed: 0,
      failed: 0,
      skipped: 0,
      details: []
    };

    for (const customer of customers) {
      try {
        let modified = false;
        const customerResult = {
          customerId: customer._id,
          email: customer.emailAddress, // This will show decrypted in logs - be careful!
          fields: []
        };

        // Check each field and encrypt if not already encrypted
        if (customer.emailAddress && !customer.emailAddress.includes(':')) {
          customer.emailAddress = customer.emailAddress; // Trigger setter
          modified = true;
          customerResult.fields.push('emailAddress');
        }

        if (customer.phoneNumber && customer.phoneNumber.toString && !customer.phoneNumber.toString().includes(':')) {
          customer.phoneNumber = customer.phoneNumber; // Trigger setter
          modified = true;
          customerResult.fields.push('phoneNumber');
        }

        if (customer.address && !customer.address.includes(':')) {
          customer.address = customer.address; // Trigger setter
          modified = true;
          customerResult.fields.push('address');
        }

        if (customer.city && !customer.city.includes(':')) {
          customer.city = customer.city; // Trigger setter
          modified = true;
          customerResult.fields.push('city');
        }

        if (customer.postalCode && !customer.postalCode.includes(':')) {
          customer.postalCode = customer.postalCode; // Trigger setter
          modified = true;
          customerResult.fields.push('postalCode');
        }

        // Save if modified
        if (modified) {
          await customer.save();
          results.processed++;
          customerResult.status = 'processed';
          customerResult.fieldsEncrypted = customerResult.fields.length;
        } else {
          results.skipped++;
          customerResult.status = 'skipped';
          customerResult.fieldsEncrypted = 0;
        }

        results.details.push(customerResult);
      } catch (customerError) {
        results.failed++;
        results.details.push({
          customerId: customer._id,
          email: customer.emailAddress,
          status: 'failed',
          error: customerError.message
        });
      }
    }

    res.json({
      success: true,
      message: 'Customer encryption migration completed',
      results
    });
  } catch (error) {
    console.error('Customer migration failed:', error);
    res.status(500).json({
      success: false,
      error: 'Migration failed',
      details: error.message
    });
  }
}));

// --------------------
// ENCRYPTION TESTING ENDPOINTS (Admin only)
// --------------------

// Test customer encryption (admin only)
router.get('/debug/encryption-test/:customerId', requireAdmin, wrapRoute(async (req, res) => {
  try {
    // Get raw data (bypassing getters)
    const customerRaw = await Customer.findOne({ 
      _id: req.params.customerId, 
      clientID: req.clientID 
    }).lean();

    // Get data with getters (automatically decrypted)
    const customerDecrypted = await Customer.findOne({ 
      _id: req.params.customerId, 
      clientID: req.clientID 
    });

    if (!customerRaw) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    res.json({
      success: true,
      raw_data: {
        emailAddress: customerRaw.emailAddress,
        phoneNumber: customerRaw.phoneNumber,
        address: customerRaw.address,
        city: customerRaw.city,
        postalCode: customerRaw.postalCode
      },
      decrypted_data: {
        emailAddress: customerDecrypted.emailAddress,
        phoneNumber: customerDecrypted.phoneNumber,
        address: customerDecrypted.address,
        city: customerDecrypted.city,
        postalCode: customerDecrypted.postalCode
      }
    });
  } catch (error) {
    console.error('Encryption test failed:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// Manual decrypt endpoint (admin only) - for debugging
router.post('/debug/decrypt', requireAdmin, wrapRoute(async (req, res) => {
  const { encryptedValue } = req.body;
  
  if (!encryptedValue) {
    return res.status(400).json({ error: 'encryptedValue is required' });
  }

  try {
    const decrypted = decrypt(encryptedValue);
    res.json({
      success: true,
      encrypted: encryptedValue,
      decrypted: decrypted
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: 'Decryption failed',
      details: error.message
    });
  }
}));

// Manual encrypt endpoint (admin only) - for debugging
router.post('/debug/encrypt', requireAdmin, wrapRoute(async (req, res) => {
  const { value } = req.body;
  
  if (!value) {
    return res.status(400).json({ error: 'value is required' });
  }

  try {
    const encrypted = encrypt(value);
    res.json({
      success: true,
      original: value,
      encrypted: encrypted
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: 'Encryption failed',
      details: error.message
    });
  }
}));

// --------------------
// CART MANAGEMENT ROUTES
// --------------------

/** Sync cart at checkout (guest or returning shopper) for abandonment tracking */
router.post('/cart/sync-checkout', validatePaidStorefrontToken, wrapRoute(async (req, res) => {
  const { emailAddress, customerFirstName, customerLastName, phoneNumber, items } = req.body;

  if (!emailAddress || !/\S+@\S+\.\S+/.test(emailAddress)) {
    return res.status(400).json({ error: 'Valid email address is required' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Cart items are required' });
  }

  const normalizedEmail = normalizeEmailDomain(emailAddress.toLowerCase());
  let customer = await findCustomerByEmail(Customer, req.clientID, normalizedEmail);

  if (!customer) {
    customer = new Customer({
      clientID: req.clientID,
      customerFirstName: customerFirstName || 'Guest',
      customerLastName: customerLastName || '',
      emailAddress: normalizedEmail,
      phoneNumber: phoneNumber || '',
      passwordHash: bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10),
      isVerified: false,
      preferences: {
        notificationPreferences: {
          cartReminders: true,
          promotions: true,
          restockAlerts: true,
        },
      },
      cartReminder: {
        reminderType: 'day',
        isActive: true,
        nextReminder: calculateNextReminder('day'),
      },
    });
  } else {
    if (customerFirstName) customer.customerFirstName = customerFirstName;
    if (customerLastName) customer.customerLastName = customerLastName;
    if (phoneNumber) customer.phoneNumber = phoneNumber;
    if (!customer.cartReminder?.isActive) {
      customer.cartReminder = customer.cartReminder || {};
      customer.cartReminder.isActive = true;
      customer.cartReminder.reminderType = customer.cartReminder.reminderType || 'day';
      customer.cartReminder.nextReminder = calculateNextReminder(
        customer.cartReminder.reminderType,
        customer.cartReminder.customHours
      );
    }
  }

  await replaceCustomerCart(customer, items, req.clientID);
  await customer.save();

  res.json({
    success: true,
    customerId: customer._id,
    cartSummary: {
      totalItems: customer.cart.reduce((sum, item) => sum + item.quantity, 0),
      totalValue: customer.cart.reduce((sum, item) => sum + item.price * item.quantity, 0),
    },
  });
}));

// ADD TO CART
router.post('/:id/cart', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { productId, quantity = 1, variant } = req.body;
    
    // Validate input
    if (!productId) {
      return res.status(400).json({ error: 'Product ID is required' });
    }

    if (quantity < 1) {
      return res.status(400).json({ error: 'Quantity must be at least 1' });
    }
    
    // Verify product exists, belongs to client, and is published (legacy docs without status count as published)
    const product = await Product.findOne({
      _id: productId,
      clientID: req.clientID,
      $or: [{ status: 'published' }, { status: { $exists: false } }, { status: null }],
    });
    if (!product) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // Check stock availability
    let availableStock = product.countInStock;
    if (variant && product.variants && product.variants.length > 0) {
      const variantOption = product.variants.find(v => 
        v.name === variant.name && v.values.some(val => val.value === variant.value)
      );
      if (variantOption) {
        const specificVariant = variantOption.values.find(v => v.value === variant.value);
        availableStock = specificVariant ? specificVariant.stock : product.countInStock;
      }
    }

    if (availableStock < quantity) {
      return res.status(400).json({ 
        error: 'Insufficient stock available',
        availableStock 
      });
    }

    const { catalogUnitPrice } = require('../helpers/productUnitPrice');
    const parsed = variant && typeof variant === 'object' ? variant : {};
    const finalPrice = catalogUnitPrice(product, parsed.name, parsed.value);
    const safeVariant = {
      name: String(parsed.name || ''),
      value: String(parsed.value || ''),
      price: finalPrice,
    };

    // Find existing item in cart
    const existingItemIndex = customer.cart.findIndex((item) =>
      item.productId.toString() === productId &&
      String(item.variant?.name || '') === safeVariant.name &&
      String(item.variant?.value || '') === safeVariant.value
    );
    
    if (existingItemIndex > -1) {
      // Update existing item
      const newQuantity = customer.cart[existingItemIndex].quantity + quantity;
      if (newQuantity > availableStock) {
        return res.status(400).json({ 
          error: 'Cannot add more than available stock',
          availableStock 
        });
      }
      customer.cart[existingItemIndex].quantity = newQuantity;
      customer.cart[existingItemIndex].lastAddedAt = new Date();
      customer.cart[existingItemIndex].price = finalPrice;
    } else {
      // Add new item
      customer.cart.push({
        productId,
        productName: product.productName,
        quantity,
        price: finalPrice,
        image: product.images && product.images[0] || '',
        category: product.category?.name || '',
        variant: safeVariant,
        addedAt: new Date(),
        lastAddedAt: new Date()
      });
    }

    customer.lastActivity = new Date();
    await customer.save();

    // Populate cart with product details for response
    const populatedCart = await Promise.all(
      customer.cart.map(async (item) => {
        try {
          const productDetails = await Product.findById(item.productId).select('productName images category countInStock');
          return {
            ...item.toObject(),
            product: productDetails
          };
        } catch (error) {
          console.error('Error populating product details:', error);
          return item.toObject();
        }
      })
    );

    res.json({ 
      success: true, 
      message: 'Item added to cart',
      cart: populatedCart,
      cartSummary: {
        totalItems: customer.cart.reduce((sum, item) => sum + item.quantity, 0),
        totalValue: customer.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0)
      }
    });
  } catch (error) {
    console.error('Error adding to cart:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// UPDATE CART ITEM QUANTITY
router.put('/:id/cart/:productId', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { quantity, variant } = req.body;
    
    if (quantity === undefined) {
      return res.status(400).json({ error: 'Quantity is required' });
    }

    const cartItem = customer.cart.find(item => 
      item.productId.toString() === req.params.productId && 
      JSON.stringify(item.variant) === JSON.stringify(variant || {})
    );
    
    if (!cartItem) return res.status(404).json({ error: 'Item not found in cart' });

    // Check stock availability only if increasing quantity
    if (quantity > cartItem.quantity) {
      const product = await Product.findOne({ _id: req.params.productId, clientID: req.clientID });
      if (!product) return res.status(404).json({ error: 'Product not found' });

      let availableStock = product.countInStock;
      if (variant && product.variants && product.variants.length > 0) {
        const variantOption = product.variants.find(v => 
          v.name === variant.name && v.values.some(val => val.value === variant.value)
        );
        if (variantOption) {
          const specificVariant = variantOption.values.find(v => v.value === variant.value);
          availableStock = specificVariant ? specificVariant.stock : product.countInStock;
        }
      }

      const quantityIncrease = quantity - cartItem.quantity;
      if (quantityIncrease > availableStock) {
        return res.status(400).json({ error: 'Cannot add more than available stock' });
      }
    }

    if (quantity <= 0) {
      // Remove item if quantity is 0 or less
      customer.cart = customer.cart.filter(item => 
        !(item.productId.toString() === req.params.productId && 
          JSON.stringify(item.variant) === JSON.stringify(variant || {}))
      );
    } else {
      cartItem.quantity = quantity;
    }

    customer.lastActivity = new Date();
    await customer.save();

    res.json({ 
      success: true, 
      message: 'Cart updated',
      cart: customer.cart,
      cartSummary: {
        totalItems: customer.cart.reduce((sum, item) => sum + item.quantity, 0),
        totalValue: customer.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0)
      }
    });
  } catch (error) {
    console.error('Error updating cart:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// REMOVE FROM CART
router.delete('/:id/cart/:productId', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { variant } = req.body;
    
    const initialCartLength = customer.cart.length;
    customer.cart = customer.cart.filter(item => 
      !(item.productId.toString() === req.params.productId && 
        JSON.stringify(item.variant) === JSON.stringify(variant || {}))
    );
    
    if (customer.cart.length === initialCartLength) {
      return res.status(404).json({ error: 'Item not found in cart' });
    }
    
    customer.lastActivity = new Date();
    await customer.save();

    res.json({ 
      success: true, 
      message: 'Item removed from cart',
      cart: customer.cart,
      cartSummary: {
        totalItems: customer.cart.reduce((sum, item) => sum + item.quantity, 0),
        totalValue: customer.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0)
      }
    });
  } catch (error) {
    console.error('Error removing from cart:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// CLEAR CART
router.delete('/:id/cart', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    customer.cart = [];
    customer.lastActivity = new Date();
    await customer.save();

    res.json({ 
      success: true, 
      message: 'Cart cleared' 
    });
  } catch (error) {
    console.error('Error clearing cart:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// GET CART
router.get('/:id/cart', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Populate cart with product details
    const populatedCart = await Promise.all(
      customer.cart.map(async (item) => {
        try {
          const product = await Product.findById(item.productId).select('productName images category countInStock salePercentage');
          return {
            ...item.toObject(),
            product: product,
            currentPrice: item.price,
            isOnSale: product && product.salePercentage > 0
          };
        } catch (error) {
          console.error('Error populating product:', error);
          return {
            ...item.toObject(),
            product: null,
            currentPrice: item.price,
            isOnSale: false
          };
        }
      })
    );

    res.json({ 
      cart: populatedCart,
      summary: {
        totalItems: customer.cart.reduce((sum, item) => sum + item.quantity, 0),
        totalValue: customer.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0),
        itemCount: customer.cart.length
      }
    });
  } catch (error) {
    console.error('Error getting cart:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// --------------------
// ORDER HISTORY ROUTES
// --------------------

// ADD ORDER TO HISTORY
router.post('/:id/orders', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { orderId, products, totalAmount, status = 'completed' } = req.body;

    // Validate required fields
    if (!orderId || !products || !totalAmount) {
      return res.status(400).json({ error: 'Order ID, products, and total amount are required' });
    }

    // Add order to history
    customer.orderHistory.push({
      orderId,
      products: products.map(p => ({
        productId: p.productId,
        productName: p.productName,
        quantity: p.quantity,
        price: p.price,
        image: p.image,
        category: p.category,
        variant: p.variant || {}
      })),
      totalAmount,
      status,
      orderDate: new Date()
    });

    // Update customer analytics
    customer.totalOrders += 1;
    customer.totalSpent += totalAmount;
    customer.lastActivity = new Date();
    
    // Initialize shopping habits if not exists
    if (!customer.preferences.shoppingHabits) {
      customer.preferences.shoppingHabits = {
        averageOrderValue: 0,
        favoriteProducts: [],
        typicalOrderInterval: 0,
        lastOrderDate: null
      };
    }

    const now = new Date();
    if (customer.preferences.shoppingHabits.lastOrderDate) {
      const lastOrder = new Date(customer.preferences.shoppingHabits.lastOrderDate);
      const daysBetween = (now - lastOrder) / (1000 * 60 * 60 * 24);
      
      // Update typical order interval (moving average)
      if (customer.preferences.shoppingHabits.typicalOrderInterval) {
        customer.preferences.shoppingHabits.typicalOrderInterval = 
          (customer.preferences.shoppingHabits.typicalOrderInterval + daysBetween) / 2;
      } else {
        customer.preferences.shoppingHabits.typicalOrderInterval = daysBetween;
      }
    }
    customer.preferences.shoppingHabits.lastOrderDate = now;
    
    // Update average order value
    customer.preferences.shoppingHabits.averageOrderValue = 
      customer.totalSpent / customer.totalOrders;
    
    // Update favorite products
    products.forEach(product => {
      if (product.productId && !customer.preferences.shoppingHabits.favoriteProducts.includes(product.productId)) {
        customer.preferences.shoppingHabits.favoriteProducts.push(product.productId);
      }
    });

    // Update favorite categories
    const categoryCount = {};
    products.forEach(product => {
      if (product.category) {
        categoryCount[product.category] = (categoryCount[product.category] || 0) + 1;
      }
    });
    
    customer.preferences.favoriteCategories = Object.entries(categoryCount)
      .sort(([,a], [,b]) => b - a)
      .slice(0, 3)
      .map(([category]) => category);

    // Clear cart after successful order
    customer.cart = [];

    await customer.save();

    res.json({ 
      success: true, 
      message: 'Order added to history',
      orderCount: customer.totalOrders,
      totalSpent: customer.totalSpent
    });
  } catch (error) {
    console.error('Error adding order:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// GET ORDER HISTORY
router.get('/:id/orders', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    res.json({ 
      orders: customer.orderHistory.sort((a, b) => new Date(b.orderDate) - new Date(a.orderDate)),
      summary: {
        totalOrders: customer.totalOrders,
        totalSpent: customer.totalSpent,
        averageOrderValue: customer.totalOrders > 0 ? customer.totalSpent / customer.totalOrders : 0
      }
    });
  } catch (error) {
    console.error('Error getting orders:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// --------------------
// CART REMINDER ROUTES
// --------------------

// SET CART REMINDER
router.post('/:id/cart-reminder', validatePaidStorefrontToken, requireStaffCustomerAccess, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { reminderType = 'day', isActive = true, customHours } = req.body;

    customer.cartReminder = {
      reminderType,
      isActive,
      lastSent: customer.cartReminder?.lastSent,
      nextReminder: calculateNextReminder(reminderType, customHours),
      customHours: customHours || customer.cartReminder?.customHours || 24
    };

    await customer.save();

    res.json({ 
      success: true, 
      message: 'Cart reminder settings updated',
      cartReminder: customer.cartReminder 
    });
  } catch (error) {
    console.error('Error setting cart reminder:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// SEND CART REMINDER MANUALLY
router.post('/:id/send-cart-reminder', validatePaidStorefrontToken, requireStaffCustomerAccess, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    if (customer.cart.length === 0) {
      return res.status(400).json({ error: 'Customer cart is empty' });
    }

    const client = await Client.findOne({ clientID: req.clientID });
    if (!client) return res.status(404).json({ error: 'Client not found' });

    await sendCartReminderEmail(customer, client);

    // Update reminder tracking
    customer.cartReminder.lastSent = new Date();
    customer.cartReminder.nextReminder = calculateNextReminder(
      customer.cartReminder.reminderType, 
      customer.cartReminder.customHours
    );
    await customer.save();

    res.json({ 
      success: true, 
      message: 'Cart reminder sent successfully' 
    });
  } catch (error) {
    console.error('Error sending cart reminder:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// --------------------
// CUSTOMER ANALYTICS ROUTES
// --------------------

// GET CUSTOMER SHOPPING HABITS
router.get('/:id/shopping-habits', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const habits = analyzeShoppingHabits(customer);

    res.json({ 
      success: true, 
      shoppingHabits: habits 
    });
  } catch (error) {
    console.error('Error getting shopping habits:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// GET CUSTOMER ANALYTICS OVERVIEW
router.get('/:id/analytics', validatePaidStorefrontToken, requireStaffOrSelfCustomer, wrapRoute(async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const analytics = generateCustomerAnalytics(customer);

    res.json({ 
      success: true, 
      analytics 
    });
  } catch (error) {
    console.error('Error getting customer analytics:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// --------------------
// CLIENT-WIDE ANALYTICS ROUTES
// --------------------

// GET CUSTOMER BEHAVIOR INSIGHTS
router.get('/analytics/behavior', validatePaidStorefrontToken, requireStaffCustomerAccess, wrapRoute(async (req, res) => {
  try {
    const { period = 'monthly' } = req.query; // weekly, monthly, yearly
    
    const customers = await Customer.find({ clientID: req.clientID });
    const insights = generateCustomerBehaviorInsights(customers, period);

    res.json({ 
      success: true, 
      period,
      insights 
    });
  } catch (error) {
    console.error('Error getting behavior insights:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// GET PRODUCT POPULARITY ANALYTICS
router.get('/analytics/products/popular', validatePaidStorefrontToken, requireStaffCustomerAccess, wrapRoute(async (req, res) => {
  try {
    const { limit = 10, period = 'all' } = req.query;
    
    const customers = await Customer.find({ clientID: req.clientID });
    const popularProducts = await analyzePopularProducts(customers, parseInt(limit), period);

    res.json({ 
      success: true, 
      popularProducts 
    });
  } catch (error) {
    console.error('Error getting popular products:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// GET CUSTOMER PURCHASE PATTERNS
router.get('/analytics/purchase-patterns', validatePaidStorefrontToken, requireStaffCustomerAccess, wrapRoute(async (req, res) => {
  try {
    const customers = await Customer.find({ clientID: req.clientID });
    const patterns = analyzePurchasePatterns(customers);

    res.json({ 
      success: true, 
      patterns 
    });
  } catch (error) {
    console.error('Error getting purchase patterns:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// GET CART ABANDONMENT ANALYTICS
router.get('/analytics/cart-abandonment', validatePaidStorefrontToken, requireStaffCustomerAccess, wrapRoute(async (req, res) => {
  try {
    const customers = await Customer.find({ 
      clientID: req.clientID,
      'cart.0': { $exists: true } // Customers with items in cart
    });

    const abandonmentStats = analyzeCartAbandonment(customers);

    res.json({
      success: true,
      abandonmentStats,
      ...abandonmentStats,
    });
  } catch (error) {
    console.error('Error getting cart abandonment stats:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
}));

// --------------------
// CUSTOMER AUTH ROUTES
// --------------------

// CREATE / REGISTER CUSTOMER
const registerCustomer = async (req, res) => {
  try {
    const client = await Client.findOne({ clientID: req.clientID });
    if (!client) return res.status(400).json({ error: 'Client not found' });

    // Normalize email domain during registration
    const normalizedEmail = normalizeEmailDomain(req.body.emailAddress.toLowerCase());

    // Since email is encrypted, we need to get all customers and compare
    const customers = await Customer.find({ clientID: req.clientID });
    let existingCustomer = null;
    
    for (const c of customers) {
      if (c.emailAddress.toLowerCase() === normalizedEmail) {
        existingCustomer = c;
        break;
      }
    }
    
    if (existingCustomer) {
      return res.status(409).json({ error: 'Customer with this email already exists' });
    }

    const newCustomer = new Customer({
      clientID: req.clientID,
      customerFirstName: req.body.customerFirstName,
      customerLastName: req.body.customerLastName,
      emailAddress: normalizedEmail, // Will be automatically encrypted by schema
      phoneNumber: req.body.phoneNumber, // Will be automatically encrypted by schema
      passwordHash: bcrypt.hashSync(req.body.password, 10),
      address: req.body.street ? `${req.body.street}${req.body.apartment ? `, ${req.body.apartment}` : ''}` : '',
      city: req.body.city || '',
      postalCode: req.body.postalCode || '',
      preferences: {
        notificationPreferences: {
          cartReminders: true,
          promotions: true,
          restockAlerts: true
        },
        shoppingHabits: {
          favoriteProducts: [],
          averageOrderValue: 0,
          typicalOrderInterval: 0
        }
      },
      cartReminder: {
        reminderType: 'day',
        isActive: true,
        nextReminder: calculateNextReminder('day')
      }
    });

    const savedCustomer = await newCustomer.save();

    // Generate verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    savedCustomer.emailVerificationToken = verificationToken;
    savedCustomer.emailVerificationExpires = Date.now() + 3600000; // 1 hour
    await savedCustomer.save();

    const verifyUrl = `${client.return_url}/verify-email/${verificationToken}`;

    try {
      await sendVerificationEmail(
        savedCustomer.emailAddress, // This will be automatically decrypted by getter
        verifyUrl, 
        client.businessEmail, // This will be automatically decrypted
        client.businessEmailPassword, // This will be automatically decrypted
        client.return_url, 
        client.companyName,
        client.emailSignature || '',
        clientEmailBrandingPayload(client),
        client,
        savedCustomer.phoneNumber
      );
    } catch (emailError) {
      console.error('Email failed to send:', emailError.message);
      // Don't fail the request if email fails
    }

    // Return customer without sensitive data
    const customerResponse = savedCustomer.toObject();
    delete customerResponse.passwordHash;
    delete customerResponse.emailVerificationToken;
    delete customerResponse.resetPasswordToken;

    res.status(201).json({
      success: true,
      message: 'Customer registered successfully',
      customer: customerResponse // All encrypted fields will be automatically decrypted by getters
    });
  } catch (error) {
    console.error('Error registering customer:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

router.post('/', validatePaidStorefrontToken, validateCustomerInput, registerCustomer);
router.post('/registration', validatePaidStorefrontToken, validateCustomerInput, registerCustomer);

// LOGIN CUSTOMER - Updated to handle encrypted email search
router.post('/login', loginLimiter, validatePaidStorefrontToken, async (req, res) => {
  try {
    const { emailAddress, password } = req.body;
    
    if (!emailAddress || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    // Normalize email domain for login
    const normalizedEmail = normalizeEmailDomain(emailAddress.toLowerCase());

    // Since email is encrypted, we need to get all customers and compare
    const customers = await Customer.find({ clientID: req.clientID });
    
    let customer = null;
    for (const c of customers) {
      if (c.emailAddress.toLowerCase() === normalizedEmail) {
        customer = c;
        break;
      }
    }

    if (!customer) {
      return res.status(401).json({ error: 'Invalid email address or password' });
    }

    const passwordMatch =
      customer.passwordHash &&
      typeof customer.passwordHash === 'string' &&
      bcrypt.compareSync(password, customer.passwordHash);
    if (!passwordMatch) {
      return res.status(401).json({ error: 'Invalid email address or password' });
    }

    // Check if email is verified
    if (!customer.isVerified) {
      // Auto-resend verification email if not verified
      const client = await Client.findOne({ clientID: req.clientID });
      if (client) {
        const verificationToken = crypto.randomBytes(32).toString('hex');
        customer.emailVerificationToken = verificationToken;
        customer.emailVerificationExpires = Date.now() + 3600000; // 1 hour
        await customer.save();

        const verifyUrl = `${client.return_url}/verify-email/${verificationToken}`;
        
        try {
          await sendVerificationEmail(
            customer.emailAddress, 
            verifyUrl, 
            client.businessEmail, 
            client.businessEmailPassword, 
            client.return_url, 
            client.companyName,
            client.emailSignature || '',
            clientEmailBrandingPayload(client),
            client,
            customer.phoneNumber
          );
        } catch (emailError) {
          console.error('Verification email failed to send:', emailError.message);
        }
      }

      return res.status(403).json({ 
        error: 'Please verify your email address before logging in. A new verification email has been sent to your email address.' 
      });
    }

    const token = jwt.sign({ 
      customerID: customer._id, 
      clientID: customer.clientID, 
      loginType: 'customer',
      isActive: true 
    }, getJwtSecret(), { 
      expiresIn: '7d' 
    });

    // Update last activity
    customer.lastActivity = new Date();
    await customer.save();

    // Return customer without sensitive data
    const customerResponse = customer.toObject();
    delete customerResponse.passwordHash;
    delete customerResponse.emailVerificationToken;
    delete customerResponse.resetPasswordToken;

    // After successful authentication
    const anonymousId = req.headers['x-anonymous-id'];
    if (anonymousId && customer) {
      // Convert anonymous user's events to authenticated
      TrackingEvent.convertAnonymousToAuthenticated(
        anonymousId,
        customer._id,
        req.clientID
      ).catch(err => console.error('Error converting anonymous user:', err));
    }

    // Track login event (non-fatal — must not block sign-in)
    try {
      const loginSessionId =
        (req.headers['x-session-id'] && String(req.headers['x-session-id']).trim()) ||
        (req.trackingSessionId && String(req.trackingSessionId).trim()) ||
        `login_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
      await TrackingEvent.create({
        clientID: req.clientID,
        customer: customer._id,
        sessionId: loginSessionId,
        eventType: 'USER_LOGIN',
        metadata: {
          ip: req.ip,
          userAgent: req.headers['user-agent'],
        },
        source: 'api',
      });
    } catch (trackErr) {
      console.error('Login tracking event failed (non-fatal):', trackErr.message);
    }

    res.json({
      success: true,
      message: 'Login successful',
      token, 
      customer: customerResponse 
    });
  } catch (error) {
    console.error('Error logging in:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// VERIFY EMAIL
router.post('/verify/:token', async (req, res) => {
  try {
    const customer = await Customer.findOne({
      emailVerificationToken: req.params.token,
      emailVerificationExpires: { $gt: Date.now() }
    });
    
    if (!customer) {
      return res.status(400).json({ error: 'Invalid or expired verification token' });
    }

    customer.isVerified = true;
    customer.emailVerificationToken = undefined;
    customer.emailVerificationExpires = undefined;
    customer.lastActivity = new Date();
    await customer.save();

    const token = jwt.sign({
      customerID: customer._id,
      clientID: customer.clientID,
      isActive: true,
    }, getJwtSecret(), {
      expiresIn: '7d',
    });

    const customerResponse = customer.toObject();
    delete customerResponse.passwordHash;
    delete customerResponse.emailVerificationToken;
    delete customerResponse.resetPasswordToken;

    res.json({
      success: true,
      message: 'Email verification successful',
      token,
      customer: customerResponse,
    });
  } catch (err) {
    console.error('Error verifying email:', err);
    res.status(500).json({ error: 'Error verifying email' });
  }
});

// RESEND VERIFICATION EMAIL
router.post('/resend-verification', emailActionLimiter, validatePaidStorefrontToken, async (req, res) => {
  try {
    const { emailAddress } = req.body;
    
    if (!emailAddress) {
      return res.status(400).json({ error: 'Email address is required' });
    }

    // Normalize email domain
    const normalizedEmail = normalizeEmailDomain(emailAddress.toLowerCase());

    // Find customer by email (iterate through decrypted emails)
    const customers = await Customer.find({ clientID: req.clientID });
    let customer = null;
    
    for (const c of customers) {
      if (c.emailAddress.toLowerCase() === normalizedEmail) {
        customer = c;
        break;
      }
    }
    
    if (!customer || customer.isVerified) {
      return res.json({ success: true, message: VERIFY_SENT_MESSAGE });
    }

    const client = await Client.findOne({ clientID: req.clientID });
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Generate new verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    customer.emailVerificationToken = verificationToken;
    customer.emailVerificationExpires = Date.now() + 3600000; // 1 hour
    await customer.save();

    const verifyUrl = `${client.return_url}/verify-email/${verificationToken}`;

    try {
      await sendVerificationEmail(
        customer.emailAddress, 
        verifyUrl, 
        client.businessEmail, 
        client.businessEmailPassword, 
        client.return_url, 
        client.companyName,
        client.emailSignature || '',
        clientEmailBrandingPayload(client),
        client,
        customer.phoneNumber
      );
    } catch (emailError) {
      console.error('Verification email failed to send:', emailError.message);
      return res.status(500).json({ error: 'Failed to send verification email' });
    }

    res.json({ 
      success: true,
      message: VERIFY_SENT_MESSAGE 
    });
  } catch (error) {
    console.error('Error resending verification:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// RESET PASSWORD REQUEST
router.post('/reset-password', emailActionLimiter, validatePaidStorefrontToken, async (req, res) => {
  try {
    const { emailAddress } = req.body;
    
    if (!emailAddress) {
      return res.status(400).json({ error: 'Email address is required' });
    }

    // Normalize email domain
    const normalizedEmail = normalizeEmailDomain(emailAddress.toLowerCase());

    // Find customer by email (iterate through decrypted emails)
    const customers = await Customer.find({ clientID: req.clientID });
    let customer = null;
    
    for (const c of customers) {
      if (c.emailAddress.toLowerCase() === normalizedEmail) {
        customer = c;
        break;
      }
    }
    
    if (!customer) {
      return res.json({ success: true, message: RESET_SENT_MESSAGE });
    }

    const client = await Client.findOne({ clientID: req.clientID });
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    customer.resetPasswordToken = hashResetToken(token); // the email carries the raw token
    customer.resetPasswordExpires = Date.now() + 3600000; // 1 hour
    await customer.save();

    const resetUrl = `${client.return_url}/reset-password/${token}`;
    
    try {
      await sendResetPasswordEmail(
        customer.emailAddress, 
        `${customer.customerFirstName} ${customer.customerLastName}`, 
        client.return_url, 
        resetUrl, 
        client.businessEmail, 
        client.businessEmailPassword, 
        client.companyName,
        client.emailSignature || '',
        clientEmailBrandingPayload(client),
        req.clientID
      );
    } catch (emailError) {
      console.error('Error sending reset password email:', emailError);
      return res.status(500).json({ error: 'Error sending reset email' });
    }

    res.json({ 
      success: true,
      message: RESET_SENT_MESSAGE 
    });
  } catch (err) {
    console.error('Error in reset password request:', err);
    res.status(500).json({ error: 'Error processing reset request' });
  }
});

// RESET PASSWORD
router.post('/reset-password/:token', emailActionLimiter, async (req, res) => {
  try {
    const { password } = req.body;
    
    if (typeof password !== 'string' || password.length < 6 || password.length > 200) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long' });
    }

    const rawToken = String(req.params.token || '');
    if (!/^[a-f0-9]{64}$/i.test(rawToken)) {
      return res.status(400).json({ error: 'Invalid or expired reset token' });
    }

    const customer = await Customer.findOne({ 
      resetPasswordToken: hashResetToken(rawToken), 
      resetPasswordExpires: { $gt: Date.now() } 
    });
    
    if (!customer) {
      return res.status(400).json({ error: 'Invalid or expired reset token' });
    }

    customer.passwordHash = bcrypt.hashSync(password, 10);
    customer.resetPasswordToken = undefined;
    customer.resetPasswordExpires = undefined;
    await customer.save();

    res.json({ 
      success: true,
      message: 'Password successfully updated' 
    });
  } catch (err) {
    console.error('Error resetting password:', err);
    res.status(500).json({ error: 'Error resetting password' });
  }
});

// --------------------
// CUSTOMER PROFILE ROUTES
// --------------------

// GET CUSTOMER BY ID
router.get('/:id', validatePaidStorefrontToken, requireStaffOrSelfCustomer, async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID })
      .select('-passwordHash -emailVerificationToken -resetPasswordToken');
    
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    
    res.json({
      success: true,
      customer // All encrypted fields will be automatically decrypted by getters
    });
  } catch (error) {
    console.error('Error getting customer:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET ALL CUSTOMERS
router.get('/', validatePaidStorefrontToken, requireStaffCustomerAccess, async (req, res) => {
  try {
    const customers = await Customer.find({ clientID: req.clientID })
      .select('-passwordHash -emailVerificationToken -resetPasswordToken');
    
    res.json({
      success: true,
      customers, // All encrypted fields will be automatically decrypted by getters
      count: customers.length
    });
  } catch (error) {
    console.error('Error getting customers:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// UPDATE CUSTOMER
router.put('/:id', validatePaidStorefrontToken, requireStaffOrSelfCustomer, async (req, res) => {
  try {
    const updates = { ...req.body };
    
    // Remove fields that shouldn't be updated directly
    delete updates._id;
    delete updates.passwordHash;
    delete updates.clientID;
    delete updates.emailVerificationToken;
    delete updates.resetPasswordToken;
    delete updates.totalOrders;
    delete updates.totalSpent;
    delete updates.customerSince;
    delete updates.isVerified;
    
    // Handle email update specially (check for duplicates)
    if (updates.emailAddress) {
      const normalizedEmail = normalizeEmailDomain(updates.emailAddress.toLowerCase());
      
      // Check if email is already taken by another customer
      const customers = await Customer.find({ 
        clientID: req.clientID,
        _id: { $ne: req.params.id }
      });
      
      let emailExists = false;
      for (const c of customers) {
        if (c.emailAddress.toLowerCase() === normalizedEmail) {
          emailExists = true;
          break;
        }
      }
      
      if (emailExists) {
        return res.status(409).json({ error: 'Email address is already in use' });
      }
      
      updates.emailAddress = normalizedEmail; // Will be encrypted by schema
    }

    const updatedCustomer = await Customer.findOneAndUpdate(
      { _id: req.params.id, clientID: req.clientID },
      { $set: updates },
      { new: true }
    ).select('-passwordHash -emailVerificationToken -resetPasswordToken');

    if (!updatedCustomer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    res.json({
      success: true,
      message: 'Customer updated successfully',
      customer: updatedCustomer
    });
  } catch (error) {
    console.error('Error updating customer:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE CUSTOMER
router.delete('/:id', validatePaidStorefrontToken, requireStaffOrSelfCustomer, async (req, res) => {
  try {
    const customer = await Customer.findOne({ _id: req.params.id, clientID: req.clientID });
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }

    await Customer.findByIdAndDelete(req.params.id);
    
    res.json({ 
      success: true, 
      message: 'Customer deleted successfully' 
    });
  } catch (error) {
    console.error('Error deleting customer:', error);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// CUSTOMER COUNT
router.get('/get/count', validatePaidStorefrontToken, requireStaffCustomerAccess, async (req, res) => {
  try {
    const customerCount = await Customer.countDocuments({ clientID: req.clientID });
    
    res.json({ 
      success: true, 
      count: customerCount 
    });
  } catch (error) {
    console.error('Error counting customers:', error);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
  }
});

// --------------------
// HELPER FUNCTIONS
// --------------------

function calculateNextReminder(reminderType, customHours = null) {
  const now = new Date();
  switch (reminderType) {
    case 'hour':
      return new Date(now.getTime() + 60 * 60 * 1000);
    case 'day':
      return new Date(now.getTime() + 24 * 60 * 60 * 1000);
    case 'week':
      return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    case 'month':
      return new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    case 'custom':
      return new Date(now.getTime() + (customHours || 24) * 60 * 60 * 1000);
    default:
      return new Date(now.getTime() + 24 * 60 * 60 * 1000);
  }
}

function analyzeShoppingHabits(customer) {
  const habits = {
    orderFrequency: customer.preferences.shoppingHabits?.typicalOrderInterval 
      ? `${customer.preferences.shoppingHabits.typicalOrderInterval.toFixed(1)} days` 
      : 'Not enough data',
    averageOrderValue: customer.preferences.shoppingHabits?.averageOrderValue || 0,
    favoriteCategories: customer.preferences.favoriteCategories || [],
    cartBehavior: {
      averageCartSize: customer.cart.length,
      cartValue: customer.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0),
      itemsInCart: customer.cart.length,
      frequentlyAdded: getFrequentlyAddedProducts(customer)
    },
    loyalty: {
      customerSince: customer.customerSince,
      totalOrders: customer.totalOrders,
      totalSpent: customer.totalSpent,
      customerValue: calculateCustomerValue(customer)
    },
    recentActivity: customer.lastActivity
  };

  return habits;
}

function generateCustomerAnalytics(customer) {
  return {
    basicInfo: {
      name: `${customer.customerFirstName} ${customer.customerLastName}`,
      email: customer.emailAddress, // Will be automatically decrypted
      memberSince: customer.customerSince,
      lastActivity: customer.lastActivity,
      totalOrders: customer.totalOrders
    },
    spending: {
      totalSpent: customer.totalSpent,
      averageOrderValue: customer.totalOrders > 0 ? customer.totalSpent / customer.totalOrders : 0,
      lifetimeValue: customer.totalSpent,
      monthlyAverage: calculateMonthlyAverage(customer)
    },
    currentCart: {
      itemCount: customer.cart.length,
      totalValue: customer.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0),
      items: customer.cart,
      abandonedValue: customer.cart.reduce((sum, item) => sum + (item.price * item.quantity), 0)
    },
    preferences: customer.preferences,
    shoppingHabits: analyzeShoppingHabits(customer)
  };
}

function generateCustomerBehaviorInsights(customers, period) {
  const now = new Date();
  let startDate;
  
  switch (period) {
    case 'weekly':
      startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      break;
    case 'monthly':
      startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      break;
    case 'yearly':
      startDate = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
      break;
    default:
      startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  }

  const recentCustomers = customers.filter(c => c.lastActivity >= startDate);
  const activeCustomers = customers.filter(c => c.cart.length > 0 || (c.orderHistory && c.orderHistory.length > 0));

  return {
    totalCustomers: customers.length,
    activeCustomers: activeCustomers.length,
    recentActivity: recentCustomers.length,
    averageCartSize: activeCustomers.length > 0 ? activeCustomers.reduce((sum, c) => sum + c.cart.length, 0) / activeCustomers.length : 0,
    averageOrderValue: activeCustomers.length > 0 ? activeCustomers.reduce((sum, c) => sum + c.totalSpent, 0) / activeCustomers.length : 0,
    cartAbandonmentRate: activeCustomers.length > 0 ? (activeCustomers.filter(c => c.cart.length > 0 && c.totalOrders === 0).length / activeCustomers.length) * 100 : 0,
    topCategories: getTopCategories(activeCustomers),
    customerRetention: calculateRetentionRate(customers, period),
    repeatPurchaseRate: calculateRepeatPurchaseRate(customers)
  };
}

async function analyzePopularProducts(customers, limit, period) {
  const productStats = {};

  // Calculate date filter based on period
  let dateFilter = new Date(0); // all time
  if (period !== 'all') {
    const now = new Date();
    if (period === 'weekly') dateFilter = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    else if (period === 'monthly') dateFilter = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    else if (period === 'yearly') dateFilter = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
  }

  for (const customer of customers) {
    // Count from order history (filtered by period)
    if (customer.orderHistory) {
      customer.orderHistory
        .filter(order => order.orderDate >= dateFilter)
        .forEach(order => {
          order.products.forEach(product => {
            if (!productStats[product.productId]) {
              productStats[product.productId] = {
                productId: product.productId,
                productName: product.productName,
                totalOrders: 0,
                totalQuantity: 0,
                totalRevenue: 0,
                inCarts: 0,
                uniqueCustomers: new Set()
              };
            }
            productStats[product.productId].totalOrders += 1;
            productStats[product.productId].totalQuantity += product.quantity;
            productStats[product.productId].totalRevenue += product.price * product.quantity;
            productStats[product.productId].uniqueCustomers.add(customer._id.toString());
          });
        });
    }

    // Count from current carts
    customer.cart.forEach(item => {
      if (!productStats[item.productId]) {
        productStats[item.productId] = {
          productId: item.productId,
          productName: item.productName,
          totalOrders: 0,
          totalQuantity: 0,
          totalRevenue: 0,
          inCarts: 0,
          uniqueCustomers: new Set()
        };
      }
      productStats[item.productId].inCarts += 1;
      productStats[item.productId].uniqueCustomers.add(customer._id.toString());
    });
  }

  // Convert sets to counts and fetch current product details
  const statsArray = Object.values(productStats).map(stat => ({
    ...stat,
    uniqueCustomerCount: stat.uniqueCustomers.size,
    uniqueCustomers: undefined // Remove the set from response
  }));

  // Sort by total revenue (most popular first)
  return statsArray
    .sort((a, b) => b.totalRevenue - a.totalRevenue)
    .slice(0, limit);
}

function analyzePurchasePatterns(customers) {
  const patterns = {
    frequentShoppers: customers.filter(c => c.totalOrders >= 5).length,
    highValueCustomers: customers.filter(c => c.totalSpent >= 1000).length,
    seasonalShoppers: analyzeSeasonalPatterns(customers),
    productAssociations: findProductAssociations(customers),
    timeBasedPatterns: analyzeTimeBasedPatterns(customers)
  };

  return patterns;
}

function analyzeCartAbandonment(customers) {
  const customersWithCart = customers.filter((c) => c.cart && c.cart.length > 0);
  const idleMs = 24 * 60 * 60 * 1000;
  const abandonedCarts = customersWithCart.filter((c) => {
    const idle =
      c.lastActivity && Date.now() - new Date(c.lastActivity).getTime() > idleMs;
    return idle || Number(c.totalOrders || 0) === 0;
  });

  const cartTotal = (customer) =>
    (customer.cart || []).reduce(
      (sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1),
      0
    );

  return {
    totalAbandonedCarts: abandonedCarts.length,
    abandonedCarts: abandonedCarts.length,
    totalCarts: customersWithCart.length,
    abandonmentRate:
      customersWithCart.length > 0
        ? (abandonedCarts.length / customersWithCart.length) * 100
        : 0,
    averageAbandonedCartValue:
      abandonedCarts.length > 0
        ? abandonedCarts.reduce((sum, c) => sum + cartTotal(c), 0) / abandonedCarts.length
        : 0,
    potentialRevenue: abandonedCarts.reduce((sum, c) => sum + cartTotal(c), 0),
    customersNeedingReminders: customersWithCart.filter(
      (c) =>
        c.cartReminder?.isActive &&
        (!c.cartReminder.lastSent || new Date() > c.cartReminder.nextReminder)
    ).length,
  };
}

function getFrequentlyAddedProducts(customer) {
  const productCount = {};
  if (customer.orderHistory) {
    customer.orderHistory.forEach(order => {
      order.products.forEach(product => {
        productCount[product.productId] = (productCount[product.productId] || 0) + 1;
      });
    });
  }

  return Object.entries(productCount)
    .sort(([,a], [,b]) => b - a)
    .slice(0, 5)
    .map(([productId, count]) => ({ productId, count }));
}

function calculateCustomerValue(customer) {
  if (!customer.customerSince) return customer.totalSpent;
  const monthsAsCustomer = Math.max(1, (new Date() - new Date(customer.customerSince)) / (30 * 24 * 60 * 60 * 1000));
  return customer.totalSpent / monthsAsCustomer;
}

function calculateMonthlyAverage(customer) {
  if (!customer.customerSince) return customer.totalSpent;
  const monthsAsCustomer = Math.max(1, (new Date() - new Date(customer.customerSince)) / (30 * 24 * 60 * 60 * 1000));
  return customer.totalSpent / monthsAsCustomer;
}

function getTopCategories(customers) {
  const categoryCount = {};
  
  customers.forEach(customer => {
    if (customer.orderHistory) {
      customer.orderHistory.forEach(order => {
        order.products.forEach(product => {
          if (product.category) {
            categoryCount[product.category] = (categoryCount[product.category] || 0) + 1;
          }
        });
      });
    }
  });

  return Object.entries(categoryCount)
    .sort(([,a], [,b]) => b - a)
    .slice(0, 5)
    .map(([category, count]) => ({ category, count }));
}

function calculateRetentionRate(customers, period) {
  if (customers.length === 0) return 0;
  
  const now = new Date();
  let daysBack = 30;
  if (period === 'weekly') daysBack = 7;
  else if (period === 'yearly') daysBack = 365;

  const activeCustomers = customers.filter(c => 
    c.lastActivity > new Date(now.getTime() - daysBack * 24 * 60 * 60 * 1000)
  );
  return (activeCustomers.length / customers.length) * 100;
}

function calculateRepeatPurchaseRate(customers) {
  if (customers.length === 0) return 0;
  const repeatCustomers = customers.filter(c => c.totalOrders > 1);
  return (repeatCustomers.length / customers.length) * 100;
}

function analyzeSeasonalPatterns(customers) {
  // Simplified seasonal analysis
  const monthlySpending = Array(12).fill(0);
  customers.forEach(customer => {
    if (customer.orderHistory) {
      customer.orderHistory.forEach(order => {
        const month = new Date(order.orderDate).getMonth();
        monthlySpending[month] += order.totalAmount;
      });
    }
  });
  return monthlySpending;
}

function findProductAssociations(customers) {
  // Simplified product association analysis
  const associations = {};
  customers.forEach(customer => {
    if (customer.orderHistory) {
      customer.orderHistory.forEach(order => {
        if (order.products.length > 1) {
          order.products.forEach(product => {
            if (!associations[product.productId]) {
              associations[product.productId] = new Set();
            }
            order.products.forEach(otherProduct => {
              if (otherProduct.productId !== product.productId) {
                associations[product.productId].add(otherProduct.productId);
              }
            });
          });
        }
      });
    }
  });

  return Object.entries(associations)
    .map(([productId, associatedProducts]) => ({
      productId,
      frequentlyBoughtWith: Array.from(associatedProducts).slice(0, 3)
    }))
    .slice(0, 10);
}

function analyzeTimeBasedPatterns(customers) {
  const hourCount = Array(24).fill(0);
  customers.forEach(customer => {
    if (customer.orderHistory) {
      customer.orderHistory.forEach(order => {
        const hour = new Date(order.orderDate).getHours();
        hourCount[hour]++;
      });
    }
  });
  return hourCount;
}

module.exports = router;