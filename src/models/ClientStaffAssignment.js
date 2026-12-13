// =============================================================================
// CLIENT <-> STAFF ASSIGNMENT (authorization record, NOT task history)
// =============================================================================
// Several admin screens compute a custom-role Admin's client scope from the
// Task documents assigned to them (Admin: Clients, Wallets, Recharge /
// Subscription Requests, Push status, client Analytics). A Task purge would
// otherwise silently empty that scope and lock those admins out of clients they
// are responsible for.
//
// Before such a purge runs, the exact assignment set already present on the
// Task documents is copied here, and the scope resolvers read
// `Task assignment UNION this collection`.
//
// Guarantees:
//  - a record is written ONLY for an assignment that already existed, so the
//    visible client set is identical before and after the purge: nothing is
//    widened and nothing is lost;
//  - `grants` keeps the two Task forms separate because they are NOT equivalent
//    (most admin screens only recognise assignedTo, while client analytics
//    accepts both). Storing which form produced the grant preserves the exact
//    pre-purge scope per screen;
//  - no Task content, message, milestone or financial value is retained here.
// =============================================================================

const mongoose = require('mongoose');

const ASSIGNMENT_GRANT = Object.freeze({
  ASSIGNED_TO: 'assignedTo',
  ASSIGNED_USERS: 'assignedUsers',
});

const clientStaffAssignmentSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    // Which Task field produced this grant. Never inferred, always copied.
    grants: {
      type: [{ type: String, enum: Object.values(ASSIGNMENT_GRANT) }],
      default: [],
    },
    capturedAt: {
      type: Date,
      default: Date.now,
    },
    // The maintenance run that preserved this grant (null when written by a
    // future non-purge path).
    purgeId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

clientStaffAssignmentSchema.index(
  { userId: 1, clientId: 1 },
  { unique: true, name: 'client_staff_assignment_unique' }
);
clientStaffAssignmentSchema.index({ userId: 1, grants: 1 });

const ClientStaffAssignment = mongoose.model('ClientStaffAssignment', clientStaffAssignmentSchema);

module.exports = {
  ClientStaffAssignment,
  ASSIGNMENT_GRANT,
};
