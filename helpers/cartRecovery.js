const { Order } = require('../models/order');

/** An order counts as recovered if it was paid within this time after a cart reminder. */
const RECOVERY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * What came back after cart reminders, read in one go instead of once per customer.
 *
 * @param {string} clientID
 * @param {{_id: *, cartReminder: {lastSent: Date}}[]} reminded customers who got a reminder
 * @param {{from?: Date, to?: Date}} [period] only count orders in [from, to)
 * @returns {Promise<{count: number, revenue: number}>} customers who came back, and what they paid
 */
async function recoveredCarts(clientID, reminded, { from, to } = {}) {
  const windows = new Map();
  for (const customer of reminded) {
    const sentAt = new Date(customer.cartReminder.lastSent).getTime();
    const start = Math.max(sentAt, from ? from.getTime() : -Infinity);
    const end = Math.min(sentAt + RECOVERY_WINDOW_MS, to ? to.getTime() : Infinity);
    if (end > start) windows.set(String(customer._id), { id: customer._id, start, end });
  }
  if (!windows.size) return { count: 0, revenue: 0 };

  const all = [...windows.values()];
  const orders = await Order.find({
    clientID,
    paid: true,
    customer: { $in: all.map((w) => w.id) },
    dateOrdered: {
      $gte: new Date(all.reduce((min, w) => Math.min(min, w.start), Infinity)),
      $lt: new Date(all.reduce((max, w) => Math.max(max, w.end), -Infinity)),
    },
  })
    .select('customer finalPrice totalPrice dateOrdered')
    .lean();

  const paid = new Map();
  for (const order of orders) {
    const key = String(order.customer);
    const window = windows.get(key);
    const at = new Date(order.dateOrdered).getTime();
    if (!window || at < window.start || at >= window.end) continue;
    paid.set(key, (paid.get(key) || 0) + Number(order.finalPrice || order.totalPrice || 0));
  }

  const amounts = [...paid.values()].filter((amount) => amount > 0);
  return { count: amounts.length, revenue: amounts.reduce((sum, amount) => sum + amount, 0) };
}

module.exports = { RECOVERY_WINDOW_MS, recoveredCarts };
