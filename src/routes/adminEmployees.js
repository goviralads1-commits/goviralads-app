const express = require('express');
const User = require('../models/User');
const { Employee, EMPLOYEE_STATUS, EMPLOYEE_ROLES } = require('../models/Employee');
const { ClientEmployeeAssignment, ASSIGNMENT_STATUS } = require('../models/ClientEmployeeAssignment');
const { ROLES } = require('../config');
const { authenticateJWT } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/authorization');

const router = express.Router();

router.use(authenticateJWT);
router.use(requireAdmin);

// ===== TEMPORARY DEBUG ENDPOINT - REMOVE AFTER INVESTIGATION =====
router.get('/debug/employees', async (req, res) => {
  try {
    // 1. Raw MongoDB data (bypasses Mongoose serialization)
    const rawEmployees = await Employee.find({}).sort({ name: 1 }).lean();

    // 2. Serialized data (what GET /admin/employees actually returns)
    const mongooseDocs = await Employee.find({}).sort({ name: 1 }).exec();
    const serializedEmployees = mongooseDocs.map(serializeEmployee);

    // 3. Build side-by-side comparison
    const comparison = rawEmployees.map((raw, i) => {
      const serialized = serializedEmployees[i] || {};
      return {
        raw: {
          _id: raw._id.toString(),
          name: raw.name,
          identifier: raw.identifier,
          userId: raw.userId ? raw.userId.toString() : null,
          isDeleted: raw.isDeleted,
          createdAt: raw.createdAt,
          updatedAt: raw.updatedAt,
        },
        serialized: {
          id: serialized.id || null,
          name: serialized.name || null,
          identifier: serialized.identifier || null,
          userId: serialized.userId || null,
        },
        mismatch: (raw.userId ? raw.userId.toString() : null) !== (serialized.userId || null),
      };
    });

    // 4. Detect duplicates (same identifier, different _id)
    const identifierMap = {};
    rawEmployees.forEach(emp => {
      const key = emp.identifier;
      if (!identifierMap[key]) identifierMap[key] = [];
      identifierMap[key].push(emp._id.toString());
    });
    const duplicates = {};
    Object.entries(identifierMap).forEach(([id, ids]) => {
      if (ids.length > 1) duplicates[id] = ids;
    });

    // 5. Detect duplicates by name
    const nameMap = {};
    rawEmployees.forEach(emp => {
      const key = emp.name.toLowerCase().trim();
      if (!nameMap[key]) nameMap[key] = [];
      nameMap[key].push({ _id: emp._id.toString(), identifier: emp.identifier, userId: emp.userId ? emp.userId.toString() : null });
    });
    const duplicateNames = {};
    Object.entries(nameMap).forEach(([name, entries]) => {
      if (entries.length > 1) duplicateNames[name] = entries;
    });

    return res.status(200).json({
      totalRaw: rawEmployees.length,
      totalSerialized: serializedEmployees.length,
      duplicatesByIdentifier: duplicates,
      duplicatesByName: duplicateNames,
      serializationMismatches: comparison.filter(c => c.mismatch),
      comparison,
    });
  } catch (err) {
    console.error('[DEBUG] /debug/employees error:', err);
    return res.status(500).json({ error: 'Debug endpoint failed' });
  }
});
// ===== END TEMPORARY DEBUG ENDPOINT =====

function normalizeCommissionSettings(settings) {
  if (!settings || typeof settings !== 'object') {
    return undefined;
  }

  const normalized = {};
  if (settings.enabled !== undefined) normalized.enabled = !!settings.enabled;
  if (settings.percentage !== undefined) normalized.percentage = Number(settings.percentage);
  if (settings.notes !== undefined) normalized.notes = String(settings.notes || '').trim();
  return normalized;
}

function serializeEmployee(employee) {
  return {
    id: employee._id.toString(),
    name: employee.name,
    identifier: employee.identifier,
    phone: employee.phone || '',
    defaultRole: employee.defaultRole,
    status: employee.status,
    commissionSettings: employee.commissionSettings || { enabled: false, percentage: 0, notes: '' },
    userId: employee.userId ? employee.userId.toString() : null,
    notes: employee.notes || '',
    createdAt: employee.createdAt,
    updatedAt: employee.updatedAt,
  };
}

