const mongoose = require('mongoose');
const orderContentAttachment = require('./orderContentAttachment');

const TASK_STATUS = Object.freeze({
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  PENDING: 'PENDING',
  ACTIVE: 'ACTIVE',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  LISTED: 'LISTED',
});

const TASK_PRIORITY = Object.freeze({
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
});

const taskSchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false, // Changed: Optional for Plans (isListedInPlans = true)
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      default: '',
      // Note: trim removed to preserve HTML formatting from rich text editor
    },
    creditCost: {
      type: Number,
      required: true,
      min: 0,
    },
    creditsUsed: {
      type: Number,
      default: 0,
      min: 0,
    },
    // SOURCE-WISE DEDUCTION SNAPSHOT: the exact amount each credit pool paid
    // for this task when it was purchased/assigned. A task created before this
    // field existed keeps 0/0, which never equals a positive creditsUsed - that
    // mismatch is how the refund guards detect an unrecoverable legacy split.
    subscriptionCreditsUsed: {
      type: Number,
      default: 0,
      min: 0,
    },
    walletCreditsUsed: {
      type: Number,
      default: 0,
      min: 0,
    },
    deadline: {
      type: Date,
      default: null,
    },
    // WORKING-DAY DEADLINE SYSTEM: Plan delivery duration snapshot.
    // Copied from the Plan at purchase/order-approval time so later Plan
    // edits never retroactively change existing tasks. Null for legacy
    // plans/tasks (no auto deadline is invented for them).
    deliveryDuration: {
      type: Number,
      default: null,
      min: 1,
    },
    deliveryDurationUnit: {
      type: String,
      enum: ['WORKING_DAYS'],
      default: 'WORKING_DAYS',
    },
    status: {
      type: String,
      enum: Object.values(TASK_STATUS),
      default: TASK_STATUS.PENDING,
      required: true,
      index: true,
    },
    priority: {
      type: String,
      enum: Object.values(TASK_PRIORITY),
      default: TASK_PRIORITY.MEDIUM,
      required: true,
    },
    startDate: {
      type: Date,
      required: false, // Changed: Optional for Plans
      default: null,
    },
    endDate: {
      type: Date,
      required: false,  // Changed: endDate is optional
    },
    publicNotes: {
      type: String,
      default: '',
      trim: true,
    },
    // PLAN MARKETPLACE CONTENT: admin-configured client-facing scope.
    // Every field is optional so legacy plans keep rendering unchanged.
    planIncluded: {
      type: [String],
      default: [],
    },
    planExcluded: {
      type: [String],
      default: [],
    },
    planRevisions: {
      type: Number,
      default: null,
      min: 0,
    },
    internalNotes: {
      type: String,
      default: '',
      trim: true,
    },
    specialInstructions: {
      type: String,
      default: '',
      trim: true,
    },
    progressMode: {
      type: String,
      enum: ['AUTO', 'MANUAL'],
      default: 'AUTO',
    },
    progress: {
      type: Number,
      default: 0,
      min: 0,
      // No max constraint - allow overachievement (120%, 150%, etc)
    },
    // SMART PROGRESS SYSTEM EXTENSIONS
    progressTarget: {
      type: Number,
      required: false,
      min: 0,
      default: 100,
    },
    progressAchieved: {
      type: Number,
      required: false,
      min: 0,
      default: 0,
    },
    showProgressDetails: {
      type: Boolean,
      default: false,  // Hide Target & Achieved by default
    },
    autoCompletionCap: {
      type: Number,
      default: 100,
      min: 0,
      max: 100,
    },
    milestones: {
      type: [{
        name: { type: String, required: true },
        percentage: { type: Number, required: true, min: 0 },
        color: { type: String, default: '#6366f1' },
        reached: { type: Boolean, default: false },
        reachedAt: { type: Date, default: null },
      }],
      default: [],
    },
    // ASSIGNED-USER MILESTONE CONTROL: admin-gated, per-task permission.
    // When true, an ASSIGNED (non-owner) commission/working user may select
    // one of the task's existing milestones via the client milestone
    // endpoint. Task owners/buyers are ALWAYS excluded (backend-enforced
    // in the route, regardless of this flag). Default false = existing
    // behavior unchanged for every task.
    allowAssignedMilestoneEdit: {
      type: Boolean,
      default: false,
    },
    // Single-slot record of the last assigned-user milestone change
    // (who/when/from/to). Written ONLY by the client milestone endpoint;
    // no new audit system.
    lastMilestoneChange: {
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      at: { type: Date, default: null },
      from: { type: String, default: null },
      to: { type: String, default: null },
    },
    assignedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    // TASK ASSIGNMENT SYSTEM
    assignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    commissionType: {
      type: String,
      enum: ['percentage', 'fixed'],
      default: 'percentage',
    },
    commissionValue: {
      type: Number,
      default: 0,
      min: 0,
    },
    commissionEarned: {
      type: Number,
      default: null,
      min: 0,
    },
    // COMMISSION SOURCE:
    //   PLAN    -> existing plan-level commission settles on task completion
    //              (the default for tasks that predate this field and for
    //              admin-created tasks that consume no credits).
    //   PAYMENT -> the money behind this task was already commissioned at the
    //              verified payment (direct UPI plan order), so plan-level
    //              settlement is suppressed to avoid a second commission for
    //              the same financial payment.
    //   CREDITS -> purchased with wallet/subscription credits. Those credits
    //              were already commissioned when the client recharged them,
    //              so spending them must not earn a second commission.
    commissionSource: {
      type: String,
      enum: ['PLAN', 'PAYMENT', 'CREDITS'],
      default: 'PLAN',
    },
    // INTERNAL: Commission basis in ₹ (admin-only, never exposed to client)
    // When set, commission % is applied to this ₹ amount instead of credits.
    // Snapshotted from Plan into child Tasks at purchase/order-approval time.
    commissionBaseAmount: {
      type: Number,
      default: null,
      min: 0,
    },
    // DEDUCTION MODE CONTROL
    deductionMode: {
      type: String,
      enum: ['AUTO', 'SUBSCRIPTION_ONLY', 'WALLET_ONLY'],
      default: 'AUTO',
    },
    templateId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TaskTemplate',
      default: null,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      default: null,
    },
    // Order linkage (for tasks created from order approval)
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      default: null,
      index: true,
    },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Category',
      default: null,
      index: true,
    },
    // Draft values are never consumed by marketplace or purchase queries.
    contentDraft: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
    contentPublishedAt: { type: Date, default: null },
    contentPublishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    upiPrice: { type: Number, min: 1, default: null, validate: value => value == null || (Number.isFinite(value) && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001) },
    estimatedResults: { type: String, default: '', maxlength: 1000 },
    campaignDurationDays: { type: Number, min: 1, default: null },
    allInclusive: { type: Boolean, default: null },
    serviceConditions: { type: String, default: '', maxlength: 5000 },
    shortfallPolicy: { type: String, default: '', maxlength: 5000 },
    // DIRECT = normal online checkout. EXTERNAL_BILLING = invoiced outside the
    // app (Maintenance Plans). The checkout guards refuse every non-DIRECT Plan,
    // whatever price it carries.
    purchaseMode: {
      type: String,
      enum: ['DIRECT', 'EXTERNAL_BILLING'],
      default: 'DIRECT',
    },
    // PLAN SYSTEM EXTENSIONS (BACKWARD COMPATIBLE)
    quantity: {
      type: Number,
      required: false,
      min: 0,
    },
    showQuantityToClient: {
      type: Boolean,
      default: true,
    },
    showCreditsToClient: {
      type: Boolean,
      default: true,
    },
    isListedInPlans: {
      type: Boolean,
      default: false,
      index: true,
    },
    isActivePlan: {
      type: Boolean,
      default: true,
    },
    // PLAN BOOKING CONTROL (additive; every default preserves existing plans).
    // Capacity counts TASKS: approving an order for N videos creates N Tasks and
    // therefore consumes N of that plan's day, shared by every client. Only
    // dailyBookingLimit + bookingControlEnabled close a plan automatically; the
    // customer only ever receives the status text.
    bookingControlEnabled: {
      type: Boolean,
      default: false,
    },
    dailyBookingLimit: {
      type: Number,
      min: 1,
      default: null,
    },
    bookingClosedMode: {
      type: String,
      enum: ['NONE', 'SLOTS_BOOKED', 'ALL_SLOTS_BOOKED'],
      default: 'NONE',
    },
    bookingReopenAt: {
      type: Date,
      default: null,
    },
    bookingClosedAt: {
      type: Date,
      default: null,
    },
    bookingClosedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    bookingStatusText: {
      type: String,
      trim: true,
      maxlength: 60,
      default: 'Slots Booked',
    },
    visibility: {
      type: String,
      enum: ['PUBLIC', 'SELECTED', 'HIDDEN'],
      default: 'PUBLIC',
    },
    allowedClients: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'User',
      default: [],
    },
    targetClients: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'User',
      default: null,
    },
    featureImage: {
      type: String,
      required: false,
      trim: true,
    },
    offerPrice: {
      type: Number,
      required: false,
      min: 0,
    },
    originalPrice: {
      type: Number,
      required: false,
      min: 0,
    },
    countdownEndDate: {
      type: Date,
      required: false,
    },
    // MEDIA SYSTEM: Array of media items (1-4 items, any mix of image/video/gif)
    planMedia: {
      type: [{
        type: {
          type: String,
          enum: ['image', 'video', 'gif'],
          required: true,
        },
        url: {
          type: String,
          required: true,
        },
      }],
      default: [],
      validate: {
        validator: function(arr) {
          return arr.length <= 4; // Max 4 media items
        },
        message: 'Maximum 4 media items allowed'
      }
    },
    // COMMISSION SYSTEM
    commissionSettings: {
      enabled: { type: Boolean, default: false },
      percentage: { type: Number, default: 0, min: 0, max: 100 },
      recipients: [{
        managerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        share: { type: Number, default: 100 }
      }]
    },
    // CLIENT CONTENT SUBMISSION (Phase 2)
    // Allows client to submit content after task purchase
    clientContentText: {
      type: String,
      default: '',
      trim: true,
      maxlength: 5000,
    },
    clientContentLinks: {
      type: [String],
      default: [],
      validate: {
        validator: function(arr) {
          return arr.length <= 10; // Max 10 links
        },
        message: 'Maximum 10 content links allowed'
      }
    },
    clientDriveLink: {
      type: String,
      default: '',
      trim: true,
    },
    // ALIAS: clientContentFolder (Phase 4A - future Google Drive automation)
    // Maps to clientDriveLink for backward compatibility
    clientContentSubmittedAt: {
      type: Date,
      default: null,
    },
    clientContentSubmitted: {
      type: Boolean,
      default: false,
    },
    // CONTENT REQUIREMENT CONTROL (Phase 2 Step 4)
    // If true, client must submit content before work starts
    requireClientContent: {
      type: Boolean,
      default: false,
    },
    requireLink: {
      type: Boolean,
      default: false,
    },
    requireCustomInput: {
      type: Boolean,
      default: false,
    },
    customInputLabel: {
      type: String,
      default: '',
    },
    customInputPlaceholder: {
      type: String,
      default: '',
    },
    // FINAL DELIVERY SYSTEM (Phase 3)
    // Admin uploads final deliverables for client download
    // ALIAS: finalDeliveryFolder (Phase 4A - future Google Drive automation)
    finalDeliveryLink: {
      type: String,
      default: '',
      trim: true,
    },
    finalDeliveryText: {
      type: String,
      default: '',
      trim: true,
      maxlength: 2000,
    },
    finalDeliveredAt: {
      type: Date,
      default: null,
    },
    // CLIENT UPLOAD FOLDER (Phase 4B)
    // Admin sets folder where client uploads content
    clientUploadFolderLink: {
      type: String,
      default: '',
      trim: true,
    },
    // CLIENT INPUTS FROM ORDER (Per-Quantity)
    clientInputs: [{
      link: { type: String, default: '' },
      customInput: { type: String, default: '' },
      attachment: { type: orderContentAttachment, default: undefined, select: false },
    }],
    // TASK DISCUSSION SYSTEM (Phase 6)
    // Client-Admin messaging within task context
    messages: [{
      sender: {
        type: String,
        enum: ['CLIENT', 'ADMIN'],
        required: true,
      },
      senderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
      text: {
        type: String,
        required: true,
        trim: true,
        maxlength: 2000,
      },
      attachments: {
        type: [mongoose.Schema.Types.Mixed],
        default: [],
        // Backward-compatible: legacy string image URLs AND server-validated
        // chat media metadata objects ({ kind, key, name, size, mime, expiresAt }).
        // Object attachments are validated server-side (mediaStorageService)
        // before storage — Mixed is storage-only, never a trust boundary.
      },
      createdAt: {
        type: Date,
        default: Date.now,
      },
    }],
    // APPROVAL REQUEST SYSTEM (Phase 7)
    // Structured approval requests within task chat
    approvalRequests: [{
      id: {
        type: String,
        required: true,
      },
      title: {
        type: String,
        required: true,
        trim: true,
        maxlength: 200,
      },
      type: {
        type: String,
        enum: ['single', 'multi'],
        required: true,
      },
      options: [{
        type: String,
        required: true,
        trim: true,
        maxlength: 100,
      }],
      selectionsHistory: [{
        selectedOptions: [{
          type: String,
          trim: true,
        }],
        selectedBy: {
          type: String,
          enum: ['CLIENT', 'ADMIN'],
          required: true,
        },
        timestamp: {
          type: Date,
          default: Date.now,
        },
      }],
      isVisibleToClient: {
        type: Boolean,
        default: true,
      },
      showBelowChat: {
        type: Boolean,
        default: true,
      },
      isLocked: {
        type: Boolean,
        default: false,
      },
      // Phase 2: Control flags
      allowChanges: {
        type: Boolean,
        default: false, // Client cannot change after first submission by default
      },
      showHistoryToClient: {
        type: Boolean,
        default: false, // History hidden from client by default
      },
      createdAt: {
        type: Date,
        default: Date.now,
      },
    }],
    // PROGRESS ICON CUSTOMIZATION
    // Allows custom icon on progress bar
    progressIcon: {
      type: {
        type: String,
        enum: ['default', 'preset', 'custom'],
        default: 'default',
      },
      value: {
        type: String,
        default: '',
        trim: true,
      },
    },

    // TRASH SYSTEM
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    // REFUND IDEMPOTENCY: how much was actually returned and when. The marker
    // survives restore, so Trash -> Restore -> Trash can never refund twice.
    creditsRefunded: {
      type: Number,
      default: 0,
      min: 0,
    },
    creditsRefundedAt: {
      type: Date,
      default: null,
    },

    // MULTI-ASSIGNMENT & COST BREAKDOWN (Phase 1 - Schema Only)
    assignedUsers: [{
      userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      percentage: { type: Number, min: 0, max: 100, default: 0 },
    }],
    costBreakdown: {
      expenses: { type: Number, default: 0 },
      tax: { type: Number, default: 0 },
      other: { type: Number, default: 0 },
    },
    companyEarning: { type: Number, default: 0 },

    // PLAN DEFAULTS (for order→task inheritance)
    defaultAssignedUsers: [{
      userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      percentage: { type: Number, min: 0, max: 100, default: 0 },
    }],
    defaultCommissionRoles: [{
      role: { type: String, trim: true },
      employeeId: { type: String, trim: true }, // Employee ID (not ObjectId, stored as string)
      percentage: { type: Number, min: 0, max: 100, default: 0 },
    }],
    defaultCostBreakdown: {
      expenses: { type: Number, default: 0 },
      tax: { type: Number, default: 0 },
      other: { type: Number, default: 0 },
    },
  },
  {
    timestamps: true,
  }
);

// Compound indexes for efficient task listing and filtering
taskSchema.index({ isListedInPlans: 1, status: 1, isDeleted: 1 });
taskSchema.index({ clientId: 1, isListedInPlans: 1, status: 1 });
taskSchema.index({ isListedInPlans: 1, clientId: 1, createdAt: -1 });

const Task = mongoose.model('Task', taskSchema);

module.exports = {
  Task,
  TASK_STATUS,
  TASK_PRIORITY,
};
