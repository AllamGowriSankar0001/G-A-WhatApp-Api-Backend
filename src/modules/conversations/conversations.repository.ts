import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { NotFoundError } from '../../shared/errors/AppError';
import { resolveTemplateButtonsFromComponents } from '../messages/messages.meta';
import type { MessageDirection } from '../../shared/database/types';
import type { ConversationSummaryDto, ConversationThreadMessageDto } from './conversations.schemas';

const PREVIEW_MAX_LENGTH = 120;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export function buildMessagePreview(input: {
  type: string;
  bodyText?: string | null;
  metaTemplateName?: string | null;
}): string | null {
  if (input.bodyText && input.bodyText.trim().length > 0) {
    const trimmed = input.bodyText.trim();
    return trimmed.length > PREVIEW_MAX_LENGTH ? `${trimmed.slice(0, PREVIEW_MAX_LENGTH)}…` : trimmed;
  }
  switch (input.type) {
    case 'IMAGE': return '📷 Photo';
    case 'VIDEO': return '🎥 Video';
    case 'DOCUMENT': return '📄 Document';
    case 'AUDIO': return '🎤 Audio';
    case 'INTERACTIVE': return '[Interactive message]';
    case 'TEMPLATE': return input.metaTemplateName ? `Template: ${input.metaTemplateName}` : 'Template message';
    default: return '[Message]';
  }
}

export type ConversationRow = {
  id: string;
  organizationId: string;
  phoneNumberId: string;
  contactPhone: string;
  lastMessageAt: Date;
  lastMessagePreview: string | null;
  lastMessageDirection: MessageDirection | null;
  lastInboundAt: Date | null;
  unreadCount: number;
};

type ConversationDocument = Document & Omit<ConversationRow, 'id'> & { _id: string };
type MessageDocument = Document & {
  _id: string;
  organizationId: string;
  phoneNumberId: string;
  recipientPhone: string;
  direction: MessageDirection;
  type: string;
  status: string;
  bodyText: string | null;
  metaTemplateName: string | null;
  components: unknown;
  templateVersionId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
};

function toConversationRow(row: ConversationDocument): ConversationRow {
  const { _id, ...fields } = row;
  return { ...fields, id: _id };
}

function phoneDigits(value: string): string {
  return value.replace(/\D/g, '');
}

function last10Digits(value: string): string | null {
  const digits = phoneDigits(value);
  return digits.length < 10 ? null : digits.slice(-10);
}

function contactKey(phoneNumberId: string, contactPhone: string): string | null {
  const last10 = last10Digits(contactPhone);
  return last10 ? `${phoneNumberId}:${last10}` : null;
}

export function toConversationSummaryDto(
  row: ConversationRow,
  inboundAtOverride?: Date | null,
): ConversationSummaryDto {
  const lastInboundAt = inboundAtOverride ?? row.lastInboundAt;
  const windowOpen = lastInboundAt !== null && Date.now() - lastInboundAt.getTime() < TWENTY_FOUR_HOURS_MS;
  const expiresAt = windowOpen && lastInboundAt
    ? new Date(lastInboundAt.getTime() + TWENTY_FOUR_HOURS_MS).toISOString()
    : null;
  return {
    id: row.id,
    phoneNumberId: row.phoneNumberId,
    contactPhone: row.contactPhone,
    lastMessageAt: row.lastMessageAt.toISOString(),
    lastMessagePreview: row.lastMessagePreview,
    lastMessageDirection: row.lastMessageDirection,
    unreadCount: row.unreadCount,
    canSendFreeText: windowOpen,
    lastInboundAt: lastInboundAt?.toISOString() ?? null,
    freeTextWindowExpiresAt: expiresAt,
  };
}

async function findMatchingConversations(
  organizationId: string,
  phoneNumberId: string,
  last10: string,
): Promise<ConversationDocument[]> {
  return getCollection<ConversationDocument>('dialog_conversations')
    .find({
      organizationId,
      phoneNumberId,
      contactPhone: { $regex: `${escapeRegex(last10)}$` },
    })
    .toArray();
}

