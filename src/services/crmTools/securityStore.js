'use strict';
const { createHash, randomBytes } = require('node:crypto');
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');

function createSecurityStore(Record, now = () => Date.now()) {
  const key = (kind, token) => `${kind}:${digest(token)}`;
  const filter = (kind, token) => ({ _id: key(kind, token), kind, expiresAt: { $gt: new Date(now()) } });
  const finish = query => query.maxTimeMS(3000).lean().exec();
  return {
    async initialize() {
      await Record.createCollection();
      await Record.createIndexes();
    },
    async put(kind, token, data, ttl) {
      if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('Invalid security record lifetime');
      await Record.create({ _id: key(kind, token), kind, data, expiresAt: new Date(now() + ttl * 1000) });
    },
    async get(kind, token) {
      const row = await finish(Record.findOne(filter(kind, token)));
      return row ? { ...row.data, expiresAt: row.expiresAt } : null;
    },
    async consume(kind, token) {
      const row = await finish(Record.findOneAndDelete(filter(kind, token)));
      return row ? { ...row.data, expiresAt: row.expiresAt } : null;
    },
    async claimRefresh(token) {
      const row = await finish(Record.findOneAndUpdate({ ...filter('refresh', token), 'data.used': false },
        { $set: { 'data.used': true } }, { new: false }));
      return row ? { ...row.data, expiresAt: row.expiresAt } : null;
    },
    async revokeGrant(token) {
      await Record.updateOne(filter('grant', token), { $set: { 'data.revoked': true } }).maxTimeMS(3000).exec();
    },
    async limit(subject, maximum, windowSeconds = 60) {
      const bucket = Math.floor(now() / (windowSeconds * 1000));
      const id = key('rate', `${subject}:${bucket}`);
      const update = { $inc: { count: 1 }, $setOnInsert: { kind: 'rate', expiresAt: new Date((bucket + 2) * windowSeconds * 1000) } };
      let row;
      try {
        row = await finish(Record.findOneAndUpdate({ _id: id }, update, { upsert: true, new: true }));
      } catch (error) {
        if (error.code !== 11000) throw error;
        row = await finish(Record.findOneAndUpdate({ _id: id }, { $inc: { count: 1 } }, { new: true }));
      }
      if (!row || row.count > maximum) {
        const error = new Error('CRM connector rate limit exceeded');
        error.status = 429;
        throw error;
      }
    },
    async audit(event) {
      // Explicit projection prevents callers from accidentally logging secrets or results.
      const data = { requestId: event.requestId, actorId: event.actorId || null, transport: event.transport || 'mcp',
        operation: event.operation, outcome: event.outcome, code: event.code || null,
        resourceIds: event.resourceIds || [], durationMs: event.durationMs || 0 };
      await this.put('audit', randomToken(), data, 90 * 86400);
    },
  };
}
module.exports = { createSecurityStore, digest, randomToken };
