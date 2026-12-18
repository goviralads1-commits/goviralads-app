'use strict';
function crmError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status, isCrmToolError: true });
}
function createMainAdminPolicy({ User, isMainAdminAccountRecord, config }) {
  return async function verifyActor(userId) {
    if (typeof userId !== 'string' || userId !== config.adminId) throw crmError('FORBIDDEN', 'Verified Main Admin required', 403);
    const user = await User.findById(userId).select('_id role identifier customRole status isDeleted').maxTimeMS(config.queryTimeout).lean().exec();
    if (!user || String(user._id) !== config.adminId || user.status !== 'ACTIVE' || !isMainAdminAccountRecord(user)) {
      throw crmError('FORBIDDEN', 'Verified Main Admin required', 403);
    }
    return Object.freeze({ id: String(user._id), role: 'MAIN_ADMIN' });
  };
}
module.exports = { crmError, createMainAdminPolicy };
