const mongoose = require('mongoose');

const ticketMessageSchema = new mongoose.Schema({
  senderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  senderRole: { type: String, enum: ['CLIENT', 'ADMIN'], required: true },
  message: { type: String, required: true, trim: true },
  attachments: [{ type: String }], // URLs
  createdAt: { type: Date, default: Date.now }
});

const ticketSchema = new mongoose.Schema({
  // Reference
  clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  
  // Ticket details
  ticketNumber: { type: String, unique: true },
  subject: { type: String, required: true, trim: true, maxlength: 200 },
  category: { 
    type: String, 
    // PLAN_INQUIRY powers the authenticated Plan Support Chat (pre-purchase
    // inquiries about a marketplace plan). It is additive — existing Task/General
    // support tickets keep their original categories and behaviour.
    enum: ['GENERAL', 'BILLING', 'TECHNICAL', 'TASK_ISSUE', 'ACCOUNT', 'PLAN_INQUIRY', 'OTHER'],
    default: 'GENERAL'
  },
  priority: {
    type: String,
    enum: ['LOW', 'NORMAL', 'HIGH', 'URGENT'],
    default: 'NORMAL'
  },
  status: {
    type: String,
    enum: ['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT', 'RESOLVED', 'CLOSED'],
    default: 'OPEN'
  },
  
  // Messages thread
  messages: [ticketMessageSchema],
  
  // Related entities (optional)
  relatedTaskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task' },
  
  // Metadata
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // Admin assigned
  lastReplyAt: { type: Date },
  lastReplyBy: { type: String, enum: ['CLIENT', 'ADMIN'] },
  resolvedAt: { type: Date },
  closedAt: { type: Date },
  
  // Client satisfaction
  rating: { type: Number, min: 1, max: 5 },
  feedback: { type: String },
  
  // Soft delete
  isDeleted: { type: Boolean, default: false }
}, {
  timestamps: true
});

// Indexes
ticketSchema.index({ status: 1, priority: 1 });
ticketSchema.index({ createdAt: -1 });

// Generate ticket number
// Mongoose 9 (Kareem) drives async middleware by awaiting the returned promise and
// does NOT pass a `next` callback to async functions. Declaring `async function(next)`
// and calling `next()` therefore throws `TypeError: next is not a function` on every
// save. Async hooks must omit `next` entirely.
ticketSchema.pre('save', async function() {
  if (!this.ticketNumber) {
    const count = await mongoose.model('Ticket').countDocuments();
    this.ticketNumber = `TKT-${String(count + 1).padStart(6, '0')}`;
  }
});

// Virtual for unread count (for client)
ticketSchema.virtual('hasUnreadAdminReply').get(function() {
  if (!this.messages || this.messages.length === 0) return false;
  return this.lastReplyBy === 'ADMIN' && this.status !== 'CLOSED';
});

const Ticket = mongoose.model('Ticket', ticketSchema);

module.exports = Ticket;

