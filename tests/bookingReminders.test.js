/**
 * Checks that a booking reminder goes out once: not again five minutes later, not twice when two
 * servers run at the same time, and not for something that has already happened.
 * Nothing is sent and no database is used: both are fakes.
 *
 *   node tests/bookingReminders.test.js
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
const stubModule = (rel, exports) => {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const HOUR = 60 * 60 * 1000;
const fromNow = (hours) => new Date(Date.now() + hours * HOUR);

// ---------------------------------------------------------------- fakes
let bookings = [];
let sent = [];
let emailFails = false;

stubModule('node_modules/node-cron', { schedule: () => {} });
stubModule('models/client.js', {
  findOne: async ({ clientID }) => (clientID === 'GONE' ? null : { clientID, clientName: 'Guest House', companyName: 'Guest House' }),
});
const isDue = (r, now) => r.sent === false && r.scheduledTime <= now;
stubModule('models/booking.js', {
  find: (filter) => ({
    // Copies, as a database gives. Works with the old and the new way of asking.
    populate: async () =>
      structuredClone(bookings.filter((b) => filter.status.$in.includes(b.status) && b.reminders.some((r) => isDue(r, new Date())))),
  }),
  updateOne: async (filter, update) => {
    const wanted = filter.reminders ? filter.reminders.$elemMatch : { _id: filter['reminders._id'] };
    const reminder = bookings
      .find((b) => b._id === filter._id)
      ?.reminders.find((r) => r._id === wanted._id && (!('sent' in wanted) || r.sent === wanted.sent));
    if (!reminder) return { modifiedCount: 0 };
    reminder.sent = update.$set['reminders.$.sent'];
    return { modifiedCount: 1 };
  },
});
const email = (kind) => async (booking) => {
  if (emailFails) throw new Error('mail server is down');
  sent.push(`${kind} ${booking._id}`);
};
stubModule('utils/email.js', {
  sendBookingReminderEmail: email('service'),
  sendCheckInReminderEmail: email('checkin'),
  sendCheckOutReminderEmail: email('checkout'),
});
stubModule('services/saas/WhatsAppService.js', {
  safeNotifyBookingReminder: async ({ bookingRef }) => void sent.push(`whatsapp ${bookingRef}`),
  formatBookingWhen: () => 'tomorrow',
});

const realSetTimeout = global.setTimeout;
global.setTimeout = () => {}; // the service plans its first check by itself; here the test does that
const ReminderService = require(path.join(root, 'helpers/reminderService.js'));
const service = new ReminderService();
global.setTimeout = realSetTimeout;

// ---------------------------------------------------------------- helpers
const service1 = (over = {}) => ({
  _id: 'b1',
  clientID: 'SHOP',
  status: 'confirmed',
  bookingType: 'service',
  date: fromNow(20),
  duration: 60,
  reminders: [{ _id: 'r1', sent: false, scheduledTime: fromNow(-4), reminderType: 'service' }],
  ...over,
});
const stay = (inHours, outHours, reminders) => ({
  _id: 'b2',
  clientID: 'SHOP',
  status: 'confirmed',
  bookingType: 'accommodation',
  date: fromNow(inHours),
  accommodation: { checkIn: fromNow(inHours), checkOut: fromNow(outHours) },
  reminders,
});
const emails = () => sent.filter((line) => !line.startsWith('whatsapp'));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('a due reminder goes out by email and WhatsApp, and is marked', async () => {
  bookings = [service1()];
  await service.checkUpcomingBookings();
  assert.deepStrictEqual(sent.sort(), ['service b1', 'whatsapp b1']);
  assert.strictEqual(bookings[0].reminders[0].sent, true);
});

test('five minutes later it does not go out again', async () => {
  bookings = [service1()];
  for (let i = 0; i < 3; i += 1) await service.checkUpcomingBookings();
  assert.deepStrictEqual(emails(), ['service b1']);
});

test('two servers at the same moment send it once', async () => {
  bookings = [service1()];
  await Promise.all([service.checkUpcomingBookings(), service.checkUpcomingBookings()]);
  assert.deepStrictEqual(emails(), ['service b1']);
});

test('a mail server that is down does not make it repeat, or stop the others', async () => {
  bookings = [service1(), service1({ _id: 'b9', clientID: 'GONE' }), service1({ _id: 'b3' })];
  emailFails = true;
  await service.checkUpcomingBookings();
  emailFails = false;
  await service.checkUpcomingBookings();
  assert.deepStrictEqual(emails(), []);
  assert.deepStrictEqual(sent.filter((l) => l.startsWith('whatsapp')).sort(), ['whatsapp b1', 'whatsapp b3']);
});

test('check-in and check-out each get their own email, at their own time', async () => {
  bookings = [stay(20, 90, [
    { _id: 'in', sent: false, scheduledTime: fromNow(-4), reminderType: 'checkin' },
    { _id: 'out', sent: false, scheduledTime: fromNow(66), reminderType: 'checkout' },
  ])];
  await service.checkUpcomingBookings();
  assert.deepStrictEqual(emails(), ['checkin b2']);
  bookings[0].reminders[1].scheduledTime = fromNow(-1);
  await service.checkUpcomingBookings();
  assert.deepStrictEqual(emails(), ['checkin b2', 'checkout b2']);
});

test('nothing for a booking that is over, or an arrival that has passed', async () => {
  bookings = [
    service1({ date: fromNow(-72) }),
    stay(-72, 48, [{ _id: 'in', sent: false, scheduledTime: fromNow(-96), reminderType: 'checkin' }]),
  ];
  await service.checkUpcomingBookings();
  assert.deepStrictEqual(sent, []);
  assert.ok(bookings.every((b) => b.reminders[0].sent), 'they are closed, so they are not read again');
});

test('a reminder that is not due yet, or a cancelled booking, stays quiet', async () => {
  bookings = [
    service1({ status: 'cancelled' }),
    service1({ _id: 'b4', reminders: [{ _id: 'r4', sent: false, scheduledTime: fromNow(5), reminderType: 'service' }] }),
  ];
  await service.checkUpcomingBookings();
  assert.deepStrictEqual(sent, []);
});

(async () => {
  const { log, error } = console;
  let failed = 0;
  for (const { name, fn } of tests) {
    sent = [];
    console.log = console.error = () => {};
    let problem = null;
    try {
      await fn();
    } catch (err) {
      problem = err;
    }
    Object.assign(console, { log, error });
    if (problem) failed += 1;
    console.log(problem ? `FAIL  ${name}\n      ${problem.message}` : `ok    ${name}`);
  }
  console.log(`\n${tests.length - failed} of ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
