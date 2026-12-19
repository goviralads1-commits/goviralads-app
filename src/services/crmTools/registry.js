'use strict';
const { z } = require('zod');
const { randomUUID } = require('node:crypto');
const { crmError } = require('./policy');
const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Use a CRM record ID returned by a read tool').transform(s => s.toLowerCase());
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, 'Use a valid UTC calendar date');
const page = { limit: z.number().int().min(1).max(50).default(20), cursor: objectId.optional().describe('nextCursor from the previous page; records sort by ID descending') };
const client = { clientId: objectId };
const task = { taskId: objectId, clientId: objectId.optional().describe('Optional owning client ID; a mismatch returns not found') };
const range = { fromDate: date.optional(), toDate: date.optional() };
function ranged(shape) {
  return z.object(shape).strict().superRefine((args, ctx) => {
    if (!!args.fromDate !== !!args.toDate) ctx.addIssue({ code: 'custom', message: 'Supply both dates or neither' });
    if (args.fromDate && args.toDate) {
      const days = (new Date(args.toDate) - new Date(args.fromDate)) / 86400000;
      if (days < 0 || days >= 90) ctx.addIssue({ code: 'custom', message: 'Choose an ordered range of at most 90 UTC days' });
    }
  });
}
function createToolRegistry(service) {
  const definitions = [
    ['search_clients', 'Search non-deleted CRM clients by name or identifier. Contact identifiers are not returned. Use when resolving a client ID.', z.object({ ...page, search: z.string().trim().min(2).max(80).optional(), status: z.enum(['ACTIVE', 'PENDING_APPROVAL', 'SUSPENDED']).optional() }).strict()],
    ['get_client_summary', 'Read a client name, account status and timestamps. Use this after search_clients.', z.object(client).strict()],
    ['list_plans', 'List and search marketplace Plans, not operational tasks. Filter by category, live/hidden state or title fragment. Includes independent credit and INR prices; never converts between denominations.', z.object({ ...page, categoryId: objectId.optional(), search: z.string().trim().min(2).max(80).optional(), isActivePlan: z.boolean().optional() }).strict()],
    ['get_plan', 'Read full marketplace Plan details plus usage: referencing task count and open Plan Support threads. Does not publish, edit or purchase it.', z.object({ planId: objectId }).strict()],
    ['list_tasks', 'List non-deleted operational tasks. Optionally filter by owning client and status. Excludes marketplace Plans.', z.object({ ...page, clientId: objectId.optional(), status: z.enum(['PENDING_APPROVAL', 'PENDING', 'ACTIVE', 'COMPLETED', 'CANCELLED']).optional() }).strict()],
    ['get_task', 'Read task details, notes and the current assignment (assignedTo plus assignedUsers percentages). Read this before proposing any task change.', z.object(task).strict()],
    ['get_task_progress', 'Read stored progress and up to 50 saved milestones. No recalculation, status change, commission or notification is triggered.', z.object(task).strict()],
    ['list_orders', 'List non-archived orders, optionally filtered by client and order status. Use the returned internal ID for get_order.', z.object({ ...page, clientId: objectId.optional(), status: z.enum(['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'IN_PROGRESS', 'COMPLETED']).optional() }).strict()],
    ['get_order', 'Read order status, payment method and recorded total. Excludes payment references, client inputs and internal financials.', z.object({ orderId: objectId, clientId: objectId.optional() }).strict()],
    ['get_wallet', 'Read the client credit pools and expiry-aware available balance. Does not expire or adjust stored credits.', z.object(client).strict()],
    ['list_wallet_transactions', 'Read paginated visible credit movements for one client. Optional UTC dates must be supplied together and span at most 90 days.', ranged({ ...page, ...client, ...range })],
    ['get_client_report', 'Read client task counts and completion rate by task creation date. Defaults to the last 30 UTC dates; maximum 90 days. Not a financial report.', ranged({ ...client, ...range })],
    ['get_business_summary', 'Main Admin business summary: clients/orders created and operational task status counts. Defaults to 30 UTC dates; maximum 90 days. Not revenue.', ranged(range)],
  ];
  return Object.freeze(definitions.map(([name, description, schema]) => Object.freeze({ name, description, schema,
    run: service[name], annotations: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }) })));
}
function createToolExecutor({ registry, verifyActor, store, now = () => Date.now() }) {
  const byName = new Map(registry.map(tool => [tool.name, tool]));
  let running = 0;
  return async function execute(name, input, context) {
    const started = now();
    const requestId = randomUUID();
    const tool = byName.get(name);
    let actor;
    let resourceIds = [];
    const operation = tool ? tool.name : 'unknown_tool';
    let acquired = false;
    try {
      if (!context || context.scope !== 'crm.read') throw crmError('FORBIDDEN', 'Read scope required', 403);
      actor = await verifyActor(context.userId);
      await store.limit(`tools:${actor.id}`, 30);
      if (!tool || typeof tool.run !== 'function') throw crmError('UNKNOWN_TOOL', 'Only registered read-only tools are available', 404);
      const parsed = tool.schema.safeParse(input == null ? {} : input);
      if (!parsed.success) throw crmError('INVALID_ARGUMENTS', 'Invalid arguments: use the tool schema and bounded date/page limits');
      const args = parsed.data;
      resourceIds = ['clientId', 'taskId', 'planId', 'orderId'].map(key => args[key]).filter(Boolean);
      if (name.endsWith('_report') || name === 'get_business_summary') {
        if (!args.fromDate) {
          args.toDate = new Date(now()).toISOString().slice(0, 10);
          args.fromDate = new Date(now() - 29 * 86400000).toISOString().slice(0, 10);
        }
      }
      if (running >= 2) throw crmError('BUSY', 'At most two connector reads may run concurrently', 429);
      running++;
      acquired = true;
      await store.audit({ requestId, actorId: actor.id, operation, outcome: 'STARTED', resourceIds, transport: context.transport });
      const result = { tool: name, asOf: new Date(now()).toISOString(), data: await tool.run(args) };
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 48 * 1024) throw crmError('OUTPUT_LIMIT', 'Result exceeds 48 KiB; reduce the page size');
      await store.audit({ requestId, actorId: actor.id, operation, outcome: 'SUCCESS', resourceIds, durationMs: now() - started, transport: context.transport });
      return result;
    } catch (error) {
      const safe = error.isCrmToolError ? error : crmError(error.status === 429 ? 'RATE_LIMIT' : 'UNAVAILABLE',
        error.status === 429 ? 'Connector rate limit exceeded' : 'CRM read unavailable', error.status === 429 ? 429 : 503);
      try {
        await store.audit({ requestId, actorId: actor?.id, operation, outcome: 'DENIED_OR_FAILED', code: safe.code,
          resourceIds, durationMs: now() - started, transport: context?.transport });
      } catch {
        throw crmError('AUDIT_UNAVAILABLE', 'Connector audit unavailable; read denied', 503);
      }
      throw safe;
    } finally {
      if (acquired) running--;
    }
  };
}
module.exports = { createToolRegistry, createToolExecutor };
