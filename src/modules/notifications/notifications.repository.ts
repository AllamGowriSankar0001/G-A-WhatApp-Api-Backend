import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import type { EventIngestDto, EventIngestStatus, ExecutionStatus } from './notifications.schemas';
import type { NotificationSource } from '../../shared/database/types';

type EventIngestRow = Document & {
  _id: string;
  organizationId: string;
  correlationId: string;
  eventKey: string;
  idempotencyKey: string;
  recipientPhone: string;
  status: EventIngestStatus;
  errorMessage: string | null;
  processedAt: Date | null;
  createdAt: Date;
};

function toEventIngestDto(row: EventIngestRow): EventIngestDto {
  return {
    id: row._id,
    organizationId: row.organizationId,
    correlationId: row.correlationId,
    eventKey: row.eventKey,
    idempotencyKey: row.idempotencyKey,
    recipientPhone: row.recipientPhone,
    status: row.status,
    errorMessage: row.errorMessage,
    processedAt: row.processedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function insertEventIngest(input: {
  organizationId: string;
  correlationId: string;
  eventKey: string;
  idempotencyKey: string;
  recipientPhone: string;
  payload: Record<string, unknown>;
  apiKeyId?: string;
}): Promise<EventIngestDto> {
  const now = new Date();
  const row: EventIngestRow & { payload: Record<string, unknown> } = {
    _id: randomUUID(),
    ...input,
    status: 'RECEIVED',
    errorMessage: null,
    processedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await getCollection<EventIngestRow>('dialog_event_ingests').insertOne(row);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ConflictError('Event already ingested with this idempotency key', 'EVENT_IDEMPOTENCY_CONFLICT');
    }
    throw error;
  }
  return toEventIngestDto(row);
}

export async function findEventIngestByIdempotencyKey(input: {
  organizationId: string;
  idempotencyKey: string;
}): Promise<EventIngestDto | null> {
  const row = await getCollection<EventIngestRow>('dialog_event_ingests').findOne({
    organizationId: input.organizationId,
    idempotencyKey: input.idempotencyKey,
  });
  return row ? toEventIngestDto(row) : null;
}

export async function requireEventIngestById(eventIngestId: string): Promise<EventIngestDto & {
  payload: Record<string, unknown>;
}> {
  const row = await getCollection<EventIngestRow & { payload: Record<string, unknown> }>(
    'dialog_event_ingests',
  ).findOne({ _id: eventIngestId });
  if (!row) {
    throw new NotFoundError('Event ingest not found', 'EVENT_INGEST_NOT_FOUND');
  }
  const payload =
    row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? row.payload : {};
  return { ...toEventIngestDto(row), payload };
}

export async function updateEventIngestStatus(input: {
  eventIngestId: string;
  status: EventIngestStatus;
  errorMessage?: string | null;
}): Promise<void> {
  const finalStatus = ['PROCESSED', 'FAILED', 'SKIPPED'].includes(input.status);
  await getCollection<EventIngestRow>('dialog_event_ingests').updateOne(
    { _id: input.eventIngestId },
    {
      $set: {
        status: input.status,
        errorMessage: input.errorMessage ?? null,
        updatedAt: new Date(),
        ...(finalStatus ? { processedAt: new Date() } : {}),
      },
    },
  );
}

export async function createNotificationExecution(input: {
  organizationId: string;
  correlationId: string;
  eventIngestId: string;
  notificationRuleId?: string;
  ruleVersion?: number;
  templateVersionId?: string;
  messageId?: string;
  status: ExecutionStatus;
  source?: NotificationSource;
  skipReason?: string;
  errorMessage?: string;
}): Promise<{ executionId: string }> {
  const now = new Date();
  const executionId = randomUUID();
  await getCollection('dialog_notification_executions').insertOne({
    _id: executionId,
    ...input,
    source: input.source ?? 'EVENT',
    createdAt: now,
    updatedAt: now,
  });
  return { executionId };
}

export async function updateNotificationExecutionByMessageId(input: {
  messageId: string;
  status: ExecutionStatus;
  errorMessage?: string | null;
}): Promise<void> {
  await getCollection('dialog_notification_executions').updateMany(
    { messageId: input.messageId },
    { $set: { status: input.status, errorMessage: input.errorMessage ?? null, updatedAt: new Date() } },
  );
}

export async function findLatestExecutionForEventIngest(
  eventIngestId: string,
): Promise<{ executionId: string; messageId: string | null; status: ExecutionStatus } | null> {
  const row = await getCollection<Document & {
    _id: string;
    messageId?: string | null;
    status: ExecutionStatus;
  }>('dialog_notification_executions').findOne(
    { eventIngestId },
    { sort: { createdAt: -1 }, projection: { _id: 1, messageId: 1, status: 1 } },
  );
  return row ? { executionId: row._id, messageId: row.messageId ?? null, status: row.status } : null;
}

export async function listEventIngestsByOrganization(input: {
  organizationId: string;
  page: number;
  limit: number;
  status?: EventIngestStatus;
  eventKey?: string;
}): Promise<{ items: EventIngestDto[]; total: number }> {
  const filter: Document = { organizationId: input.organizationId };
  if (input.status) filter.status = input.status;
  if (input.eventKey) filter.eventKey = { $regex: escapeRegex(input.eventKey), $options: 'i' };
  const collection = getCollection<EventIngestRow>('dialog_event_ingests');
  const [rows, total] = await Promise.all([
    collection
      .find(filter, { projection: { payload: 0 } })
      .sort({ createdAt: -1 })
      .skip((input.page - 1) * input.limit)
      .limit(input.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return { items: rows.map(toEventIngestDto), total };
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