function serializeAssignment(assignment) {
  const employee = assignment.employeeId;
  // Commission priority: assignment-level override > Employee default
  let assignmentCommission;
  if (assignment.commissionSettings?.enabled) {
    assignmentCommission = assignment.commissionSettings;
  } else {
    assignmentCommission = employee?.commissionSettings || { enabled: false, percentage: 0, notes: '' };
  }
  return {
    id: assignment._id.toString(),
    clientId: assignment.clientId.toString(),
    employee: employee && employee._id ? serializeEmployee(employee) : { id: assignment.employeeId.toString() },
    // Role from Employee.defaultRole (single source of truth)
    role: employee?.defaultRole || assignment.role,
    status: assignment.status,
    // Commission: assignment override if enabled, else Employee default
    commissionSettings: assignmentCommission,
    assignedBy: assignment.assignedBy ? assignment.assignedBy.toString() : null,
    assignedAt: assignment.assignedAt,
    removedBy: assignment.removedBy ? assignment.removedBy.toString() : null,
    removedAt: assignment.removedAt,
    notes: assignment.notes || '',
    createdAt: assignment.createdAt,
    updatedAt: assignment.updatedAt,
  };
}

router.get('/roles', (_req, res) => {
  return res.status(200).json({
    roles: Object.entries(EMPLOYEE_ROLES).map(([key, value]) => ({
      key,
      value,
    })),
  });
});

// GET /available-users - Get Users not linked to any Employee
// MUST be before /:employeeId to avoid route matching conflict
router.get('/available-users', async (req, res) => {
  try {
    // Get all CLIENT Users only (Employees must be goviralads.com users)
    const allUsers = await User.find({
      isDeleted: { $ne: true },
      role: ROLES.CLIENT,
    }).select('_id identifier profile.name profile.company status role').exec();

    // Get all Employees with linked Users
    const linkedUserIds = await Employee.find({
      userId: { $exists: true, $ne: null },
      isDeleted: { $ne: true },
    }).select('userId').exec();

    // DIAGNOSTIC: Show which Employees have linked Users
    console.log('[DIAG available-users] linkedUserIds raw:', linkedUserIds.map(e => ({ empId: e._id.toString(), userId: e.userId?.toString() })));

    const linkedUserIdSet = new Set(linkedUserIds.map(e => e.userId?.toString()).filter(Boolean));

    // Filter out already-linked Users
    const availableUsers = allUsers
      .filter(u => !linkedUserIdSet.has(u._id.toString()))
      .map(u => ({
        id: u._id.toString(),
        identifier: u.identifier,
        name: u.profile?.name || '',
        company: u.profile?.company || '',
        status: u.status,
        role: u.role,
      }));

    return res.status(200).json({ users: availableUsers });
  } catch (err) {
    console.error('[AVAILABLE USERS] Error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch available users' });
  }
});

