import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { MessageType } from '../../shared/database/types';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { InternalServerError, NotFoundError } from '../../shared/errors/AppError';
import type { MetaSendTemplateComponent } from '../../infrastructure/meta';
import type { MessageDetailDto, MessageSummaryDto, MessageSendContextDto, OutboundTemplateMessageInput } from './messages.schemas';

export type MessageStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
export type MessageStatusUpdateResult = {
  messageId: string;
  organizationId: string;
  correlationId: string | null;
  status: MessageStatus;
};

const MESSAGE_STATUS_RANK: Record<MessageStatus, number> = {
  QUEUED: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  FAILED: 100,
};

export function shouldApplyWebhookMessageStatus(current: MessageStatus, next: MessageStatus): boolean {
  if (current === next) return true;
  if (current === 'FAILED') return false;
  if (next === 'FAILED') return true;
  return MESSAGE_STATUS_RANK[next] >= MESSAGE_STATUS_RANK[current];
}

type MessageRow = Document & {
  _id: string;
  organizationId: string;
  phoneNumberId: string;
  correlationId: string | null;
  recipientPhone: string;
  type: string;
  metaTemplateName: string | null;
  metaMessageId: string | null;
  status: MessageStatus;
  errorCode: string | null;
  errorMessage: string | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function toMessageSummaryDto(row: MessageRow): MessageSummaryDto {
  return {
    id: row._id,
    organizationId: row.organizationId,
    phoneNumberId: row.phoneNumberId,
    correlationId: row.correlationId,
    recipientPhone: row.recipientPhone,
    type: row.type,
    metaTemplateName: row.metaTemplateName,
    metaMessageId: row.metaMessageId,
    status: row.status,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    sentAt: row.sentAt?.toISOString() ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    readAt: row.readAt?.toISOString() ?? null,
    failedAt: row.failedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function updateMessageFromStatusWebhook(input: {
  metaMessageId: string;
  status: MessageStatus;
  timestampSeconds?: number;
  errorCode?: string;
  errorMessage?: string;
  pricingCategory?: string;
  pricingModel?: string;
  billable?: boolean;
  metaConversationId?: string;
  rawStatusPayload?: object;
}): Promise<MessageStatusUpdateResult | null> {
  const messages = getCollection<MessageRow>('dialog_messages');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = await messages.findOne(
      { metaMessageId: input.metaMessageId },
      { projection: { _id: 1, organizationId: 1, correlationId: 1, status: 1 } },
    );
    if (!existing) return null;
    if (!shouldApplyWebhookMessageStatus(existing.status, input.status)) {
      return {
        messageId: existing._id,
        organizationId: existing.organizationId,
        correlationId: existing.correlationId,
        status: existing.status,
      };
    }

    const eventTime = input.timestampSeconds
      ? new Date(input.timestampSeconds * 1000)
      : new Date();
    const statusChanged = existing.status !== input.status;
    const set: Document = {
      status: input.status,
      statusUpdatedAt: eventTime,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
      pricingCategory: input.pricingCategory ?? null,
      pricingModel: input.pricingModel ?? null,
      billable: input.billable ?? null,
      metaConversationId: input.metaConversationId ?? null,
      updatedAt: new Date(),
      ...(input.rawStatusPayload ? { rawStatusPayload: input.rawStatusPayload } : {}),
      ...(input.status === 'SENT' ? { sentAt: eventTime } : {}),
      ...(input.status === 'DELIVERED' ? { deliveredAt: eventTime } : {}),
      ...(input.status === 'READ' ? { readAt: eventTime } : {}),
      ...(input.status === 'FAILED' ? { failedAt: eventTime } : {}),
    };
    const updated = await messages.findOneAndUpdate(
      { _id: existing._id, status: existing.status },
      { $set: set },
      { returnDocument: 'after', projection: { _id: 1, organizationId: 1, correlationId: 1, status: 1 } },
    );
    if (!updated) continue;
    if (!statusChanged && !input.rawStatusPayload) return null;
    return {
      messageId: updated._id,
      organizationId: updated.organizationId,
      correlationId: updated.correlationId,
      status: updated.status,
    };
  }
  throw new InternalServerError('Message status changed concurrently; retry webhook processing', 'MESSAGE_STATUS_UPDATE_CONFLICT');
}

export async function createInboundMessageFromWebhook(input: {
  organizationId: string;
  phoneNumberId: string;
  metaMessageId: string;
  customerPhone: string;
  messageType: MessageType;
  bodyText?: string;
  rawPayload: object;
}): Promise<{ messageId: string; created: boolean; normalizedCustomerPhone: string }> {
  const normalizedCustomerPhone = input.customerPhone.replace(/\D/g, '') || input.customerPhone;
  const messages = getCollection<MessageRow>('dialog_messages');
  const existing = await messages.findOne({ metaMessageId: input.metaMessageId }, { projection: { _id: 1 } });
  if (existing) {
    return { messageId: existing._id, created: false, normalizedCustomerPhone };
  }
  const now = new Date();
  const messageId = randomUUID();
  try {
    await messages.insertOne({
      _id: messageId,
      organizationId: input.organizationId,
      phoneNumberId: input.phoneNumberId,
      direction: 'INBOUND',
      recipientPhone: normalizedCustomerPhone,
      type: input.messageType,
      metaMessageId: input.metaMessageId,
      metaTemplateName: null,
      bodyText: input.bodyText ?? null,
      status: 'DELIVERED',
      errorCode: null,
      errorMessage: null,
      sentAt: null,
      deliveredAt: now,
      readAt: null,
      failedAt: null,
      statusUpdatedAt: now,
      rawPayload: input.rawPayload,
      correlationId: null,
      createdAt: now,
      updatedAt: now,
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const duplicate = await messages.findOne({ metaMessageId: input.metaMessageId }, { projection: { _id: 1 } });
    if (duplicate) return { messageId: duplicate._id, created: false, normalizedCustomerPhone };
    throw error;
  }
  return { messageId, created: true, normalizedCustomerPhone };
}

export async function createOutboundTemplateMessage(input: OutboundTemplateMessageInput): Promise<{ messageId: string }> {
  const now = new Date();
  const messageId = randomUUID();
  await getCollection('dialog_messages').insertOne({
    _id: messageId,
    organizationId: input.organizationId,
    phoneNumberId: input.phoneNumberId,
    correlationId: input.correlationId,
    recipientPhone: input.recipientPhone,
    direction: 'OUTBOUND',
    type: 'TEMPLATE',
    templateVersionId: input.templateVersionId,
    metaTemplateName: input.metaTemplateName,
    status: 'QUEUED',
    components: input.metaComponents,
    bodyText: input.bodyText ?? null,
    createdAt: now,
    updatedAt: now,
  });
  return { messageId };
}

export async function createOutboundTextMessage(input: {
  organizationId: string;
  phoneNumberId: string;
  recipientPhone: string;
  correlationId: string;
  bodyText: string;
}): Promise<{ messageId: string }> {
  const now = new Date();
  const messageId = randomUUID();
  await getCollection('dialog_messages').insertOne({
    _id: messageId,
    organizationId: input.organizationId,
    phoneNumberId: input.phoneNumberId,
    correlationId: input.correlationId,
    recipientPhone: input.recipientPhone,
    direction: 'OUTBOUND',
    type: 'TEXT',
    bodyText: input.bodyText,
    status: 'QUEUED',
    createdAt: now,
    updatedAt: now,
  });
  return { messageId };
}

export async function findMessageSendContext(messageId: string): Promise<MessageSendContextDto | null> {
  const row = await getCollection<MessageRow>('dialog_messages').findOne({ _id: messageId });
  if (!row) return null;
  const phone = await getCollection<Document & {
    _id: string;
    metaPhoneNumberId: string;
    whatsAppAccountId: string;
    qualityRating: string;
  }>('dialog_phone_numbers').findOne({ _id: row.phoneNumberId });
  if (!phone) return null;
  const account = await getCollection<Document & { _id: string; organizationId: string }>(
    'dialog_whatsapp_accounts',
  ).findOne({ _id: phone.whatsAppAccountId });
  if (!account) return null;
  if (row.type === 'TEMPLATE' && !row.metaTemplateName) return null;
  if (row.type === 'TEXT' && !row.bodyText) return null;

  let language = 'en';
  if (row.templateVersionId) {
    const version = await getCollection<Document & { templateId: string }>('dialog_template_versions')
      .findOne({ _id: row.templateVersionId }, { projection: { templateId: 1 } });
    if (version) {
      const template = await getCollection<Document & { language: string }>('dialog_templates')
        .findOne({ _id: version.templateId, organizationId: row.organizationId }, { projection: { language: 1 } });
      language = template?.language ?? language;
    }
  }

  return {
    messageId: row._id,
    organizationId: row.organizationId,
    correlationId: row.correlationId,
    recipientPhone: row.recipientPhone,
    type: row.type as MessageSendContextDto['type'],
    metaTemplateName: row.metaTemplateName,
    bodyText: row.bodyText ?? null,
    language,
    templateVersionId: row.templateVersionId ?? null,
    metaComponents: (row.components ?? []) as MetaSendTemplateComponent[],
    metaPhoneNumberId: phone.metaPhoneNumberId,
    phoneNumberId: row.phoneNumberId,
    phoneOrganizationId: account.organizationId,
    whatsAppAccountId: phone.whatsAppAccountId,
    qualityRating: phone.qualityRating,
  };
}

export async function updateMessageComponents(messageId: string, components: MetaSendTemplateComponent[]): Promise<void> {
  await getCollection('dialog_messages').updateOne(
    { _id: messageId },
    { $set: { components, updatedAt: new Date() } },
  );
}

export async function requireMessageSendContext(messageId: string): Promise<MessageSendContextDto> {
  const context = await findMessageSendContext(messageId);
  if (!context) throw new NotFoundError('Message not found for send', 'MESSAGE_NOT_FOUND');
  return context;
}

export async function markMessageSent(input: {
  messageId: string;
  metaMessageId: string;
}): Promise<{ organizationId: string }> {
  const updated = await getCollection<MessageRow>('dialog_messages').findOneAndUpdate(
    { _id: input.messageId },
    { $set: { status: 'SENT', metaMessageId: input.metaMessageId, sentAt: new Date(), updatedAt: new Date() } },
    { returnDocument: 'after', projection: { organizationId: 1 } },
  );
  if (!updated) throw new NotFoundError('Message not found', 'MESSAGE_NOT_FOUND');
  return { organizationId: updated.organizationId };
}

export async function markMessageFailed(input: {
  messageId: string;
  errorCode?: string;
  errorMessage: string;
}): Promise<{ organizationId: string }> {
  const updated = await getCollection<MessageRow>('dialog_messages').findOneAndUpdate(
    { _id: input.messageId },
    {
      $set: {
        status: 'FAILED',
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage,
        failedAt: new Date(),
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after', projection: { organizationId: 1 } },
  );
  if (!updated) throw new NotFoundError('Message not found', 'MESSAGE_NOT_FOUND');
  return { organizationId: updated.organizationId };
}

export async function listMessagesByOrganization(input: {
  organizationId: string;
  page: number;
  limit: number;
  status?: MessageStatus;
  recipientPhone?: string;
  metaTemplateName?: string;
  idempotencyKey?: string;
}): Promise<{ items: MessageSummaryDto[]; total: number }> {
  const filter: Document = { organizationId: input.organizationId };
  if (input.status) filter.status = input.status;
  if (input.recipientPhone) {
    filter.recipientPhone = { $regex: escapeRegex(input.recipientPhone.replace(/\D/g, '')) };
  }
  if (input.metaTemplateName) {
    filter.metaTemplateName = { $regex: escapeRegex(input.metaTemplateName), $options: 'i' };
  }
  if (input.idempotencyKey) filter.correlationId = input.idempotencyKey;
  const collection = getCollection<MessageRow>('dialog_messages');
  const [rows, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((input.page - 1) * input.limit)
      .limit(input.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return { items: rows.map(toMessageSummaryDto), total };
}

export async function findMessageById(organizationId: string, messageId: string): Promise<MessageDetailDto | null> {
  const row = await getCollection<MessageRow>('dialog_messages').findOne({
    _id: messageId,
    organizationId,
  });
  if (!row) return null;
  const phone = await getCollection<Document & {
    _id: string;
    displayNumber: string;
    verifiedName: string | null;
  }>('dialog_phone_numbers').findOne(
    { _id: row.phoneNumberId },
    { projection: { _id: 1, displayNumber: 1, verifiedName: 1 } },
  );
  if (!phone) return null;
  return {
    ...toMessageSummaryDto(row),
    components: row.components ?? null,
    bodyText: row.bodyText ?? null,
    pricingCategory: row.pricingCategory ?? null,
    pricingModel: row.pricingModel ?? null,
    billable: row.billable ?? null,
    metaConversationId: row.metaConversationId ?? null,
    templateVersionId: row.templateVersionId ?? null,
    phoneNumber: { id: phone._id, displayNumber: phone.displayNumber, verifiedName: phone.verifiedName },
  };
}

export async function requireMessageById(organizationId: string, messageId: string): Promise<MessageDetailDto> {
  const message = await findMessageById(organizationId, messageId);
  if (!message) throw new NotFoundError('Message not found', 'MESSAGE_NOT_FOUND');
  return message;
}

export async function findOutboundMessageByIdempotencyKey(input: {
  organizationId: string;
  idempotencyKey: string;
}): Promise<{ id: string; status: MessageStatus } | null> {
  const row = await getCollection<MessageRow>('dialog_messages').findOne(
    { organizationId: input.organizationId, correlationId: input.idempotencyKey, direction: 'OUTBOUND' },
    { projection: { _id: 1, status: 1 }, sort: { createdAt: -1 } },
  );
  return row ? { id: row._id, status: row.status } : null;
}

export async function findTemplateVersionComponentsForOrg(
  organizationId: string,
  templateVersionId: string,
): Promise<{ components: unknown } | null> {
  const version = await getCollection<Document & { templateId: string; components: unknown }>(
    'dialog_template_versions',
  ).findOne({ _id: templateVersionId });
  if (!version) return null;
  const template = await getCollection('dialog_templates').findOne({
    _id: version.templateId,
    organizationId,
  }, { projection: { _id: 1 } });
  return template ? { components: version.components } : null;
}

export async function findMessageCorrelationIdForOrg(organizationId: string, messageId: string): Promise<string | null> {
  const row = await getCollection<Document & { correlationId: string | null }>('dialog_messages').findOne(
    { _id: messageId, organizationId },
    { projection: { correlationId: 1 } },
  );
  return row?.correlationId ?? null;
}

export async function findLatestEventPayloadByCorrelationIdForOrg(
  organizationId: string,
  correlationId: string,
): Promise<Record<string, unknown> | null> {
  const event = await getCollection<Document & { payload: unknown }>('dialog_event_ingests').findOne(
    { organizationId, correlationId },
    { projection: { payload: 1 }, sort: { createdAt: -1 } },
  );
  return event?.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown>
    : null;
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
