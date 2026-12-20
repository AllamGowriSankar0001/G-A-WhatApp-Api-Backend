import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { NotFoundError } from '../../shared/errors/AppError';
import type { WebhookEventDto, WebhookEventStatus, WebhookEventType } from './webhooks.schemas';

type WebhookRow = Document & {
  _id: string;
  organizationId: string | null;
  metaWabaId: string | null;
  metaEventId: string | null;
  correlationId: string | null;
  eventType: WebhookEventType;
  status: WebhookEventStatus;
  attemptCount: number;
  errorMessage: string | null;
  receivedAt: Date;
  processedAt: Date | null;
  payload: Document;
};

function toWebhookEventDto(row: WebhookRow): WebhookEventDto {
  return {
    id: row._id,
    organizationId: row.organizationId,
    metaWabaId: row.metaWabaId,
    metaEventId: row.metaEventId,
    correlationId: row.correlationId,
    eventType: row.eventType,
    status: row.status,
    attemptCount: row.attemptCount,
    errorMessage: row.errorMessage,
    receivedAt: row.receivedAt.toISOString(),
    processedAt: row.processedAt?.toISOString() ?? null,
  };
}

export async function insertWebhookEvent(input: {
  organizationId: string | null;
  metaWabaId: string | null;
  metaEventId: string;
  correlationId?: string;
  eventType: WebhookEventType;
  payload: Document;
}): Promise<{ event: WebhookEventDto; isDuplicate: boolean }> {
  const now = new Date();
  const row: WebhookRow = {
    _id: randomUUID(),
    ...input,
    correlationId: input.correlationId ?? null,
    status: 'RECEIVED',
    attemptCount: 0,
    errorMessage: null,
    receivedAt: now,
    processedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await getCollection<WebhookRow>('dialog_webhook_events').insertOne(row);
    return { event: toWebhookEventDto(row), isDuplicate: false };
  } catch (error) {
    if (!isDuplicateKeyError(error)) {
      throw error;
    }
    const existing = await getCollection<WebhookRow>('dialog_webhook_events').findOne({
      metaEventId: input.metaEventId,
    });
    if (!existing) {
      throw error;
    }
    return { event: toWebhookEventDto(existing), isDuplicate: true };
  }
}

export async function findWebhookEventById(webhookEventId: string): Promise<WebhookRow | null> {
  return getCollection<WebhookRow>('dialog_webhook_events').findOne({ _id: webhookEventId });
}

export async function markWebhookEventProcessing(webhookEventId: string): Promise<void> {
  await getCollection<WebhookRow>('dialog_webhook_events').updateOne(
    { _id: webhookEventId },
    { $set: { status: 'PROCESSING', updatedAt: new Date() }, $inc: { attemptCount: 1 } },
  );
}

export async function markWebhookEventProcessed(
  webhookEventId: string,
  correlationId?: string | null,
): Promise<void> {
  await getCollection<WebhookRow>('dialog_webhook_events').updateOne(
    { _id: webhookEventId },
    {
      $set: {
        status: 'PROCESSED',
        processedAt: new Date(),
        errorMessage: null,
        updatedAt: new Date(),
        ...(correlationId ? { correlationId } : {}),
      },
    },
  );
}

export async function markWebhookEventFailed(webhookEventId: string, errorMessage: string): Promise<void> {
  await getCollection<WebhookRow>('dialog_webhook_events').updateOne(
    { _id: webhookEventId },
    {
      $set: {
        status: 'FAILED',
        errorMessage,
        processedAt: new Date(),
        updatedAt: new Date(),
      },
    },
  );
}

export async function requireWebhookEventById(webhookEventId: string): Promise<WebhookRow> {
  const event = await findWebhookEventById(webhookEventId);
  if (!event) {
    throw new NotFoundError('Webhook event not found', 'WEBHOOK_EVENT_NOT_FOUND');
  }
  return event;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 11000
  );
}
