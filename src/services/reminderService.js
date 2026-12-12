/**
 * Automatic Email Reminder Service
 * Sends automatic reminders for upcoming task deadlines
 * 
 * Admin configurable settings:
 * - Days before deadline to send reminder (e.g., 7, 3, 1, 0)
 * - Number of reminders per day
 * - Custom reminder message
 */

const { Task } = require('../models/Task');
const User = require('../models/User');
const emailService = require('./emailService');
const { NOTIFICATION_TYPES, ENTITY_TYPES } = require('./notificationService');
const { deliverReminder } = require('./reminderDeliveryService');

// Default reminder settings (can be customized via admin)
const DEFAULT_SETTINGS = {
  reminderDays: [7, 3, 1, 0], // Days before deadline
  maxRemindersPerDay: 2,
  customMessage: 'Your task deadline is approaching. Please ensure timely completion.',
  enabled: true
};

// Optional process-local cache; the durable journal is authoritative.
const sentReminders = new Map();

/**
 * Get admin reminder settings from database or use defaults
 */
const getReminderSettings = async () => {
  try {
    // Try to get admin with settings
    const admin = await User.findOne({ role: 'ADMIN' }).select('settings').exec();
    if (admin?.settings?.reminders) {
      return { ...DEFAULT_SETTINGS, ...admin.settings.reminders };
    }
  } catch (err) {
    console.error('[REMINDER] Failed to get settings:', err.message);
  }
  return DEFAULT_SETTINGS;
};

/**
 * Calculate days until deadline
 */
const daysUntilDeadline = (deadline) => {
  const now = new Date();
  const deadlineDate = new Date(deadline);
  const diffTime = deadlineDate.getTime() - now.getTime();
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
};

/**
 * Generate reminder key for deduplication
 */
const getReminderKey = (taskId, daysLeft) => {
  const today = new Date().toISOString().split('T')[0];
  return `${taskId}-${daysLeft}-${today}`;
};

/**
 * Check and send reminders for a single task
 */
const idOf = value => String(value?._id || value || '');
const assignmentIds = task => [...new Set([task.assignedTo, ...(task.assignedUsers || []).map(entry => entry.userId)].filter(Boolean).map(idOf))];

// One recipient lookup for the batch, never one client lookup per task.
const getTaskReminderRecipients = async tasks => {
  const assigned = [...new Set(tasks.flatMap(assignmentIds))];
  return User.find({ status: 'ACTIVE', isDeleted: { $ne: true }, $or: [
    { role: 'ADMIN', customRole: null }, { _id: { $in: assigned } },
  ] }).select('identifier profile.email role customRole').lean().exec();
};

const processTaskReminder = async (task, settings, clientAppUrl, recipients = []) => {
  if (!task.deadline || !task.clientId) return;

  const daysLeft = daysUntilDeadline(task.deadline);
  
  // Check if this day is in the reminder schedule
  if (!settings.reminderDays.includes(daysLeft)) return;

  const assigned = new Set(assignmentIds(task));
  const eligibleRecipients = recipients.filter(user => idOf(user) !== idOf(task.clientId)
    && ((user.role === 'ADMIN' && !user.customRole) || assigned.has(idOf(user))));
  try {
    let complete = true;
    for (const recipient of eligibleRecipients) {
      const reminderKey = `${getReminderKey(task._id, daysLeft)}-${idOf(recipient)}`;
      if (sentReminders.has(reminderKey)) continue;
      const email = recipient.profile?.email || recipient.identifier;
      const appUrl = recipient.role === 'ADMIN' ? (process.env.ADMIN_APP_URL || clientAppUrl) : clientAppUrl;
      const delivery = await deliverReminder({
        scope: 'task-deadline', key: reminderKey,
        recipientId: recipient._id, ownerClientId: task.clientId, subjectId: task._id, entityCreatedAt: task.createdAt,
        periodStart: new Date(new Date().toISOString().split('T')[0] + 'T00:00:00.000Z'),
        email: email?.includes('@') ? emailService.buildTaskReminder(email, {
          taskTitle: task.title, deadline: new Date(task.deadline).toLocaleDateString(), daysLeft,
          customMessage: settings.customMessage, taskUrl: `${appUrl}/tasks/${task._id}`,
        }) : null,
        notification: {
          recipientId: recipient._id, type: NOTIFICATION_TYPES.TASK_REMINDER,
          title: `Task Reminder: ${daysLeft === 0 ? 'Due Today!' : `${daysLeft} days left`}`,
          message: `"${task.title}" ${daysLeft === 0 ? 'is due today!' : `is due in ${daysLeft} days`}`,
          notifyByPush: true, pushUrl: `/tasks/${task._id}`,
          relatedEntity: { entityType: ENTITY_TYPES.TASK, entityId: task._id },
        },
        eligible: async recipientId => {
          const user = await User.findById(recipientId).select('role customRole status isDeleted').lean().exec();
          if (!user || user.status !== 'ACTIVE' || user.isDeleted) return false;
          const mainAdmin = user.role === 'ADMIN' && !user.customRole;
          return !!await Task.exists({ _id: task._id, clientId: { $ne: recipientId },
            isDeleted: { $ne: true }, isListedInPlans: { $ne: true },
            status: { $in: ['ACTIVE', 'IN_PROGRESS', 'PENDING_APPROVAL', 'PENDING'] },
            deadline: { $eq: task.deadline, $gte: new Date() },
            ...(mainAdmin ? {} : { $or: [{ assignedTo: recipientId }, { 'assignedUsers.userId': recipientId }] }),
          });
        },
      });
      if (delivery.complete) sentReminders.set(reminderKey, true);
      complete = complete && delivery.complete;
    }
    return { success: eligibleRecipients.length > 0 && complete, taskId: task._id, daysLeft };
  } catch (err) {
    console.error(`[REMINDER] Failed for task ${task._id}:`, err.message);
    return { success: false, taskId: task._id, error: err.message };
  }
};

