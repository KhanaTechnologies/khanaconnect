const mongoose = require('mongoose');

const resourceSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
    },
    type: {
        type: String,
        required: true,
        enum: ['room', 'treatment-room', 'meeting-room', 'facility', 'equipment', 'vehicle', 'court', 'field', 'other'],
        default: 'room'
    },
    // Room-specific fields
    roomType: {
        type: String,
        enum: ['single', 'double', 'suite', 'family', 'deluxe', 'executive', 'dormitory'],
        required: function() { return this.type === 'room'; }
    },
    description: {
        type: String,
        trim: true,
    },
    capacity: {
        type: Number,
        default: 1,
        min: 1
    },
    // Pricing
    basePrice: {
        type: Number,
        default: 0
    },
    costPerHour: {
        type: Number,
        default: 0
    },
    // Room amenities
    amenities: [{
        type: String
    }],
    features: [{
        type: String
    }],
    images: [{
        type: String
    }],
    // Availability management
    isActive: {
        type: Boolean,
        default: true,
    },
    clientID: {
        type: String,
        required: true,
    },
    location: {
        type: String,
        trim: true,
    },
    color: {
        type: String,
        default: '#3B82F6'
    },
    // Scheduling settings
    defaultDuration: {
        type: Number, // Default duration in minutes
        default: 60,
        min: 15,
        max: 1440
    },
    breakBetweenBookings: {
        type: Number, // Cleaning/prep time between bookings in minutes
        default: 30, // Increased for accommodation
        min: 0,
        max: 240
    },
    // Operating hours
    operatingHours: {
        type: Map,
        of: {
            start: String, // "09:00"
            end: String,   // "17:00"
            closed: { type: Boolean, default: false }
        },
        default: () => new Map()
    },
    // Maintenance scheduling
    maintenanceSchedule: [{
        start: Date,
        end: Date,
        reason: String,
        recurring: Boolean
    }],
    // Flexible specifications
    specifications: mongoose.Schema.Types.Mixed,
    tags: [String]
}, { timestamps: true });

// Indexes
resourceSchema.index({ clientID: 1, isActive: 1 });
resourceSchema.index({ clientID: 1, type: 1 });
resourceSchema.index({ clientID: 1, roomType: 1 });
resourceSchema.index({ clientID: 1, tags: 1 });

const timeOn = (day, time) => {
    const [hours, minutes] = String(time || '0:0').split(':').map(Number);
    const at = new Date(day);
    at.setHours(hours || 0, minutes || 0, 0, 0);
    return at;
};

/** What already takes this resource on a day: [{ start, end }]. */
resourceSchema.methods.busyOn = async function(day) {
    const dayStart = timeOn(day, '00:00');
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const bookings = await mongoose.model('Booking').find({
        resourceId: this._id,
        status: { $in: ['scheduled', 'confirmed', 'checked-in'] },
        $or: [
            { bookingType: { $ne: 'accommodation' }, date: { $gte: dayStart, $lt: dayEnd } },
            { 'accommodation.checkIn': { $lt: dayEnd }, 'accommodation.checkOut': { $gt: dayStart } }
        ]
    }).select('date time endTime duration bookingType accommodation').lean();

    return bookings.flatMap((booking) => {
        const ranges = [];
        if (booking.bookingType !== 'accommodation' && booking.time) {
            const start = timeOn(booking.date, booking.time);
            const end = booking.endTime
                ? timeOn(booking.date, booking.endTime)
                : new Date(start.getTime() + (Number(booking.duration) || 60) * 60000);
            ranges.push({ start, end });
        }
        if (booking.accommodation?.checkIn && booking.accommodation?.checkOut) {
            ranges.push({ start: booking.accommodation.checkIn, end: booking.accommodation.checkOut });
        }
        return ranges;
    });
};

/** Open, not in maintenance and not booked. Give `busy` (from busyOn) when checking many times on one day. */
resourceSchema.methods.isAvailable = async function(date, startTime, duration, busy) {
    if (!this.isActive) return false;

    const start = new Date(`${date}T${startTime}`);
    const end = new Date(start.getTime() + duration * 60000);
    const overlaps = (range) => start < range.end && end > range.start;

    if (this.maintenanceSchedule.some(overlaps)) return false;

    const hours = this.operatingHours.get(start.toLocaleDateString('en-US', { weekday: 'long' }));
    if (hours?.closed) return false;
    if (hours?.start && hours?.end && (start < timeOn(start, hours.start) || end > timeOn(start, hours.end))) {
        return false;
    }

    return !(busy || (await this.busyOn(start))).some(overlaps);
};

// Method to get room rate for specific dates
resourceSchema.methods.calculateRate = function(checkIn, checkOut, numberOfGuests = 1) {
    if (this.type !== 'room') return this.costPerHour;
    
    const checkInDate = new Date(checkIn);
    const checkOutDate = new Date(checkOut);
    const numberOfNights = Math.ceil((checkOutDate - checkInDate) / (1000 * 60 * 60 * 24));
    
    let rate = this.basePrice * numberOfNights;
    
    // Additional charges for extra guests if capacity is exceeded
    if (numberOfGuests > this.capacity) {
        const extraGuests = numberOfGuests - this.capacity;
        rate += (extraGuests * 100 * numberOfNights); // R100 per extra guest per night
    }
    
    return rate;
};

module.exports = mongoose.model("Resource", resourceSchema);