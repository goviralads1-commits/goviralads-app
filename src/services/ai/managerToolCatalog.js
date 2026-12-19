'use strict';

// OpenAI function-tool definitions for the existing 13 read-only CRM tools.
// Descriptions come from the real registry; parameter JSON schemas mirror the
// registry Zod schemas. Strict mode requires every property to be listed in
// `required` and `additionalProperties: false`, so optional inputs are nullable
// and null values are stripped before the registry executor validates them.

const OBJECT_ID_PATTERN = '^[a-fA-F0-9]{24}$';
const DATE_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$';

const limitSchema = () => ({
  type: 'integer',
  minimum: 1,
  maximum: 50,
  description: 'Page size from 1 to 50. Use 20 when unsure.',
});
const cursorSchema = () => ({
  type: ['string', 'null'],
  pattern: OBJECT_ID_PATTERN,
  description: 'nextCursor from the previous page, or null for the first page. Records sort by ID descending.',
});
const objectIdSchema = description => ({
  type: ['string', 'null'],
  pattern: OBJECT_ID_PATTERN,
  description,
});
const dateSchema = description => ({
  type: ['string', 'null'],
  pattern: DATE_PATTERN,
  description,
});
const nullableEnumSchema = (values, description) => ({
  type: ['string', 'null'],
  enum: [...values, null],
  description,
});
const nullableTextListSchema = (maxItems, description) => ({
  type: ['array', 'null'],
  maxItems,
  description,
  items: { type: 'string', minLength: 1, maxLength: 200 },
});
const requiredDateSchema = description => ({
  type: 'string',
  pattern: DATE_PATTERN,
  description,
});
// Milestone markers are cosmetic (they never feed the progress calculation), but a
// duplicate or zero step would draw a marker that can never be reached, so the
// shape mirrors the zod guard in the action registry.
const milestoneListSchema = maxItems => ({
  type: ['array', 'null'],
  minItems: 1,
  maxItems,
  description: 'Replacement list of progress-bar markers (1 to 12), or null to leave them unchanged. Each has a name, a whole percentage from 1 to 200 and an optional #rrggbb colour. Reached flags are recalculated automatically.',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'percentage', 'color'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 60, description: 'Marker label, for example "First Draft".' },
      percentage: { type: 'integer', minimum: 1, maximum: 200, description: 'Progress percentage where this marker sits. Must be unique in the list.' },
      color: { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', description: 'Hex colour, or null for the default #6366f1.' },
    },
  },
});
const PLAN_VISIBILITIES = ['PUBLIC', 'SELECTED', 'HIDDEN'];