/**
 * Run the reminder check for all active tasks
 */
const performReminderCheck = async () => {
  console.log('[REMINDER] Starting reminder check...');
  
  const settings = await getReminderSettings();
  
  if (!settings.enabled) {
    console.log('[REMINDER] Reminders disabled, skipping');
    return;
  }

  if (!emailService.isConfigured()) {
    console.log('[REMINDER] Email not configured, skipping');
    return;
  }

  const clientAppUrl = process.env.CLIENT_APP_URL || 'http://localhost:3001';

  // Get all active tasks with deadlines
  const maxDays = Math.max(...settings.reminderDays);
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() + maxDays + 1);

  const tasks = await Task.find({
    status: { $in: ['ACTIVE', 'IN_PROGRESS', 'PENDING_APPROVAL', 'PENDING'] },
    isDeleted: { $ne: true }, isListedInPlans: { $ne: true },
    deadline: { 
      $exists: true, 
      $ne: null,
      $gte: new Date(), // Not past deadline
      $lte: cutoffDate  // Within reminder window
    },
    clientId: { $exists: true, $ne: null }
  }).exec();

  console.log(`[REMINDER] Found ${tasks.length} tasks to check`);

  const recipients = tasks.length ? await getTaskReminderRecipients(tasks) : [];
  const results = [];
  for (const task of tasks) {
    const result = await processTaskReminder(task, settings, clientAppUrl, recipients);
    if (result) results.push(result);
  }

  const sent = results.filter(r => r?.success).length;
  console.log(`[REMINDER] Check complete. ${sent}/${results.length} reminders sent`);
  
  return results;
};

// Share in-flight work with manual triggers without changing their error handling.
let reminderCheckPromise = null;
const runReminderCheck = () => {
  if (reminderCheckPromise) return reminderCheckPromise;
  reminderCheckPromise = Promise.resolve()
    .then(performReminderCheck)
    .finally(() => { reminderCheckPromise = null; });
  return reminderCheckPromise;
};

const runScheduledReminderCheck = () => runReminderCheck().catch(err => {
  console.error('[REMINDER] Scheduled reminder check failed:', err?.message || err);
});

/**
 * Clear old reminder keys (run daily)
 */
const cleanupReminderKeys = () => {
  const today = new Date().toISOString().split('T')[0];
  for (const [key] of sentReminders) {
    if (!key.includes(today)) {
      sentReminders.delete(key);
    }
  }
};

/**
 * Schedule automatic reminder checks
 * Runs every hour between 8am-8pm
 */
let reminderInterval = null;

const startReminderScheduler = () => {
  if (reminderInterval) {
    console.log('[REMINDER] Scheduler already running');
    return;
  }

  // Initial cleanup
  cleanupReminderKeys();

  // Run immediately on start
  void runScheduledReminderCheck();

  // Run every 3 hours
  const THREE_HOURS = 3 * 60 * 60 * 1000;
  reminderInterval = setInterval(() => {
    const hour = new Date().getHours();
    // Only run between 8am and 8pm
    if (hour >= 8 && hour <= 20) {
      cleanupReminderKeys();
      return runScheduledReminderCheck();
    }
  }, THREE_HOURS);

  console.log('[REMINDER] Scheduler started (runs every 3 hours, 8am-8pm)');
};

const stopReminderScheduler = () => {
  if (reminderInterval) {
    clearInterval(reminderInterval);
    reminderInterval = null;
    console.log('[REMINDER] Scheduler stopped');
  }
};

module.exports = {
  runReminderCheck,
  startReminderScheduler,
  stopReminderScheduler,
  getReminderSettings,
  getTaskReminderRecipients,
  processTaskReminder,
  DEFAULT_SETTINGS
};
