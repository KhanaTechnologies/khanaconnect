// helpers/reminderService.js
const cron = require('node-cron');
const Booking = require('../models/booking');
const Client = require('../models/client');
const { 
    sendBookingReminderEmail,
    sendCheckInReminderEmail,
    sendCheckOutReminderEmail 
} = require('../utils/email');
const WhatsAppService = require('../services/saas/WhatsAppService');
const { isBookingPast } = require('./bookingStatus');

class ReminderService {
    constructor() {
        this.isRunning = false;
        this.start();
    }

    start() {
        if (this.isRunning) {
            console.log('Reminder service is already running');
            return;
        }

        console.log('🚀 Starting Booking Reminder Service...');
        this.isRunning = true;

        // Run every 5 minutes to check for reminders
        cron.schedule('*/5 * * * *', async () => {
            try {
                console.log('⏰ Checking for booking reminders...');
                await this.checkUpcomingBookings();
            } catch (error) {
                console.error('❌ Error in reminder service:', error);
            }
        });

        // Also run immediately on startup
        setTimeout(async () => {
            try {
                console.log('🔍 Running initial reminder check...');
                await this.checkUpcomingBookings();
            } catch (error) {
                console.error('❌ Error in initial reminder check:', error);
            }
        }, 15000);

        console.log('✅ Booking Reminder Service scheduled successfully');
    }

    stop() {
        this.isRunning = false;
        console.log('🛑 Booking Reminder Service stopped');
    }

    /** Sends every reminder that is due. Each one goes out once, also when a send fails or two servers run at once. */
    async checkUpcomingBookings() {
        const now = new Date();
        const dueBookings = await Booking.find({
            reminders: { $elemMatch: { sent: false, scheduledTime: { $lte: now } } },
            status: { $in: ['confirmed', 'scheduled'] }
        }).populate('assignedTo');

        console.log(`📅 Found ${dueBookings.length} bookings with due reminders`);

        const clients = new Map(); // one read per business, however many bookings it has
        let sent = 0;
        let errors = 0;

        for (const booking of dueBookings) {
            try {
                if (!clients.has(booking.clientID)) {
                    clients.set(booking.clientID, await Client.findOne({ clientID: booking.clientID }));
                }
                const client = clients.get(booking.clientID);
                if (!client) throw new Error(`no client ${booking.clientID}`);

                const reminder = booking.reminders.find(r => !r.sent && r.scheduledTime <= now);
                if (!reminder || !(await this.claimReminder(booking, reminder, now))) continue;
                if (this.isTooLate(booking, reminder, now)) continue;

                await this.sendReminder(booking, reminder, client);
                sent++;
            } catch (error) {
                errors++;
                console.error(`❌ Failed to process reminder for booking ${booking._id}:`, error.message);
            }
        }

        console.log(`📊 Reminder service completed: ${sent} reminders sent, ${errors} errors`);
    }

    /**
     * Marks the reminder as sent, before sending it: a customer who misses one reminder is better
     * off than one who gets it every five minutes. False when it was already taken.
     */
    async claimReminder(booking, reminder, now) {
        const result = await Booking.updateOne(
            { _id: booking._id, reminders: { $elemMatch: { _id: reminder._id, sent: false } } },
            { $set: { 'reminders.$.sent': true, 'reminders.$.sentAt': now } }
        );
        return result.modifiedCount === 1;
    }

    /** No reminder for something that has already happened. */
    isTooLate(booking, reminder, now) {
        if (reminder.reminderType === 'checkin' && booking.accommodation?.checkIn) {
            const arrivalDay = new Date(booking.accommodation.checkIn);
            arrivalDay.setHours(23, 59, 59, 999);
            return arrivalDay < now;
        }
        return isBookingPast(booking, now);
    }

    /** By email and WhatsApp. (Reminders of type 'sms' go the same way: there is no SMS provider.) */
    async sendReminder(booking, reminder, client) {
        const businessName = client.clientName || booking.clientID;
        const sendEmail = {
            checkin: sendCheckInReminderEmail,
            checkout: sendCheckOutReminderEmail
        }[reminder.reminderType] || sendBookingReminderEmail;

        WhatsAppService.safeNotifyBookingReminder({
            clientId: booking.clientID,
            to: booking.customerPhone,
            companyName: client.companyName || businessName,
            bookingRef: String(booking._id),
            when: WhatsAppService.formatBookingWhen(booking),
        }).catch(() => {});

        await sendEmail(
            booking,
            client.businessEmail,
            client.businessEmailPassword,
            businessName,
            client.emailSignature || ''
        );
    }
}

module.exports = ReminderService;