export async function upsertConversationForInbound(input: {
  organizationId: string;
  phoneNumberId: string;
  contactPhone: string;
  occurredAt: Date;
  preview: string | null;
}): Promise<void> {
  const last10 = last10Digits(input.contactPhone);
  const matches = last10
    ? await findMatchingConversations(input.organizationId, input.phoneNumberId, last10)
    : [];
  const now = new Date();
  if (matches.length) {
    await getCollection<ConversationDocument>('dialog_conversations').updateMany(
      { _id: { $in: matches.map((row) => row._id) }, organizationId: input.organizationId },
      {
        $set: {
          lastMessageAt: input.occurredAt,
          lastInboundAt: input.occurredAt,
          lastMessageDirection: 'INBOUND',
          lastMessagePreview: input.preview,
          updatedAt: now,
        },
        $inc: { unreadCount: 1 },
      },
    );
    return;
  }
  await getCollection('dialog_conversations').insertOne({
    _id: randomUUID(),
    organizationId: input.organizationId,
    phoneNumberId: input.phoneNumberId,
    contactPhone: phoneDigits(input.contactPhone) || input.contactPhone,
    lastMessageAt: input.occurredAt,
    lastInboundAt: input.occurredAt,
    lastMessageDirection: 'INBOUND',
    lastMessagePreview: input.preview,
    unreadCount: 1,
    createdAt: now,
    updatedAt: now,
  });
}

export async function upsertConversationForOutbound(input: {
  organizationId: string;
  phoneNumberId: string;
  contactPhone: string;
  occurredAt: Date;
  preview: string | null;
}): Promise<void> {
  const last10 = last10Digits(input.contactPhone);
  const matches = last10
    ? await findMatchingConversations(input.organizationId, input.phoneNumberId, last10)
    : [];
  const now = new Date();
  if (matches.length) {
    matches.sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
    await getCollection<ConversationDocument>('dialog_conversations').updateOne(
      { _id: matches[0]._id, organizationId: input.organizationId },
      {
        $set: {
          lastMessageAt: input.occurredAt,
          lastMessageDirection: 'OUTBOUND',
          lastMessagePreview: input.preview,
          updatedAt: now,
        },
      },
    );
    return;
  }
  await getCollection('dialog_conversations').updateOne(
    {
      organizationId: input.organizationId,
      phoneNumberId: input.phoneNumberId,
      contactPhone: input.contactPhone,
    },
    {
      $set: {
        lastMessageAt: input.occurredAt,
        lastMessageDirection: 'OUTBOUND',
        lastMessagePreview: input.preview,
        updatedAt: now,
      },
      $setOnInsert: {
        _id: randomUUID(),
        organizationId: input.organizationId,
        phoneNumberId: input.phoneNumberId,
        contactPhone: input.contactPhone,
        lastInboundAt: null,
        unreadCount: 0,
        createdAt: now,
      },
    },
    { upsert: true },
  );
}

async function loadRecentInboundTimes(organizationId: string): Promise<Map<string, Date>> {
  const map = new Map<string, Date>();
  const since = new Date(Date.now() - TWENTY_FOUR_HOURS_MS);
  const rows = await getCollection<Document & {
    phoneNumberId: string;
    recipientPhone: string;
    createdAt: Date;
  }>('dialog_messages')
    .find({ organizationId, direction: 'INBOUND', createdAt: { $gte: since } })
    .project({ phoneNumberId: 1, recipientPhone: 1, createdAt: 1 })
    .sort({ createdAt: -1 })
    .limit(800)
    .toArray();
  for (const row of rows) {
    const key = contactKey(row.phoneNumberId, row.recipientPhone);
    if (key && !map.has(key)) map.set(key, row.createdAt);
  }
  return map;
}

export async function findLatestInboundForContact(input: {
  organizationId: string;
  phoneNumberId: string;
  contactPhone: string;
}): Promise<{ createdAt: Date; recipientPhone: string } | null> {
  const last10 = last10Digits(input.contactPhone);
  const digits = phoneDigits(input.contactPhone);
  return getCollection<Document & { createdAt: Date; recipientPhone: string }>('dialog_messages').findOne(
    {
      organizationId: input.organizationId,
      phoneNumberId: input.phoneNumberId,
      direction: 'INBOUND',
      $or: [
        { recipientPhone: input.contactPhone },
        { recipientPhone: digits },
        ...(last10 ? [{ recipientPhone: { $regex: `${escapeRegex(last10)}$` } }] : []),
      ],
    },
    { sort: { createdAt: -1 }, projection: { createdAt: 1, recipientPhone: 1 } },
  );
}

