const mongoose = require('mongoose');

// =============================================================================
// GLOBAL BOOKINGS MASTER SWITCH
// =============================================================================
// A single document that answers one question: are NEW bookings being accepted
// right now? It is deliberately separate from the per-plan Daily Task Limit so
// that switching it never edits a plan, a limit, a counter or a reset rule.
//
// A missing document means "bookings ON", which is exactly the behaviour that
// existed before this switch was introduced.
// =============================================================================

const BOOKING_MASTER_KEY = 'GLOBAL';

const bookingMasterSchema = new mongoose.Schema(
  {
    // Singleton identifier (always 'GLOBAL')
    key: {
      type: String,
      default: BOOKING_MASTER_KEY,
      unique: true,
      immutable: true,
    },
    // true  -> new bookings follow the existing per-plan Daily Task Limit rules
    // false -> new bookings are refused everywhere, whatever capacity remains
    enabled: { type: Boolean, default: true },
    // Optional automatic reopening. null = stays OFF until a manual switch ON.
    reopenAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reopenedAt: { type: Date, default: null },
    reopenedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  {
    timestamps: true,
  }
);

const BookingMaster = mongoose.model('BookingMaster', bookingMasterSchema);

BookingMaster.BOOKING_MASTER_KEY = BOOKING_MASTER_KEY;

module.exports = BookingMaster;
