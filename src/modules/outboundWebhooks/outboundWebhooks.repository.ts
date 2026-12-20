import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { InternalServerError, ValidationError } from '../../shared/errors/AppError';
import type { OutboundWebhookConfigDto } from './outboundWebhooks.schemas';
import { OUTBOUND_WEBHOOK_EVENTS } from './outboundWebhooks.schemas';

type ConfigRow = Document & {
  _id: string;
  organizationId: string;
  url: string;
  secretEnc: string;
  enabled: boolean;
  updatedAt: Date;
};

function toConfigDto(row: ConfigRow | null): OutboundWebhookConfigDto {
  if (!row) {
    return {
      url: '',
      enabled: false,
      hasSecret: false,
      events: [...OUTBOUND_WEBHOOK_EVENTS],
      updatedAt: null,
    };
  }
  return {
    url: row.url,
    enabled: row.enabled,
    hasSecret: Boolean(row.secretEnc),
    events: [...OUTBOUND_WEBHOOK_EVENTS],
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function findOutboundWebhookConfig(organizationId: string): Promise<OutboundWebhookConfigDto> {
  const row = await getCollection<ConfigRow>('dialog_outbound_webhook_configs').findOne({ organizationId });
  return toConfigDto(row);
}

export async function findOutboundWebhookSecrets(
  organizationId: string,
): Promise<{ url: string; secretEnc: string } | null> {
  const row = await getCollection<ConfigRow>('dialog_outbound_webhook_configs').findOne(
    { organizationId, enabled: true },
    { projection: { url: 1, secretEnc: 1 } },
  );
  return row ? { url: row.url, secretEnc: row.secretEnc } : null;
}

export async function upsertOutboundWebhookConfig(input: {
  organizationId: string;
  url: string;
  secretEnc: string;
  enabled: boolean;
  userId: string;
}): Promise<OutboundWebhookConfigDto> {
  const now = new Date();
  const row = await getCollection<ConfigRow>('dialog_outbound_webhook_configs').findOneAndUpdate(
    { organizationId: input.organizationId },
    {
      $set: {
        url: input.url,
        secretEnc: input.secretEnc,
        enabled: input.enabled,
        updatedById: input.userId,
        updatedAt: now,
      },
      $setOnInsert: {
        _id: randomUUID(),
        organizationId: input.organizationId,
        createdById: input.userId,
        createdAt: now,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!row) {
    throw new InternalServerError('Failed to configure outbound webhook', 'WEBHOOK_CONFIG_SAVE_FAILED');
  }
  return toConfigDto(row);
}

export async function patchOutboundWebhookConfig(input: {
  organizationId: string;
  url: string;
  secretEnc?: string;
  enabled: boolean;
  userId: string;
}): Promise<OutboundWebhookConfigDto> {
  const collection = getCollection<ConfigRow>('dialog_outbound_webhook_configs');
  const existing = await collection.findOne({ organizationId: input.organizationId });
  if (!existing) {
    if (!input.secretEnc) {
      throw new ValidationError('Signing secret is required when configuring webhooks for the first time');
    }
    return upsertOutboundWebhookConfig({
      organizationId: input.organizationId,
      url: input.url,
      secretEnc: input.secretEnc,
      enabled: input.enabled,
      userId: input.userId,
    });
  }

  const update: Document = {
    url: input.url,
    enabled: input.enabled,
    updatedById: input.userId,
    updatedAt: new Date(),
  };
  if (input.secretEnc) {
    update.secretEnc = input.secretEnc;
  }
  const row = await collection.findOneAndUpdate(
    { organizationId: input.organizationId },
    { $set: update },
    { returnDocument: 'after' },
  );
  return toConfigDto(row);
}

export async function findMessageWebhookPayload(
  organizationId: string,
  messageId: string,
): Promise<{
  correlationId: string | null;
  metaTemplateName: string | null;
  recipientPhone: string;
  status: string;
  metaMessageId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
} | null> {
  const row = await getCollection<Document & {
    correlationId: string | null;
    metaTemplateName: string | null;
    recipientPhone: string;
    status: string;
    metaMessageId: string | null;
    errorCode: string | null;
    errorMessage: string | null;
  }>('dialog_messages').findOne(
    { _id: messageId, organizationId },
    {
      projection: {
        correlationId: 1,
        metaTemplateName: 1,
        recipientPhone: 1,
        status: 1,
        metaMessageId: 1,
        errorCode: 1,
        errorMessage: 1,
      },
    },
  );
  return row;
}
