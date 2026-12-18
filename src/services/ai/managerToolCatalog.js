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
  }),
  get_plan: () => ({
    planId: objectIdSchema('Marketplace Plan ID returned by list_plans.'),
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

function buildManagerTools(registry) {
  if (!Array.isArray(registry)) throw new Error('Manager AI tool registry is required');
  const byName = new Map(registry.map(tool => [tool.name, tool]));
  if (registry.length !== TOOL_NAMES.length || TOOL_NAMES.some(name => !byName.has(name))) {
    throw new Error('Manager AI tool catalog does not match the CRM read-only registry');
  }
  return Object.freeze(registry.map(tool => {
    const builder = TOOL_PARAMETER_BUILDERS[tool.name];
    if (!builder) throw new Error(`Unsupported Manager AI tool: ${tool.name}`);
    const properties = builder();
    return Object.freeze({
      type: 'function',
      name: tool.name,
      description: tool.description,
      strict: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties,
        required: Object.keys(properties),
      },
    });
  }));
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
  TOOL_NAMES,
  TOOL_NAME_SET,
  buildManagerTools,
  stripNullArguments,
};
