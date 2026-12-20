import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { validateEnv } from '../../config/env';
import { connectMongo, disconnectMongo, isMongoConfigured } from '../../infrastructure/mongodb/client';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { findLatestEventPayloadByCorrelationIdForOrg } from './messages.repository';

/**
 * Regression test for a real cross-tenant leak found during the Phase 4
 * isolation audit: correlationId is client-controlled (x-correlation-id
 * header, see middleware/requestLogger.ts) and NOT globally unique on
 * EventIngest, so an org-unscoped lookup by correlationId could return a
 * different organization's event payload. Requires a configured MongoDB database
 * (MONGODB_URI) — skipped otherwise.
 */
describe('messages isolation — correlationId lookups never cross tenants', () => {
  if (!validateEnv().RUN_MONGODB_INTEGRATION_TESTS || !isMongoConfigured()) {
    it('skipped — MongoDB integration tests are disabled or no database is configured', () => {});
    return;
  }

  const sharedCorrelationId = `isolation-test-${randomUUID()}`;
  let orgAId: string;
  let orgBId: string;

  before(async () => {
    await connectMongo();
    orgAId = randomUUID();
    orgBId = randomUUID();
    const now = new Date();
    await getCollection('dialog_organizations').insertMany([
      { _id: orgAId, name: 'Isolation Test Org A', slug: `isolation-test-a-${randomUUID()}`, isActive: true, createdAt: now, updatedAt: now },
      { _id: orgBId, name: 'Isolation Test Org B', slug: `isolation-test-b-${randomUUID()}`, isActive: true, createdAt: now, updatedAt: now },
    ]);

    // Org A ingests an event; Org B will later send a message reusing the
    // same client-chosen correlationId (e.g. a predictable order/task id).
    await getCollection('dialog_event_ingests').insertOne({
      _id: randomUUID(),
        organizationId: orgAId,
        correlationId: sharedCorrelationId,
        eventKey: 'isolation_test_event',
        idempotencyKey: `isolation-test-idem-${randomUUID()}`,
        recipientPhone: '10000000000',
        payload: { taskId: 'ORG-A-CONFIDENTIAL-TASK-ID' },
        status: 'RECEIVED',
        createdAt: now,
        updatedAt: now,
    });
  });

  after(async () => {
    await getCollection('dialog_event_ingests').deleteMany({ organizationId: { $in: [orgAId, orgBId] } });
    await getCollection('dialog_organizations').deleteMany({ _id: { $in: [orgAId, orgBId] } });
    await disconnectMongo();
  });

  it("returns Org A's own payload when Org A looks up its own correlationId", async () => {
    const payload = await findLatestEventPayloadByCorrelationIdForOrg(orgAId, sharedCorrelationId);
    assert.equal(payload?.taskId, 'ORG-A-CONFIDENTIAL-TASK-ID');
  });

  it("returns nothing for Org B on the same correlationId — the leak this test guards against", async () => {
    const payload = await findLatestEventPayloadByCorrelationIdForOrg(orgBId, sharedCorrelationId);
    assert.equal(payload, null);
  });
});
