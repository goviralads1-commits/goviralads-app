'use strict';

// Wires Manager AI to the existing read-only CRM tool layer (same service,
// registry, executor, Main Admin policy and security store used by the MCP
// connector). No write methods are exposed.

const { createSecurityStore } = require('../crmTools/securityStore');
const { createMainAdminPolicy } = require('../crmTools/policy');
const { createReadService } = require('../crmTools/readService');
const { createToolRegistry, createToolExecutor } = require('../crmTools/registry');
const { createManagerContextResolver } = require('./managerContextResolver');
const { isMainAdminAccountRecord } = require('../../middleware/authorization');

const MANAGER_TOOL_SCOPE = 'crm.read';
const MANAGER_TRANSPORT = 'manager_ai';

function createManagerRuntime(overrides = {}) {
  const User = overrides.User || require('../../models/User');
  const Task = overrides.Task || require('../../models/Task').Task;
  const Order = overrides.Order || require('../../models/Order').Order;
  const Wallet = overrides.Wallet || require('../../models/Wallet');
  const WalletTransaction = overrides.WalletTransaction || require('../../models/WalletTransaction').WalletTransaction;
  // Plan usage counts come from the Plan Support threads, so the read layer can
  // report dependencies before an Admin confirms a risky plan change.
  const PlanInquiry = overrides.PlanInquiry || require('../../models/PlanInquiry').PlanInquiry;
  const reporting = overrides.reporting || require('../reportingService');
  const SecurityRecord = overrides.SecurityRecord || require('../../models/McpSecurityRecord');
  const config = {
    scope: MANAGER_TOOL_SCOPE,
    queryTimeout: overrides.queryTimeout || 3000,
  };
  const store = overrides.store || createSecurityStore(SecurityRecord);
  const service = overrides.service || createReadService({
    User,
    Task,
    Order,
    Wallet,
    WalletTransaction,
    PlanInquiry,
    reporting,
    config,
  });
  const registry = overrides.registry || createToolRegistry(service);
  const contextResolver = overrides.contextResolver || createManagerContextResolver({
    User,
    Task,
    queryTimeout: config.queryTimeout,
  });
  const resolveContext = overrides.resolveContext || (input => contextResolver.resolve(input));
  const executorCache = new Map();
  let ready = null;

  async function ensureStore() {
    if (overrides.skipStoreInitialize) return;
    if (!ready) {
      ready = (async () => {
        if (typeof SecurityRecord.createCollection === 'function') {
          try {
            await SecurityRecord.createCollection();
          } catch (error) {
            // The shared MCP security collection may already exist.
            const exists = error?.code === 48 || /already exists/i.test(String(error?.message || ''));
            if (!exists) throw error;
          }
        }
        if (typeof SecurityRecord.createIndexes === 'function') {
          await SecurityRecord.createIndexes();
        }
      })().catch(error => {
        ready = null;
        throw error;
      });
    }
    return ready;
  }

  function getExecutor(adminId) {
    const key = String(adminId);
    if (!executorCache.has(key)) {
      // The policy is pinned to the authenticated Main Admin account ID, and
      // re-verifies the live DB account before every tool read.
      const verifyActor = createMainAdminPolicy({
        User,
        isMainAdminAccountRecord,
        config: { adminId: key, queryTimeout: config.queryTimeout },
      });
      executorCache.set(key, createToolExecutor({ registry, verifyActor, store }));
    }
    return executorCache.get(key);
  }

  return {
    store,
    registry,
    ensureStore,
    getExecutor,
    resolveContext,
  };
}

module.exports = {
  MANAGER_TOOL_SCOPE,
  MANAGER_TRANSPORT,
  createManagerRuntime,
};