export async function listConversationsByOrganization(input: {
  organizationId: string;
  page: number;
  limit: number;
  unreadOnly?: boolean;
  search?: string;
}): Promise<{ items: ConversationSummaryDto[]; total: number }> {
  const filter: Document = { organizationId: input.organizationId };
  if (input.unreadOnly) filter.unreadCount = { $gt: 0 };
  if (input.search) {
    const digits = phoneDigits(input.search);
    filter.contactPhone = digits
      ? { $regex: escapeRegex(digits) }
      : { $regex: escapeRegex(input.search), $options: 'i' };
  }
  const collection = getCollection<ConversationDocument>('dialog_conversations');
  const [rows, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ lastMessageAt: -1 })
      .skip((input.page - 1) * input.limit)
      .limit(input.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  const inboundTimes = await loadRecentInboundTimes(input.organizationId);
  return {
    items: rows.map((row) => {
      const conversation = toConversationRow(row);
      const key = contactKey(row.phoneNumberId, row.contactPhone);
      return toConversationSummaryDto(conversation, (key ? inboundTimes.get(key) : undefined) ?? row.lastInboundAt);
    }),
    total,
  };
}

export async function findConversationForOrg(
  organizationId: string,
  conversationId: string,
): Promise<ConversationRow | null> {
  const row = await getCollection<ConversationDocument>('dialog_conversations').findOne({
    _id: conversationId,
    organizationId,
  });
  return row ? toConversationRow(row) : null;
}

export async function requireConversationForOrg(organizationId: string, conversationId: string): Promise<ConversationRow> {
  const conversation = await findConversationForOrg(organizationId, conversationId);
  if (!conversation) throw new NotFoundError('Conversation not found', 'CONVERSATION_NOT_FOUND');
  return conversation;
}

export async function markConversationRead(organizationId: string, conversationId: string): Promise<void> {
  await getCollection('dialog_conversations').updateOne(
    { _id: conversationId, organizationId },
    { $set: { unreadCount: 0, updatedAt: new Date() } },
  );
}

export async function countUnreadConversations(organizationId: string): Promise<number> {
  return getCollection('dialog_conversations').countDocuments({ organizationId, unreadCount: { $gt: 0 } });
}

type ThreadMessageRow = MessageDocument & { templateComponents?: unknown };

function toThreadMessageDto(row: ThreadMessageRow): ConversationThreadMessageDto {
  return {
    id: row._id,
    direction: row.direction,
    type: row.type,
    status: row.status,
    bodyText: row.bodyText,
    metaTemplateName: row.metaTemplateName,
    components: row.components,
    buttons: resolveTemplateButtonsFromComponents(row.templateComponents, row.components),
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    readAt: row.readAt?.toISOString() ?? null,
    failedAt: row.failedAt?.toISOString() ?? null,
  };
}

export async function listThreadMessages(input: {
  organizationId: string;
  phoneNumberId: string;
  contactPhone: string;
  page: number;
  limit: number;
}): Promise<{ items: ConversationThreadMessageDto[]; total: number }> {
  const last10 = last10Digits(input.contactPhone);
  const digits = phoneDigits(input.contactPhone);
  const filter: Document = {
    organizationId: input.organizationId,
    phoneNumberId: input.phoneNumberId,
    $or: [
      { recipientPhone: input.contactPhone },
      { recipientPhone: digits },
      ...(last10 ? [{ recipientPhone: { $regex: `${escapeRegex(last10)}$` } }] : []),
    ],
  };
  const collection = getCollection<MessageDocument>('dialog_messages');
  const [rows, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((input.page - 1) * input.limit)
      .limit(input.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  const versionIds = rows.flatMap((row) => row.templateVersionId ? [row.templateVersionId] : []);
  const versions = versionIds.length
    ? await getCollection<Document & { _id: string; components: unknown }>('dialog_template_versions')
        .find({ _id: { $in: versionIds } })
        .project({ components: 1 })
        .toArray()
    : [];
  const versionComponents = new Map(versions.map((version) => [version._id, version.components]));
  return {
    items: rows
      .reverse()
      .map((row) => toThreadMessageDto({
        ...row,
        templateComponents: row.templateVersionId ? versionComponents.get(row.templateVersionId) : undefined,
      })),
    total,
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