// GET /:employeeId - Get single employee detail
router.get('/:employeeId', async (req, res) => {
  try {
    const { employeeId } = req.params;
    const employee = await Employee.findOne({ _id: employeeId, isDeleted: { $ne: true } }).exec();
    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }
    return res.status(200).json({ employee: serializeEmployee(employee) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve employee' });
  }
});

// GET /:employeeId/assignments - Get clients assigned to this employee
router.get('/:employeeId/assignments', async (req, res) => {
  try {
    const { employeeId } = req.params;
    const employee = await Employee.findOne({ _id: employeeId, isDeleted: { $ne: true } }).exec();
    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    const assignments = await ClientEmployeeAssignment.find({
      employeeId,
      status: ASSIGNMENT_STATUS.ACTIVE,
    })
      .populate('clientId', 'identifier name profile')
      .sort({ createdAt: -1 })
      .exec();

    return res.status(200).json({
      employee: serializeEmployee(employee),
      assignments: assignments.map(a => ({
        id: a._id.toString(),
        clientId: a.clientId?._id?.toString() || a.clientId?.toString(),
        clientName: a.clientId?.profile?.name || a.clientId?.name || a.clientId?.identifier || 'Unknown',
        clientIdentifier: a.clientId?.identifier || '',
        role: a.role,
        status: a.status,
        assignedAt: a.assignedAt,
        notes: a.notes || '',
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve employee assignments' });
  }
});

router.get('/', async (req, res) => {
  try {
    const { status, role, search, linkedToUser } = req.query;
    const filter = { isDeleted: { $ne: true } };

    if (status) filter.status = status;
    if (role) filter.defaultRole = role;
    if (linkedToUser === 'true') {
      filter.userId = { $exists: true, $ne: null };
    }
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { identifier: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } },
      ];
    }

    const employees = await Employee.find(filter).sort({ name: 1 }).exec();
    // DIAGNOSTIC: Log raw userId from MongoDB before serialization
    employees.forEach(emp => {
      console.log('[DIAG GET /] _id:', emp._id.toString(), '| userId (raw):', emp.userId, '| userId type:', typeof emp.userId, '| userId is ObjectId:', emp.userId && emp.userId._id ? 'yes' : 'no');
    });
    const serialized = employees.map(serializeEmployee);
    // DIAGNOSTIC: Log serialized userId
    serialized.forEach(s => {
      console.log('[DIAG GET /] serialized id:', s.id, '| serialized userId:', s.userId);
    });
    return res.status(200).json({ employees: serialized });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve employees' });
  }
});

router.post('/', async (req, res) => {
  try {
    const { name, identifier, phone, defaultRole, commissionSettings, notes, userId } = req.body || {};

    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Employee name is required' });
    }
    if (!identifier || !identifier.trim()) {
      return res.status(400).json({ error: 'Employee identifier is required' });
    }
    if (defaultRole && !Object.values(EMPLOYEE_ROLES).includes(defaultRole)) {
      return res.status(400).json({ error: 'Invalid employee role' });
    }

    // Validate userId if provided
    if (userId !== undefined && userId !== null && userId !== '') {
      const user = await User.findById(userId).exec();
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (user.role !== ROLES.CLIENT) {
        return res.status(400).json({ error: 'Only CLIENT users can be linked to an Employee' });
      }
      const existingLink = await Employee.findOne({
        userId: userId,
        isDeleted: { $ne: true },
      }).exec();
      if (existingLink) {
        return res.status(400).json({
          error: 'This User is already linked to another Employee',
          linkedTo: { id: existingLink._id.toString(), name: existingLink.name, identifier: existingLink.identifier },
        });
      }
    }

    const existing = await Employee.findOne({
      identifier: identifier.trim().toLowerCase(),
    }).exec();

    if (existing) {
      return res.status(400).json({ error: 'Employee with this identifier already exists' });
    }

    const employee = await Employee.create({
      name: name.trim(),
      identifier: identifier.trim().toLowerCase(),
      phone: phone ? phone.trim() : '',
      defaultRole: defaultRole || EMPLOYEE_ROLES.OTHER,
      commissionSettings: normalizeCommissionSettings(commissionSettings),
      notes: notes ? notes.trim() : '',
      createdBy: req.user.id,
      userId: (userId !== undefined && userId !== null && userId !== '') ? userId : null,
    });

    return res.status(201).json({ employee: serializeEmployee(employee) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create employee' });
  }
});

router.patch('/:employeeId', async (req, res) => {
  try {
    const { employeeId } = req.params;
    const { name, phone, defaultRole, status, commissionSettings, notes, userId } = req.body || {};

    const employee = await Employee.findOne({ _id: employeeId, isDeleted: { $ne: true } }).exec();
    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    if (defaultRole !== undefined && !Object.values(EMPLOYEE_ROLES).includes(defaultRole)) {
      return res.status(400).json({ error: 'Invalid employee role' });
    }
    if (status !== undefined && !Object.values(EMPLOYEE_STATUS).includes(status)) {
      return res.status(400).json({ error: 'Invalid employee status' });
    }

    // Validate userId if provided
    if (userId !== undefined && userId !== null && userId !== '') {
      const user = await User.findById(userId).exec();
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (user.role !== ROLES.CLIENT) {
        return res.status(400).json({ error: 'Only CLIENT users can be linked to an Employee' });
      }

      // Check if User is already linked to another Employee
      const existingLink = await Employee.findOne({
        userId: userId,
        _id: { $ne: employeeId },
        isDeleted: { $ne: true },
      }).exec();

      if (existingLink) {
        return res.status(400).json({
          error: 'This User is already linked to another Employee',
          linkedTo: {
            id: existingLink._id.toString(),
            name: existingLink.name,
            identifier: existingLink.identifier,
          },
        });
      }
    }

    if (name !== undefined) employee.name = name.trim();
    if (phone !== undefined) employee.phone = phone ? phone.trim() : '';
    if (defaultRole !== undefined) employee.defaultRole = defaultRole;
    if (status !== undefined) employee.status = status;
    if (commissionSettings !== undefined) employee.commissionSettings = normalizeCommissionSettings(commissionSettings);
    if (notes !== undefined) employee.notes = notes ? notes.trim() : '';
    // DIAGNOSTIC: Log PATCH inputs
    console.log('[DIAG PATCH] employeeId from URL:', employeeId);
    console.log('[DIAG PATCH] req.body.userId:', userId);
    console.log('[DIAG PATCH] employee.userId BEFORE assignment:', employee.userId);

    if (userId !== undefined) employee.userId = userId || null;

    console.log('[DIAG PATCH] employee.userId AFTER assignment:', employee.userId);

    await employee.save();

    console.log('[DIAG PATCH] employee.userId AFTER save():', employee.userId);

    // DIAGNOSTIC: Verify directly from MongoDB
    const verify = await Employee.findById(employee._id).lean();
    console.log('[DIAG PATCH] MongoDB verify _id:', verify._id.toString(), '| verify.userId:', verify.userId);

    return res.status(200).json({ employee: serializeEmployee(employee) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update employee' });
  }
});

router.delete('/:employeeId', async (req, res) => {
  try {
    const { employeeId } = req.params;

    const employee = await Employee.findOne({ _id: employeeId, isDeleted: { $ne: true } }).exec();
    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    employee.isDeleted = true;
    employee.deletedAt = new Date();
    employee.status = EMPLOYEE_STATUS.INACTIVE;
    await employee.save();

    await ClientEmployeeAssignment.updateMany(
      { employeeId, status: ASSIGNMENT_STATUS.ACTIVE },
      { status: ASSIGNMENT_STATUS.REMOVED, removedBy: req.user.id, removedAt: new Date() }
    );

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete employee' });
  }
});

router.get('/clients/:clientId/assignments', async (req, res) => {
  try {
    const { clientId } = req.params;

    const client = await User.findById(clientId).exec();
    if (!client || client.role !== ROLES.CLIENT || client.isDeleted) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const assignments = await ClientEmployeeAssignment.find({
      clientId,
      status: ASSIGNMENT_STATUS.ACTIVE,
    })
      .populate('employeeId')
      .sort({ createdAt: -1 })
      .exec();

    return res.status(200).json({
      client: {
        id: client._id.toString(),
        identifier: client.identifier,
      },
      assignments: assignments.map(serializeAssignment),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve client employee assignments' });
  }
});

router.post('/clients/:clientId/assignments', async (req, res) => {
  try {
    const { clientId } = req.params;
    const { employeeId, notes, commissionSettings } = req.body || {};

    const client = await User.findById(clientId).exec();
    if (!client || client.role !== ROLES.CLIENT || client.isDeleted) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const employee = await Employee.findOne({
      _id: employeeId,
      status: EMPLOYEE_STATUS.ACTIVE,
      isDeleted: { $ne: true },
    }).exec();
    if (!employee) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    // Use Employee's defaultRole - no separate role configuration needed
    const assignmentRole = employee.defaultRole;

    // Create assignment - optionally with assignment-level commission override
    const createData = {
      clientId,
      employeeId,
      role: assignmentRole,
      notes: notes ? notes.trim() : '',
      assignedBy: req.user.id,
    };
    if (commissionSettings?.enabled) {
      createData.commissionSettings = normalizeCommissionSettings(commissionSettings);
    }
    const assignment = await ClientEmployeeAssignment.create(createData);

    await assignment.populate('employeeId');
    return res.status(201).json({ assignment: serializeAssignment(assignment) });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(400).json({ error: 'Employee is already assigned to this client' });
    }
    return res.status(500).json({ error: 'Failed to assign employee to client' });
  }
});

router.patch('/clients/:clientId/assignments/:assignmentId', async (req, res) => {
  try {
    const { clientId, assignmentId } = req.params;
    const { notes, commissionSettings } = req.body || {};

    const assignment = await ClientEmployeeAssignment.findOne({
      _id: assignmentId,
      clientId,
      status: ASSIGNMENT_STATUS.ACTIVE,
    }).exec();

    if (!assignment) {
      return res.status(404).json({ error: 'Employee assignment not found' });
    }

    if (notes !== undefined) {
      assignment.notes = notes ? notes.trim() : '';
    }
    // Allow updating assignment-level commission override
    if (commissionSettings !== undefined) {
      if (commissionSettings.enabled) {
        assignment.commissionSettings = normalizeCommissionSettings(commissionSettings);
      } else {
        // Disable override — revert to Employee default
        assignment.commissionSettings = { enabled: false, percentage: 0, notes: '' };
      }
    }

    await assignment.save();
    await assignment.populate('employeeId');
    return res.status(200).json({ assignment: serializeAssignment(assignment) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update employee assignment' });
  }
});

router.delete('/clients/:clientId/assignments/:assignmentId', async (req, res) => {
  try {
    const { clientId, assignmentId } = req.params;

    const assignment = await ClientEmployeeAssignment.findOne({
      _id: assignmentId,
      clientId,
      status: ASSIGNMENT_STATUS.ACTIVE,
    }).exec();

    if (!assignment) {
      return res.status(404).json({ error: 'Employee assignment not found' });
    }

    assignment.status = ASSIGNMENT_STATUS.REMOVED;
    assignment.removedBy = req.user.id;
    assignment.removedAt = new Date();
    await assignment.save();

    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to remove employee assignment' });
  }
});

module.exports = router;
