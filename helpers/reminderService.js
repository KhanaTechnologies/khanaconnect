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

    async processBookingReminders(booking, client, now) {
        let remindersSent = 0;

        // SERVICE REMINDERS
        if (booking.bookingType === 'service' || booking.bookingType === 'mixed') {
            const serviceDateTime = new Date(booking.date);
            const [hours, minutes] = booking.time.split(':').map(Number);
            serviceDateTime.setHours(hours, minutes, 0, 0);
            
            const hoursUntilService = (serviceDateTime.getTime() - now.getTime()) / (1000 * 60 * 60);
            const isSameDay = serviceDateTime.toDateString() === now.toDateString();
            
            let shouldSendServiceReminder = false;
            let reminderType = 'standard';
            
            if (isSameDay) {
                shouldSendServiceReminder = hoursUntilService <= 4 && hoursUntilService > 0.5;
                reminderType = 'same-day';
            } else {
                shouldSendServiceReminder = hoursUntilService <= 24 && hoursUntilService > 2;
                reminderType = 'standard';
            }

            const hasServiceReminder = booking.reminders.some(r => 
                r.reminderType === 'service' && r.sent
            );

            if (shouldSendServiceReminder && !hasServiceReminder) {
                console.log(`✉️ Sending ${reminderType} service reminder for booking ${booking._id}`);

                try {
                    await sendBookingReminderEmail(
                        booking,
                        client.businessEmail,
                        client.businessEmailPassword,
                        client.clientName || booking.clientID,
                        client.emailSignature || ''
                    );
                } catch (emailError) {
                    console.error(`❌ Service reminder email failed for booking ${booking._id}:`, emailError.message);
                }

                WhatsAppService.safeNotifyBookingReminder({
                    clientId: booking.clientID || client.clientID,
                    to: booking.customerPhone,
                    companyName: client.companyName || client.clientName || booking.clientID,
                    bookingRef: String(booking._id),
                    when: WhatsAppService.formatBookingWhen(booking),
                }).catch(() => {});

                await this.markReminderSent(booking, 'service');
                remindersSent++;
            }
        }

        // ACCOMMODATION CHECK-IN REMINDERS
        if (booking.bookingType === 'accommodation' || booking.bookingType === 'mixed') {
            const checkInDate = new Date(booking.accommodation.checkIn);
            const hoursUntilCheckIn = (checkInDate.getTime() - now.getTime()) / (1000 * 60 * 60);
            
            // Send check-in reminder 24 hours before
            if (hoursUntilCheckIn <= 24 && hoursUntilCheckIn > 2) {
                const hasCheckInReminder = booking.reminders.some(r => 
                    r.reminderType === 'checkin' && r.sent
                );

                if (!hasCheckInReminder) {
                    console.log(`🏨 Sending check-in reminder for booking ${booking._id}`);
                    
                    await sendCheckInReminderEmail(
                        booking,
                        client.businessEmail,
                        client.businessEmailPassword,
                        client.clientName || booking.clientID,
                        client.emailSignature || ''
                    );

                    await this.markReminderSent(booking, 'checkin');
                    remindersSent++;
                }
            }
        }

        // ACCOMMODATION CHECK-OUT REMINDERS
        if (booking.bookingType === 'accommodation' || booking.bookingType === 'mixed') {
            const checkOutDate = new Date(booking.accommodation.checkOut);
            const hoursUntilCheckOut = (checkOutDate.getTime() - now.getTime()) / (1000 * 60 * 60);
            
            // Send check-out reminder 24 hours before
            if (hoursUntilCheckOut <= 24 && hoursUntilCheckOut > 2) {
                const hasCheckOutReminder = booking.reminders.some(r => 
                    r.reminderType === 'checkout' && r.sent
                );

                if (!hasCheckOutReminder) {
                    console.log(`🏨 Sending check-out reminder for booking ${booking._id}`);
                    
                    await sendCheckOutReminderEmail(
                        booking,
                        client.businessEmail,
                        client.businessEmailPassword,
                        client.clientName || booking.clientID,
                        client.emailSignature || ''
                    );

                    await this.markReminderSent(booking, 'checkout');
                    remindersSent++;
                }
            }
        }

        return remindersSent;
    }

    async markReminderSent(booking, reminderType) {
        await Booking.findByIdAndUpdate(booking._id, {
            $push: {
                reminders: {
                    type: 'email',
                    scheduledTime: new Date(),
                    sent: true,
                    sentAt: new Date(),
                    reminderType: reminderType
                }
            }
        });
    }

    // Manual trigger for testing
    async triggerManualCheck() {
        console.log('🔧 Manual trigger of reminder service');
        await this.checkUpcomingBookings();
    }

    // Test function for specific booking
    async testReminderForBooking(bookingId) {
        try {
            const booking = await Booking.findById(bookingId)
                .populate('assignedTo')
                .populate('resourceId');
                
            if (!booking) {
                console.log('❌ Booking not found');
                return;
            }

            const client = await Client.findOne({ clientID: booking.clientID });
            if (!client) {
                console.log('❌ Client not found');
                return;
            }

            console.log('🧪 Testing reminder for booking:', {
                id: booking._id,
                customer: booking.customerName,
                bookingType: booking.bookingType,
                client: client.clientName,
                plan: client.subscription?.plan || 'starter'
            });

            // Test appropriate reminder based on booking type
            const emailSig = client.emailSignature || '';
            if (booking.bookingType === 'accommodation') {
                await sendCheckInReminderEmail(
                    booking,
                    client.businessEmail,
                    client.businessEmailPassword,
                    client.clientName,
                    emailSig
                );
            } else {
                await sendBookingReminderEmail(
                    booking,
                    client.businessEmail,
                    client.businessEmailPassword,
                    client.clientName,
                    emailSig
                );
            }

            console.log('✅ Test reminder sent successfully!');
        } catch (error) {
            console.error('❌ Test failed:', error);
        }
    }

    // Get stats about upcoming reminders
    async getReminderStats() {
        try {
            const now = new Date();
            const twentyFourHoursFromNow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

            const upcomingBookings = await Booking.find({
                $or: [
                    { date: { $gte: now, $lte: twentyFourHoursFromNow } },
                    { 'accommodation.checkIn': { $gte: now, $lte: twentyFourHoursFromNow } },
                    { 'accommodation.checkOut': { $gte: now, $lte: twentyFourHoursFromNow } }
                ],
                status: { $in: ['confirmed', 'scheduled'] }
            });

            const stats = {
                totalUpcoming: upcomingBookings.length,
                serviceBookings: upcomingBookings.filter(b => b.bookingType === 'service').length,
                accommodationBookings: upcomingBookings.filter(b => b.bookingType === 'accommodation').length,
                mixedBookings: upcomingBookings.filter(b => b.bookingType === 'mixed').length,
                withRemindersSent: upcomingBookings.filter(b => 
                    b.reminders && b.reminders.some(r => r.sent)
                ).length,
                withoutReminders: upcomingBookings.filter(b => 
                    !b.reminders || !b.reminders.some(r => r.sent)
                ).length
            };

            return stats;
        } catch (error) {
            console.error('Error getting reminder stats:', error);
            throw error;
        }
    }
}

module.exports = ReminderService;