const TOOL_PARAMETER_BUILDERS = Object.freeze({
  search_clients: () => ({
    limit: limitSchema(),
    cursor: cursorSchema(),
    search: {
      type: ['string', 'null'],
      description: 'Client name or identifier fragment, 2 to 80 characters, or null to list all clients.',
    },
    status: nullableEnumSchema(
      ['ACTIVE', 'PENDING_APPROVAL', 'SUSPENDED'],
      'Optional account status filter, or null for all statuses.'
    ),
  }),
  get_client_summary: () => ({
    clientId: objectIdSchema('Client ID returned by search_clients.'),
  }),
  list_plans: () => ({
    limit: limitSchema(),
    cursor: cursorSchema(),
    categoryId: objectIdSchema('Optional category ID filter, or null for all categories.'),
    search: {
      type: ['string', 'null'],
      minLength: 2,
      maxLength: 80,
      description: 'Plan title fragment, or null to list every plan.',
    },
    isActivePlan: {
      type: ['boolean', 'null'],
      description: 'true for live plans only, false for hidden/draft plans only, or null for all.',
    },
  }),
  get_plan: () => ({
    planId: objectIdSchema('Marketplace Plan ID returned by list_plans. The result also reports referencing task and open enquiry counts.'),
  }),
  list_tasks: () => ({
    limit: limitSchema(),
    cursor: cursorSchema(),
    clientId: objectIdSchema('Optional owning client ID filter, or null for all clients.'),
    status: nullableEnumSchema(
      ['PENDING_APPROVAL', 'PENDING', 'ACTIVE', 'COMPLETED', 'CANCELLED'],
      'Optional task status filter, or null for all statuses.'
    ),
  }),
  get_task: () => ({
    taskId: objectIdSchema('Operational task ID returned by list_tasks.'),
    clientId: objectIdSchema('Optional owning client ID; a mismatch returns not found. Use null when unknown.'),
  }),
  get_task_progress: () => ({
    taskId: objectIdSchema('Operational task ID returned by list_tasks.'),
    clientId: objectIdSchema('Optional owning client ID; a mismatch returns not found. Use null when unknown.'),
  }),
  list_orders: () => ({
    limit: limitSchema(),
    cursor: cursorSchema(),
    clientId: objectIdSchema('Optional owning client ID filter, or null for all clients.'),
    status: nullableEnumSchema(
      ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'IN_PROGRESS', 'COMPLETED'],
      'Optional order status filter, or null for all statuses.'
    ),
  }),
  get_order: () => ({
    orderId: objectIdSchema('Order ID returned by list_orders.'),
    clientId: objectIdSchema('Optional owning client ID; a mismatch returns not found. Use null when unknown.'),
  }),
  get_wallet: () => ({
    clientId: objectIdSchema('Client ID returned by search_clients.'),
  }),
  list_wallet_transactions: () => ({
    limit: limitSchema(),
    cursor: cursorSchema(),
    clientId: objectIdSchema('Client ID returned by search_clients.'),
    fromDate: dateSchema('UTC start date YYYY-MM-DD. Supply together with toDate or set both null.'),
    toDate: dateSchema('UTC end date YYYY-MM-DD. Supply together with fromDate or set both null; range must be 0 to 89 days.'),
  }),
  get_client_report: () => ({
    clientId: objectIdSchema('Client ID returned by search_clients.'),
    fromDate: dateSchema('UTC start date YYYY-MM-DD. Supply together with toDate or set both null for the default last 30 UTC days.'),
    toDate: dateSchema('UTC end date YYYY-MM-DD. Supply together with fromDate or set both null; range must be 0 to 89 days.'),
  }),
  get_business_summary: () => ({
    fromDate: dateSchema('UTC start date YYYY-MM-DD. Supply together with toDate or set both null for the default last 30 UTC days.'),
    toDate: dateSchema('UTC end date YYYY-MM-DD. Supply together with fromDate or set both null; range must be 0 to 89 days.'),
  }),
});

const TOOL_NAMES = Object.freeze(Object.keys(TOOL_PARAMETER_BUILDERS));
const TOOL_NAME_SET = new Set(TOOL_NAMES);

// -----------------------------------------------------------------------------
// Admin action tools. Every one of these only PROPOSES a change; the tool result
// is always PENDING_CONFIRMATION and the CRM record is untouched until the Admin
// confirms through the separate REST endpoint. Passwords and other operator-only
// secrets are deliberately absent from every schema here.
// -----------------------------------------------------------------------------

