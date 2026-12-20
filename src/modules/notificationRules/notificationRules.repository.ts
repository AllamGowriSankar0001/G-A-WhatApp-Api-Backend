import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import type { NotificationRuleDto } from './notificationRules.schemas';

type RuleDocument = Document & {
  _id: string;
  organizationId: string;
  eventKey: string;
  name: string;
  version: number;
  templateId: string;
  templateVersionId: string | null;
  phoneNumberId: string | null;
  variableMapping: unknown;
  enabled: boolean;
  priority: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
};

function toVariableMapping(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const mapping: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      mapping[key] = entry;
    }
  }
  return mapping;
}

async function toDto(row: RuleDocument): Promise<NotificationRuleDto> {
  const [template, phoneNumber] = await Promise.all([
    getCollection<Document & {
      _id: string;
      metaTemplateName: string;
      metaStatus: string;
      language: string;
    }>('dialog_templates').findOne(
      { _id: row.templateId, organizationId: row.organizationId },
      { projection: { _id: 1, metaTemplateName: 1, metaStatus: 1, language: 1 } },
    ),
    row.phoneNumberId
      ? getCollection<Document & { _id: string; displayNumber: string; isDefault: boolean }>(
          'dialog_phone_numbers',
        ).findOne(
          { _id: row.phoneNumberId, organizationId: row.organizationId },
          { projection: { _id: 1, displayNumber: 1, isDefault: 1 } },
        )
      : Promise.resolve(null),
  ]);
  return {
    id: row._id,
    organizationId: row.organizationId,
    eventKey: row.eventKey,
    name: row.name,
    version: row.version,
    templateId: row.templateId,
    templateVersionId: row.templateVersionId,
    phoneNumberId: row.phoneNumberId,
    variableMapping: toVariableMapping(row.variableMapping),
    enabled: row.enabled,
    priority: row.priority,
    template: {
      id: template?._id ?? row.templateId,
      metaTemplateName: template?.metaTemplateName ?? '',
      metaStatus: template?.metaStatus ?? 'UNKNOWN',
      language: template?.language ?? 'en',
    },
    phoneNumber: phoneNumber
      ? {
          id: phoneNumber._id,
          displayNumber: phoneNumber.displayNumber,
          isDefault: phoneNumber.isDefault,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listNotificationRulesByOrganization(input: {
  organizationId: string;
  page: number;
  limit: number;
  enabled?: boolean;
  eventKey?: string;
  templateId?: string;
}): Promise<{ items: NotificationRuleDto[]; total: number }> {
  const filter: Document = { organizationId: input.organizationId, deletedAt: null };
  if (input.enabled !== undefined) filter.enabled = input.enabled;
  if (input.templateId) filter.templateId = input.templateId;
  if (input.eventKey) filter.eventKey = { $regex: escapeRegex(input.eventKey), $options: 'i' };

  const collection = getCollection<RuleDocument>('dialog_notification_rules');
  const [rows, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ priority: -1, updatedAt: -1 })
      .skip((input.page - 1) * input.limit)
      .limit(input.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return { items: await Promise.all(rows.map(toDto)), total };
}

export async function findNotificationRuleById(
  organizationId: string,
  ruleId: string,
): Promise<NotificationRuleDto | null> {
  const row = await getCollection<RuleDocument>('dialog_notification_rules').findOne({
    _id: ruleId,
    organizationId,
    deletedAt: null,
  });
  return row ? toDto(row) : null;
}

export async function requireNotificationRuleById(
  organizationId: string,
  ruleId: string,
): Promise<NotificationRuleDto> {
  const rule = await findNotificationRuleById(organizationId, ruleId);
  if (!rule) throw new NotFoundError('Notification rule not found', 'NOTIFICATION_RULE_NOT_FOUND');
  return rule;
}

export async function insertNotificationRule(input: {
  organizationId: string;
  eventKey: string;
  name: string;
  templateId: string;
  templateVersionId?: string | null;
  phoneNumberId?: string | null;
  variableMapping: Record<string, string>;
  enabled: boolean;
  priority: number;
  createdById: string;
}): Promise<NotificationRuleDto> {
  const now = new Date();
  const row: RuleDocument = {
    _id: randomUUID(),
    ...input,
    templateVersionId: input.templateVersionId ?? null,
    phoneNumberId: input.phoneNumberId ?? null,
    version: 1,
    createdAt: now,
    updatedAt: now,
    createdById: input.createdById,
    updatedById: input.createdById,
    deletedAt: null,
  };
  try {
    await getCollection<RuleDocument>('dialog_notification_rules').insertOne(row);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ConflictError('A notification rule already exists for this event key', 'NOTIFICATION_RULE_EVENT_KEY_EXISTS');
    }
    throw error;
  }
  return toDto(row);
}

export async function updateNotificationRule(input: {
  organizationId: string;
  ruleId: string;
  eventKey?: string;
  name?: string;
  templateId?: string;
  templateVersionId?: string | null;
  phoneNumberId?: string | null;
  variableMapping?: Record<string, string>;
  enabled?: boolean;
  priority?: number;
  updatedById: string;
}): Promise<NotificationRuleDto> {
  const set: Document = { updatedAt: new Date(), updatedById: input.updatedById };
  for (const field of [
    'eventKey',
    'name',
    'templateId',
    'templateVersionId',
    'phoneNumberId',
    'variableMapping',
    'enabled',
    'priority',
  ] as const) {
    if (input[field] !== undefined) set[field] = input[field];
  }
  try {
    const row = await getCollection<RuleDocument>('dialog_notification_rules').findOneAndUpdate(
      { _id: input.ruleId, organizationId: input.organizationId, deletedAt: null },
      { $set: set, $inc: { version: 1 } },
      { returnDocument: 'after' },
    );
    if (!row) throw new NotFoundError('Notification rule not found', 'NOTIFICATION_RULE_NOT_FOUND');
    return toDto(row);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ConflictError('A notification rule already exists for this event key', 'NOTIFICATION_RULE_EVENT_KEY_EXISTS');
    }
    throw error;
  }
}

export async function softDeleteNotificationRule(input: {
  organizationId: string;
  ruleId: string;
  deletedById: string;
}): Promise<void> {
  const now = new Date();
  const result = await getCollection<RuleDocument>('dialog_notification_rules').updateOne(
    { _id: input.ruleId, organizationId: input.organizationId, deletedAt: null },
    {
      $set: {
        deletedAt: now,
        deletedById: input.deletedById,
        enabled: false,
        updatedById: input.deletedById,
        updatedAt: now,
      },
    },
  );
  if (!result.matchedCount) throw new NotFoundError('Notification rule not found', 'NOTIFICATION_RULE_NOT_FOUND');
}

export async function findEnabledNotificationRuleByEventKey(input: {
  organizationId: string;
  eventKey: string;
}): Promise<NotificationRuleDto | null> {
  const row = await getCollection<RuleDocument>('dialog_notification_rules').findOne(
    {
      organizationId: input.organizationId,
      eventKey: input.eventKey,
      enabled: true,
      deletedAt: null,
    },
    { sort: { priority: -1, version: -1 } },
  );
  return row ? toDto(row) : null;
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
