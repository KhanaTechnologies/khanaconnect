const Product = require('../models/product');
const { catalogUnitPrice } = require('./productUnitPrice');
const { findByEmail } = require('./emailLookup');

function normalizeVariant(variant) {
  if (!variant || typeof variant !== 'object') return { name: '', value: '' };
  return {
    name: String(variant.name || ''),
    value: String(variant.value || ''),
  };
}

function findCustomerByEmail(Customer, clientID, email, options) {
  return findByEmail(Customer, clientID, email, options);
}

async function computeCartLine(product, quantity, variant) {
  const v = normalizeVariant(variant);
  let availableStock = product.countInStock;

  if (v.name && product.variants && product.variants.length > 0) {
    const variantOption = product.variants.find((opt) => opt.name === v.name);
    if (variantOption) {
      const specificVariant = variantOption.values.find((val) => val.value === v.value);
      availableStock = specificVariant ? specificVariant.stock : product.countInStock;
    }
  }

  if (availableStock < quantity) {
    return { ok: false, error: 'Insufficient stock available', availableStock };
  }

  let finalPrice = catalogUnitPrice(product, v.name, v.value);

  return {
    ok: true,
    line: {
      productId: product._id,
      productName: product.productName,
      quantity,
      price: finalPrice,
      image: (product.images && product.images[0]) || '',
      category: product.category?.name || '',
      variant: { ...v, price: finalPrice },
      addedAt: new Date(),
      lastAddedAt: new Date(),
    },
  };
}

async function upsertCartLine(customer, productId, quantity, variant, clientID) {
  const product = await Product.findOne({ _id: productId, clientID });
  if (!product) return { ok: false, error: 'Product not found' };

  const v = normalizeVariant(variant);
  const computed = await computeCartLine(product, quantity, v);
  if (!computed.ok) return computed;

  const existingIndex = customer.cart.findIndex((item) => {
    const existing = normalizeVariant(item.variant);
    return (
      item.productId.toString() === productId.toString() &&
      existing.name === v.name &&
      existing.value === v.value
    );
  });

  if (existingIndex > -1) {
    const newQuantity = customer.cart[existingIndex].quantity + quantity;
    const restockCheck = await computeCartLine(product, newQuantity, v);
    if (!restockCheck.ok) return restockCheck;
    customer.cart[existingIndex].quantity = newQuantity;
    customer.cart[existingIndex].lastAddedAt = new Date();
  } else {
    customer.cart.push(computed.line);
  }

  return { ok: true };
}

async function replaceCustomerCart(customer, items, clientID) {
  const nextCart = [];

  for (const raw of items || []) {
    const productId = raw.productId;
    const quantity = Number(raw.quantity) || 0;
    if (!productId || quantity < 1) continue;

    const product = await Product.findOne({ _id: productId, clientID });
    if (!product) continue;

    const computed = await computeCartLine(product, quantity, raw.variant);
    if (!computed.ok) continue;
    nextCart.push(computed.line);
  }

  customer.cart = nextCart;
  customer.lastActivity = new Date();
}

/** The products of these cart lines by id, in one read. A product that is gone is not in it. */
async function productsOfCart(items, fields) {
  const ids = [...new Set(items.map((item) => String(item.productId)))];
  const products = ids.length ? await Product.find({ _id: { $in: ids } }).select(fields) : [];
  return new Map(products.map((product) => [String(product._id), product]));
}

module.exports = {
  findCustomerByEmail,
  productsOfCart,
  upsertCartLine,
  replaceCustomerCart,
  normalizeVariant,
};