const ACTION_PARAMETER_BUILDERS = Object.freeze({
  propose_create_client: () => ({
    identifier: {
      type: 'string',
      minLength: 5,
      maxLength: 120,
      description: 'Login email for the new client account.',
    },
    name: optionalTextSchema(120, 'Client contact name, or null to leave empty.'),
    phone: optionalTextSchema(40, 'Phone number, or null to leave empty.'),
    company: optionalTextSchema(120, 'Company name, or null to leave empty.'),
    status: nullableEnumSchema(
      ['ACTIVE', 'SUSPENDED', 'DISABLED'],
      'Initial account status, or null for ACTIVE.'
    ),
  }),
  propose_update_client: () => ({
    clientId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Client ID returned by a read tool. The action is rejected if the client is not an active account.',
    },
    name: optionalTextSchema(120, 'New contact name, or null to leave unchanged.'),
    phone: optionalTextSchema(40, 'New phone number, or null to leave unchanged.'),
    company: optionalTextSchema(120, 'New company name, or null to leave unchanged.'),
    designation: optionalTextSchema(120, 'New designation, or null to leave unchanged.'),
    status: nullableEnumSchema(
      ['ACTIVE', 'SUSPENDED', 'DISABLED'],
      'New account status, or null to leave unchanged.'
    ),
    preferences: {
      type: 'object',
      additionalProperties: false,
      description: 'Notification preferences to change. Set every preference to null to leave it unchanged.',
      properties: {
        emailNotifications: { type: ['boolean', 'null'], description: 'Enable email notifications, or null to leave unchanged.' },
        inAppNotifications: { type: ['boolean', 'null'], description: 'Enable in-app notifications, or null to leave unchanged.' },
        marketingEmails: { type: ['boolean', 'null'], description: 'Enable marketing emails, or null to leave unchanged.' },
      },
      required: ['emailNotifications', 'inAppNotifications', 'marketingEmails'],
    },
  }),
  propose_wallet_adjustment: () => ({
    clientId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Client ID returned by search_clients.',
    },
    credits: {
      type: 'integer',
      minimum: -10000,
      maximum: 10000,
      description: 'Whole credits to add (positive) or remove (negative). Never zero. Credits are never converted to INR.',
    },
    description: {
      type: 'string',
      minLength: 5,
      maxLength: 300,
      description: 'Reason recorded on the wallet transaction.',
    },
    targetPool: nullableEnumSchema(
      ['wallet', 'subscription'],
      'Credit pool to change, or null for the non-expiring wallet pool.'
    ),
    isHidden: {
      type: ['boolean', 'null'],
      description: 'Hide the transaction from the client view. Use null for the default, visible.',
    },
  }),
  propose_create_task: () => ({
    clientId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Client the task is created for, from search_clients. The client wallet is charged when the Admin confirms.',
    },
    title: { type: 'string', minLength: 3, maxLength: 240, description: 'Task title.' },
    creditCost: {
      type: 'integer',
      minimum: 0,
      maximum: 100000,
      description: 'Whole credits charged to the client for this task.',
    },
    description: optionalTextSchema(4000, 'What must be delivered, or null to leave empty.'),
    publicNotes: optionalTextSchema(2000, 'Notes the client can see, or null to leave empty.'),
    internalNotes: optionalTextSchema(2000, 'Admin-only notes, or null to leave empty.'),
    specialInstructions: optionalTextSchema(2000, 'Extra instructions, or null to leave empty.'),
    priority: nullableEnumSchema(['Low', 'Medium', 'High'], 'Priority, or null for Medium.'),
    startDate: requiredDateSchema('Start date YYYY-MM-DD. The Admin assignment form requires one for every execution task.'),
    endDate: dateSchema('Due date YYYY-MM-DD, or null for no deadline.'),
    progressMode: nullableEnumSchema(['AUTO', 'MANUAL'], 'AUTO is calendar based, MANUAL is achieved against target. Null for AUTO.'),
    progressTarget: {
      type: ['integer', 'null'],
      minimum: 1,
      maximum: 100000,
      description: 'Goal quantity for manual progress, or null for the default 100.',
    },
    progressAchieved: { type: ['number', 'null'], minimum: 0, maximum: 100000, description: 'Amount achieved so far, or null for zero.' },
    assignedTo: objectIdSchema('Single accountable user ID, or null to leave unassigned.'),
    assignedUsers: {
      type: ['array', 'null'],
      maxItems: 20,
      description: 'Commission share split across the team, or null for no team assignment. The total must not exceed 100.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          userId: { type: 'string', pattern: OBJECT_ID_PATTERN, description: 'Live CRM user ID.' },
          percentage: { type: 'number', minimum: 0, maximum: 100, description: 'This member of the team commission share.' },
        },
        required: ['userId', 'percentage'],
      },
    },
  }),
  propose_update_task_details: () => ({
    taskId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Operational task ID from list_tasks or get_task. A completed task cannot be edited at all.',
    },
    title: { type: ['string', 'null'], minLength: 3, maxLength: 240, description: 'New title, or null to leave unchanged.' },
    description: optionalTextSchema(4000, 'New description, or null to leave unchanged.'),
    publicNotes: optionalTextSchema(2000, 'New client-visible notes, or null to leave unchanged.'),
    internalNotes: optionalTextSchema(2000, 'New admin-only notes, or null to leave unchanged.'),
    specialInstructions: optionalTextSchema(2000, 'New instructions, or null to leave unchanged.'),
    priority: nullableEnumSchema(['Low', 'Medium', 'High'], 'New priority, or null to leave unchanged.'),
    startDate: dateSchema('New start date YYYY-MM-DD, or null to clear it.'),
    endDate: dateSchema('New due date YYYY-MM-DD, or null to clear it.'),
  }),
  propose_assign_task: () => ({
    taskId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Operational task ID. Read get_task first so the current assignment is known.',
    },
    assignedUsers: {
      type: ['array', 'null'],
      minItems: 1,
      maxItems: 20,
      description: 'Replacement team with commission shares, or null to leave the team unchanged.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          userId: { type: 'string', pattern: OBJECT_ID_PATTERN, description: 'Live CRM user ID.' },
          percentage: { type: 'number', minimum: 0, maximum: 100, description: 'Share of commission for this member.' },
        },
        required: ['userId', 'percentage'],
      },
    },
    assignedTo: objectIdSchema('New accountable owner ID, or null to clear the owner.'),
  }),
  propose_update_task_status: () => ({
    taskId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Operational task ID. Only PENDING and ACTIVE can be set here.',
    },
    status: nullableEnumSchema(
      ['PENDING', 'ACTIVE'],
      'Only PENDING or ACTIVE. Completing a task settles commission and cancelling it does not refund the client credits, so both stay manual in the Admin panel.'
    ),
  }),
  propose_update_task_progress: () => ({
    taskId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Operational task ID.',
    },
    progressMode: nullableEnumSchema(
      ['AUTO', 'MANUAL'],
      'AUTO measures elapsed calendar time, MANUAL measures achieved against the target. Null to leave unchanged.'
    ),
    progressTarget: {
      type: ['integer', 'null'],
      minimum: 1,
      maximum: 100000,
      description: 'Manual goal quantity. Only accepted when the task is MANUAL. Null to leave unchanged.',
    },
    progressAchieved: {
      type: ['number', 'null'],
      minimum: 0,
      maximum: 100000,
      description: 'Manual amount achieved so far. Only accepted when the task is MANUAL. Null to leave unchanged.',
    },
    showProgressDetails: {
      type: ['boolean', 'null'],
      description: 'Whether the client can see progress details. Null to leave unchanged.',
    },
    milestones: milestoneListSchema(12),
  }),
  propose_create_plan: () => ({
    title: { type: 'string', minLength: 3, maxLength: 240, description: 'Marketplace listing title.' },
    description: { type: 'string', minLength: 10, maxLength: 4000, description: 'What the plan delivers.' },
    offerPrice: {
      type: 'integer',
      minimum: 0,
      maximum: 100000,
      description: 'Credits a client pays for this plan. Never derived from the INR price.',
    },
    upiPrice: {
      type: ['number', 'null'],
      minimum: 1,
      maximum: 1000000,
      description: 'Independent INR base price with at most two decimals, or null for a credits-only plan. Never converted from credits.',
    },
    progressTarget: { type: 'integer', minimum: 1, maximum: 100000, description: 'Goal the delivered work is measured against.' },
    categoryId: objectIdSchema('Category ID this plan belongs to, or null for uncategorised.'),
    visibility: nullableEnumSchema(PLAN_VISIBILITIES, 'Who may see the plan. Null for PUBLIC. The listing is still not live while inactive.'),
    priority: nullableEnumSchema(['Low', 'Medium', 'High'], 'Default priority for purchased tasks, or null for Medium.'),
    publicNotes: optionalTextSchema(2000, 'Client-visible notes, or null to leave empty.'),
    internalNotes: optionalTextSchema(2000, 'Admin-only notes, or null to leave empty.'),
    deliveryDuration: {
      type: ['integer', 'null'],
      minimum: 1,
      maximum: 365,
      description: 'Working days promised, or null to leave unset.',
    },
    planRevisions: { type: ['integer', 'null'], minimum: 0, maximum: 100, description: 'Included revision count, or null to leave unset.' },
    planIncluded: nullableTextListSchema(30, 'What is included in the package, or null for none.'),
    planExcluded: nullableTextListSchema(30, 'What is explicitly not included, or null for none.'),
    quantity: { type: ['integer', 'null'], minimum: 0, maximum: 100000, description: 'Stock limit, or null for unlimited.' },
    requireLink: { type: ['boolean', 'null'], description: 'Whether the client must supply a link. Null for false.' },
    requireCustomInput: { type: ['boolean', 'null'], description: 'Whether an extra free-text answer is required. Null for false.' },
    customInputLabel: optionalTextSchema(200, 'Label for the custom input, or null to leave empty.'),
  }),
  propose_update_plan: () => ({
    planId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Marketplace plan ID from list_plans. The preview reports how many purchased tasks and open enquiries depend on it.',
    },
    isActivePlan: {
      type: ['boolean', 'null'],
      description: 'true puts the listing live for clients, false hides it, null to leave unchanged. Activation is refused while required copy is unfinished.',
    },
    categoryId: objectIdSchema('New category ID, or null to leave unchanged.'),
    allowAssignedMilestoneEdit: {
      type: ['boolean', 'null'],
      description: 'Whether assigned staff may edit milestones on purchased tasks. Null to leave unchanged.',
    },
  }),
  propose_edit_plan_details: () => ({
    planId: {
      type: 'string',
      pattern: OBJECT_ID_PATTERN,
      description: 'Marketplace plan ID. Edits are saved as an unpublished draft; an Admin still publishes it from the plan review panel.',
    },
    content: {
      type: 'object',
      additionalProperties: false,
      description: 'Listing copy and commercial values to draft. Set every field that should not change to null.',
      properties: {
        title: { type: ['string', 'null'], minLength: 3, maxLength: 240, description: 'New listing title, or null to leave unchanged.' },
        description: optionalTextSchema(4000, 'New description, or null to leave unchanged.'),
        publicNotes: optionalTextSchema(2000, 'New client-visible notes, or null to leave unchanged.'),
        offerPrice: { type: ['integer', 'null'], minimum: 0, maximum: 100000, description: 'New credit price, or null to leave unchanged.' },
        creditCost: { type: ['integer', 'null'], minimum: 0, maximum: 100000, description: 'New base credit cost, or null to leave unchanged.' },
        upiPrice: { type: ['number', 'null'], minimum: 1, maximum: 1000000, description: 'New INR base price, or null to leave unchanged.' },
        originalPrice: { type: ['number', 'null'], minimum: 0, maximum: 1000000, description: 'Strike-through price shown next to the offer, or null.' },
        visibility: nullableEnumSchema(PLAN_VISIBILITIES, 'Who may see the plan, or null to leave unchanged.'),
        quantity: { type: ['integer', 'null'], minimum: 0, maximum: 100000, description: 'Stock limit, or null to leave unchanged.' },
        deliveryDuration: { type: ['integer', 'null'], minimum: 1, maximum: 365, description: 'Working days promised, or null to leave unchanged.' },
        planRevisions: { type: ['integer', 'null'], minimum: 0, maximum: 100, description: 'Included revisions, or null to leave unchanged.' },
        planIncluded: nullableTextListSchema(30, 'Replacement included-items list, or null to leave unchanged.'),
        planExcluded: nullableTextListSchema(30, 'Replacement excluded-items list, or null to leave unchanged.'),
        requireLink: { type: ['boolean', 'null'], description: 'Require a client link, or null to leave unchanged.' },
        requireCustomInput: { type: ['boolean', 'null'], description: 'Require extra free text, or null to leave unchanged.' },
        customInputLabel: optionalTextSchema(200, 'Label for the custom input, or null to leave unchanged.'),
      },
      required: [
        'title', 'description', 'publicNotes', 'offerPrice', 'creditCost', 'upiPrice', 'originalPrice',
        'visibility', 'quantity', 'deliveryDuration', 'planRevisions', 'planIncluded', 'planExcluded',
        'requireLink', 'requireCustomInput', 'customInputLabel',
      ],
    },
  }),
});

