const cron = require('node-cron');
const { Task } = require('../models/Task');
const User = require('../models/User');
const Ticket = require('../models/Ticket');
const Notification = require('../models/Notification');
const emailService = require('./emailService');
const { ENTITY_TYPES } = require('./notificationService');
const { deliverReminder } = require('./reminderDeliveryService');
const { getTaskReminderRecipients, processTaskReminder } = require('./reminderService');

// Manual triggers and cron callbacks share one in-flight run per job in this process.
const guardJob = (name, work) => {
  let inFlight = null;
  return () => {
    if (inFlight) return inFlight;
    inFlight = Promise.resolve()
      .then(work)
      .catch(err => {
        console.error(`[REMINDER] ${name} failed:`, err?.message || err);
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  };
};

const scheduledJobs = new Map();
const registerScheduler = (expression, work) => {
  if (scheduledJobs.has(expression)) return;
  scheduledJobs.set(expression, cron.schedule(expression, work));
};

// Reminder Settings (stored in-memory, can be moved to DB later)
let reminderSettings = {
  taskDeadline: {
    enabled: true,
    daysBefore: 3,
    message: 'Your task deadline is approaching. Please complete it on time.'
  },
  taskOverdue: {
    enabled: true,
    message: 'This task is overdue. Please take immediate action.'
  },
  planExpiry: {
    enabled: true,
    daysBefore: 7,
    message: 'Your plan is about to expire. Renew to continue using the service.'
  }
};

// Get settings
const getSettings = () => reminderSettings;

// Update settings
const updateSettings = (newSettings) => {
  reminderSettings = { ...reminderSettings, ...newSettings };
  console.log('[REMINDER] Settings updated:', reminderSettings);
};

async function deliverTaskEmail(task, now, daysLeft, plan) {
  const day = now.toISOString().split('T')[0];
  const setting = plan ? reminderSettings.planExpiry : reminderSettings.taskDeadline;
  return deliverReminder({
    scope: plan ? 'plan-expiry' : 'task-deadline', key: `${task._id}-${daysLeft}-${day}`,
    recipientId: task.clientId._id, subjectId: task._id, entityCreatedAt: task.createdAt,
    periodStart: new Date(day + 'T00:00:00.000Z'),
    email: emailService.buildTaskReminder(task.clientId.identifier, {
      taskTitle: plan ? `Plan: ${task.title}` : task.title,
      deadline: new Date(task.deadline).toLocaleDateString(), daysLeft,
      customMessage: setting.message, taskUrl: `http://localhost:5175/tasks/${task._id}`,
    }),
    eligible: async (recipientId) => !!await Task.exists({
      _id: task._id, clientId: recipientId, mode: plan ? 'PLAN' : 'TASK',
      deadline: { $eq: task.deadline, $gte: new Date() },
      status: { $nin: ['COMPLETE', 'CANCELLED'] },
    }) && !!await User.exists({ _id: recipientId }),
  });
}

// 1) TASK DEADLINE REMINDER - Runs daily at 9 AM
const checkTaskDeadlines = guardJob('Task deadline check', async () => {
  if (!reminderSettings.taskDeadline.enabled) return;
  
  try {
    const now = new Date();
    const futureDate = new Date();
    futureDate.setDate(now.getDate() + reminderSettings.taskDeadline.daysBefore);
    
    const tasks = await Task.find({
      mode: 'TASK',
      clientId: { $ne: null },
      deadline: {
        $gte: now,
        $lte: futureDate
      },
      status: { $in: ['ACTIVE', 'IN_PROGRESS', 'PENDING_APPROVAL', 'PENDING'] },
      isDeleted: { $ne: true }, isListedInPlans: { $ne: true },
    });

    console.log(`[REMINDER] Found ${tasks.length} tasks with upcoming deadlines`);
    const recipients = tasks.length ? await getTaskReminderRecipients(tasks) : [];
    const settings = {
      reminderDays: Array.from({ length: reminderSettings.taskDeadline.daysBefore + 1 }, (_, day) => day),
      customMessage: reminderSettings.taskDeadline.message,
    };
    for (const task of tasks) {
      await processTaskReminder(task, settings, process.env.CLIENT_APP_URL || 'http://localhost:3001', recipients);
    }
  } catch (error) {
    console.error('[REMINDER] Error checking task deadlines:', error.message);
  }
});

// 2) TASK OVERDUE DETECTION - Runs daily at 10 AM (Admin only, fire once)
const checkOverdueTasks = guardJob('Task overdue check', async () => {
  if (!reminderSettings.taskOverdue.enabled) return;
  
  try {
    const now = new Date();
    now.setHours(0, 0, 0, 0); // Start of today
    
    // Find overdue tasks: endDate < today, status not COMPLETED/CANCELLED
    const tasks = await Task.find({
      clientId: { $ne: null },
      endDate: { $lt: now },
      status: { $nin: ['COMPLETED', 'CANCELLED'] }
    }).populate('clientId', 'identifier');
    
    console.log(`[OVERDUE] Found ${tasks.length} overdue tasks`);
    
    if (tasks.length === 0) return;
    
    // Get admin user
    const { mainAdminIdentifier } = require('../config');
    const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
    
    if (!adminUser) {
      console.log('[OVERDUE] No admin user found');
      return;
    }
    
    for (const task of tasks) {
      // Check if overdue notification already sent for this task
      const existingNotification = await Notification.findOne({
        recipientId: adminUser._id,
        type: 'TASK_OVERDUE',
        'relatedEntity.entityId': task._id
      }).exec();
      
      if (existingNotification) {
        console.log(`[OVERDUE] Already notified for task ${task._id}, skipping`);
        continue;
      }
      
      const daysOverdue = Math.ceil((now - new Date(task.endDate)) / (1000 * 60 * 60 * 24));
      const clientName = task.clientId?.identifier || 'Unknown';
      
      // Notify Admin (in-app notification only)
      try {
        const delivery = await deliverReminder({
          scope: 'task-overdue', key: `${task._id}-${adminUser._id}`,
          recipientId: adminUser._id, ownerClientId: task.clientId._id, subjectId: task._id,
          // Existing visible notification history was checked above.
          periodStart: new Date(), entityCreatedAt: task.createdAt,
          notification: {
            recipientId: adminUser._id, type: 'TASK_OVERDUE', title: 'Task Overdue',
            message: `Task "${task.title}" for ${clientName} is ${daysOverdue} day(s) overdue.`,
            relatedEntity: { entityType: ENTITY_TYPES.TASK, entityId: task._id },
          },
          eligible: async () => !!await Task.exists({ _id: task._id,
            clientId: task.clientId._id, endDate: { $lt: now },
            status: { $nin: ['COMPLETED', 'CANCELLED'] },
          }) && !!await User.exists({ _id: adminUser._id }),
        });
        if (delivery.complete) console.log(`[OVERDUE] Notified admin for task ${task._id}`);
      } catch (notifErr) {
        console.error('[OVERDUE] Failed to notify admin:', notifErr.message);
      }
    }
  } catch (error) {
    console.error('[OVERDUE] Error checking overdue tasks:', error.message);
  }
});

// 3) PLAN EXPIRY REMINDER - Runs daily at 8 AM
const checkPlanExpiry = guardJob('Plan expiry check', async () => {
  if (!reminderSettings.planExpiry.enabled) return;
  
  try {
    const now = new Date();
    const futureDate = new Date();
    futureDate.setDate(now.getDate() + reminderSettings.planExpiry.daysBefore);
    
    const tasks = await Task.find({
      mode: 'PLAN',
      clientId: { $ne: null },
      deadline: {
        $gte: now,
        $lte: futureDate
      },
      status: { $nin: ['COMPLETE', 'CANCELLED'] }
    }).populate('clientId', 'identifier');
    
    console.log(`[REMINDER] Found ${tasks.length} plans expiring soon`);
    
    for (const task of tasks) {
      if (!task.clientId || !task.clientId.identifier) continue;
      
      const daysLeft = Math.ceil((new Date(task.deadline) - now) / (1000 * 60 * 60 * 24));
      
      const delivery = await deliverTaskEmail(task, now, daysLeft, true);
      if (delivery.complete) console.log(`[REMINDER] Plan expiry reminder accepted for task ${task._id}`);
    }
  } catch (error) {
    console.error('[REMINDER] Error checking plan expiry:', error.message);
  }
});

// 4) SCHEDULED TASK AUTO-START - Runs every 10 minutes
const autoStartScheduledTasks = guardJob('Task auto-start check', async () => {
  try {
    const now = new Date();
    
    // Find all PENDING tasks where startDate has passed
    const tasks = await Task.find({
      status: 'PENDING',
      startDate: { $lte: now },
      clientId: { $ne: null } // Only client tasks, not plans
    });
    
    if (tasks.length === 0) {
      console.log('[CRON AUTO-START] No scheduled tasks to start');
      return;
    }
    
    console.log(`[CRON AUTO-START] Found ${tasks.length} task(s) ready to start`);
    
    for (const task of tasks) {
      task.status = 'ACTIVE';
      await task.save();
      console.log(`[CRON AUTO-START] Task ${task._id} started (${task.title})`);
    }
    
    console.log(`[CRON AUTO-START] Successfully started ${tasks.length} task(s)`);
  } catch (error) {
    console.error('[CRON AUTO-START] Error auto-starting scheduled tasks:', error.message);
  }
});

// 5) Already handled in ticket reply endpoints, but we export the function
const sendTicketReplyEmail = async (ticket, replyMessage, recipientRole) => {
  try {
    if (recipientRole === 'CLIENT') {
      const recipient = await User.findById(ticket.clientId);
      if (!recipient) return;

      await emailService.sendTicketReply(recipient.identifier, {
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        message: replyMessage,
        ticketUrl: `http://localhost:5175/tickets/${ticket._id}`
      });
      console.log(`[REMINDER] Sent ticket reply email to ${recipient.identifier}`);
      return;
    }

    // Admin-facing ticket reply emails go to the central Admin inbox.
    const client = await User.findById(ticket.clientId);
    const adminEmail = emailService.getAdminNotificationEmail();
    await emailService.sendClientReply(adminEmail, {
      ticketNumber: ticket.ticketNumber,
      subject: ticket.subject,
      clientEmail: client?.identifier || 'Unknown',
      message: replyMessage,
      ticketUrl: `http://localhost:5173/tickets/${ticket._id}`
    });
    console.log(`[REMINDER] Sent ticket reply email to ${adminEmail}`);
  } catch (error) {
    console.error('[REMINDER] Error sending ticket reply email:', error.message);
  }
};

// Start all schedulers
const startSchedulers = () => {
  console.log('[REMINDER] Starting reminder schedulers...');
  
  // Task deadline reminder - Daily at 9:00 AM
  registerScheduler('0 9 * * *', checkTaskDeadlines);
  
  // Task overdue reminder - Daily at 10:00 AM
  registerScheduler('0 10 * * *', checkOverdueTasks);
  
  // Plan expiry reminder - Daily at 8:00 AM
  registerScheduler('0 8 * * *', checkPlanExpiry);
  
  // Auto-start scheduled tasks - Every 10 minutes
  registerScheduler('*/10 * * * *', autoStartScheduledTasks);
  
  console.log('[REMINDER] Schedulers started successfully');
  console.log('[REMINDER] - Task deadlines: Daily at 9:00 AM');
  console.log('[REMINDER] - Task overdue: Daily at 10:00 AM');
  console.log('[REMINDER] - Plan expiry: Daily at 8:00 AM');
  console.log('[REMINDER] - Auto-start scheduled tasks: Every 10 minutes');
};

// Manual trigger for testing
const triggerNow = async (type) => {
  console.log(`[REMINDER] Manually triggering ${type} check...`);
  switch(type) {
    case 'deadline':
      await checkTaskDeadlines();
      break;
    case 'overdue':
      await checkOverdueTasks();
      break;
    case 'expiry':
      await checkPlanExpiry();
      break;
    case 'autostart':
      await autoStartScheduledTasks();
      break;
    default:
      console.log('[REMINDER] Unknown type');
  }
};

module.exports = {
  startSchedulers,
  triggerNow,
  sendTicketReplyEmail,
  getSettings,
  updateSettings,
  autoStartScheduledTasks // Export for manual testing
};
