// =============================================================================
// PLAN BOOKING DAY — per-plan, per-business-day TASK capacity counter
// =============================================================================
// One document per plan per business day (IST calendar date). `usedCount` is
// the number of Tasks created by approved orders for that plan today, which is
// exactly the capacity consumed (an approved order for 4 videos = 4 Tasks = 4
// units of capacity).
//
// The counter is consumed only inside the Admin approval transaction, with the
// same session as order approval and Task creation, so an abort rolls all three
// back together. The update predicate carries the order+plan key, so a retried
// or duplicated approval can never consume the same capacity twice.
//
// Documents are created lazily (seeded from the day's already-approved orders
// when the control is switched on mid-day) and are only written for plans with
// capacity control enabled.
// =============================================================================

const mongoose = require('mongoose');

const approvedOrderEntrySchema = new mongoose.Schema({
  // `${orderId}:${planId}` — idempotency key for this order's consumption.
  key: { type: String, required: true },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task', required: true },
  // Tasks created by this order for this plan (capacity consumed).
  tasks: { type: Number, required: true, min: 0 },
  at: { type: Date, default: Date.now },
}, { _id: false });

const planBookingDaySchema = new mongoose.Schema({
  planId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task',
    required: true,
    index: true,
  },
  // 'YYYY-MM-DD' in the business timezone (IST).
  dayKey: { type: String, required: true },
  // Tasks consumed so far today by approved orders of this plan.
  usedCount: { type: Number, default: 0, min: 0 },
  // Idempotency ledger: each order+plan key appears at most once.
  approvedOrders: { type: [approvedOrderEntrySchema], default: [] },
}, { timestamps: true });

planBookingDaySchema.index(
  { planId: 1, dayKey: 1 },
  { unique: true, name: 'plan_booking_day_unique' }
);

module.exports = mongoose.models.PlanBookingDay
  || mongoose.model('PlanBookingDay', planBookingDaySchema);