const ACTION_TOOL_NAMES = Object.freeze(Object.keys(ACTION_PARAMETER_BUILDERS));
const ACTION_TOOL_NAME_SET = new Set(ACTION_TOOL_NAMES);

function optionalTextSchema(maxLength, description) {
  return { type: ['string', 'null'], minLength: 1, maxLength, description };
}

function toolShapeFrom(builder) {
  const properties = builder();
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
  };
}

function buildActionTools(registry) {
  const names = Array.isArray(registry?.names) ? registry.names : [];
  if (names.length !== ACTION_TOOL_NAMES.length || ACTION_TOOL_NAMES.some(name => !names.includes(name))) {
    throw new Error('Manager AI action catalog does not match the CRM action registry');
  }
  return Object.freeze(ACTION_TOOL_NAMES.map(name => {
    const definition = registry.get(name);
    const builder = ACTION_PARAMETER_BUILDERS[name];
    if (!definition || !builder) throw new Error(`Unsupported Manager AI action: ${name}`);
    return Object.freeze({
      type: 'function',
      name,
      description: definition.description,
      strict: true,
      parameters: toolShapeFrom(builder),
    });
  }));
}

function buildManagerTools(registry, actionRegistry = null) {
  if (!Array.isArray(registry)) throw new Error('Manager AI tool registry is required');
  const byName = new Map(registry.map(tool => [tool.name, tool]));
  if (registry.length !== TOOL_NAMES.length || TOOL_NAMES.some(name => !byName.has(name))) {
    throw new Error('Manager AI tool catalog does not match the CRM read-only registry');
  }
  const readTools = Object.freeze(registry.map(tool => {
    const builder = TOOL_PARAMETER_BUILDERS[tool.name];
    if (!builder) throw new Error(`Unsupported Manager AI tool: ${tool.name}`);
    return Object.freeze({
      type: 'function',
      name: tool.name,
      description: tool.description,
      strict: true,
      parameters: toolShapeFrom(builder),
    });
  }));
  if (!actionRegistry) return readTools;
  return Object.freeze([...readTools, ...buildActionTools(actionRegistry)]);
}

// Strict tool schemas require nullable optional inputs. The registry Zod
// schemas treat absent keys as optional, so remove explicit nulls at the top
// level before execution.
function stripNullArguments(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const cleaned = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== null && value !== undefined) cleaned[key] = value;
  }
  return cleaned;
}

module.exports = {
  ACTION_TOOL_NAMES,
  ACTION_TOOL_NAME_SET,
  TOOL_NAMES,
  TOOL_NAME_SET,
  buildActionTools,
  buildManagerTools,
  stripNullArguments,
};
