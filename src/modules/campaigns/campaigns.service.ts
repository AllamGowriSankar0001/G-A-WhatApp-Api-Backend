import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import type { CampaignRecipientStatus, CampaignStatus, MessageStatus } from '../../shared/database/types';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { withMongoTransaction } from '../../infrastructure/mongodb/client';
import { NotFoundError, ValidationError } from '../../shared/errors/AppError';
import type {
  CampaignDto,
  CampaignRecipientDto,
  CreateCampaignInput,
  ListCampaignsQuery,
  UpdateCampaignRecipientInput,
} from './campaigns.schemas';

type CampaignRow = Document & {
  _id: string;
  organizationId: string;
  name: string;
  templateName: string;
  language: string;
  phoneNumberId: string | null;
  variables: unknown;
  status: CampaignStatus;
  recipientCount: number;
  queuedCount: number;
  sentCount: number;
  failedCount: number;
  duplicateCount: number;
  createdAt: Date;
  completedAt: Date | null;
};

type RecipientRow = Document & {
  _id: string;
  campaignId: string;
  phone: string;
  variables: unknown;
  status: CampaignRecipientStatus;
  messageId: string | null;
  error: string | null;
};

function fromMessageStatus(status: MessageStatus): CampaignRecipientStatus {
  if (status === 'SENT') return 'SENT';
  if (status === 'DELIVERED') return 'DELIVERED';
  if (status === 'READ') return 'READ';
  if (status === 'FAILED') return 'FAILED';
  return 'QUEUED';
}

function toRecipientUi(status: CampaignRecipientStatus): CampaignRecipientDto['status'] {
  return status.toLowerCase() as CampaignRecipientDto['status'];
}

function toRecipientDb(status: CampaignRecipientDto['status']): CampaignRecipientStatus {
  return status.toUpperCase() as CampaignRecipientStatus;
}

function variablesFromJson(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) if (typeof item === 'string') out[key] = item;
  return out;
}

function toDto(row: CampaignRow, recipients?: RecipientRow[]): CampaignDto {
  return {
    id: row._id,
    name: row.name,
    templateName: row.templateName,
    language: row.language,
    phoneNumberId: row.phoneNumberId,
    variables: variablesFromJson(row.variables),
    status: row.status === 'COMPLETED' ? 'completed' : row.status === 'STOPPED' ? 'stopped' : 'sending',
    recipientCount: row.recipientCount,
    queuedCount: row.queuedCount,
    sentCount: row.sentCount ?? 0,
    failedCount: row.failedCount,
    duplicateCount: row.duplicateCount,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    ...(recipients
      ? {
          recipients: recipients.map((item) => ({
            phone: item.phone,
            variables: variablesFromJson(item.variables) ?? undefined,
            status: toRecipientUi(item.status),
            messageId: item.messageId ?? undefined,
            error: item.error ?? undefined,
          })),
        }
      : {}),
  };
}

async function loadCampaign(campaignId: string, withRecipients: boolean): Promise<CampaignDto | null> {
  const row = await getCollection<CampaignRow>('dialog_campaigns').findOne({ _id: campaignId });
  if (!row) return null;
  if (!withRecipients) return toDto(row);
  const recipients = await getCollection<RecipientRow>('dialog_campaign_recipients')
    .find({ campaignId })
    .sort({ phone: 1 })
    .toArray();
  return toDto(row, recipients);
}

async function refreshCounts(campaignId: string): Promise<CampaignDto | null> {
  const [groups, existing] = await Promise.all([
    getCollection<RecipientRow>('dialog_campaign_recipients')
      .aggregate<{ _id: CampaignRecipientStatus; count: number }>([
        { $match: { campaignId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ])
      .toArray(),
    getCollection<CampaignRow>('dialog_campaigns').findOne({ _id: campaignId }),
  ]);
  if (!existing) return null;
  const counts = {
    recipientCount: 0,
    queuedCount: 0,
    sentCount: 0,
    failedCount: 0,
    duplicateCount: 0,
    pending: 0,
  };
  for (const row of groups) {
    counts.recipientCount += row.count;
    if (row._id === 'QUEUED') counts.queuedCount += row.count;
    if (['SENT', 'DELIVERED', 'READ'].includes(row._id)) counts.sentCount += row.count;
    if (row._id === 'FAILED') counts.failedCount += row.count;
    if (row._id === 'DUPLICATE') counts.duplicateCount += row.count;
    if (row._id === 'PENDING' || row._id === 'SENDING') counts.pending += row.count;
  }
  const completed = existing.status !== 'STOPPED' && counts.pending === 0 && counts.recipientCount > 0;
  await getCollection<CampaignRow>('dialog_campaigns').updateOne(
    { _id: campaignId },
    {
      $set: {
        recipientCount: counts.recipientCount,
        queuedCount: counts.queuedCount,
        sentCount: counts.sentCount,
        failedCount: counts.failedCount,
        duplicateCount: counts.duplicateCount,
        status: existing.status === 'STOPPED' ? 'STOPPED' : completed ? 'COMPLETED' : 'SENDING',
        completedAt: completed ? new Date() : null,
        updatedAt: new Date(),
      },
    },
  );
  return loadCampaign(campaignId, true);
}

async function syncDeliveryFromMessages(organizationId: string, campaignIds: string[]): Promise<void> {
  if (!campaignIds.length) return;
  const campaigns = await getCollection<CampaignRow>('dialog_campaigns')
    .find({ _id: { $in: campaignIds }, organizationId })
    .toArray();
  if (!campaigns.length) return;
  const campaignById = new Map(campaigns.map((campaign) => [campaign._id, campaign]));
  const recipients = await getCollection<RecipientRow>('dialog_campaign_recipients')
    .find({ campaignId: { $in: campaigns.map((campaign) => campaign._id) } })
    .toArray();
  const messageIds = recipients.flatMap((recipient) => recipient.messageId ? [recipient.messageId] : []);
  const messages = messageIds.length
    ? await getCollection<Document & {
        _id: string;
        status: MessageStatus;
        errorMessage: string | null;
        recipientPhone: string;
        metaTemplateName: string | null;
        createdAt: Date;
      }>('dialog_messages')
        .find({ organizationId, _id: { $in: messageIds } })
        .toArray()
    : [];
  const byId = new Map(messages.map((message) => [message._id, message]));
  const minDate = new Date(Math.min(...campaigns.map((campaign) => campaign.createdAt.getTime() - 120_000)));
  const missing = recipients.filter((recipient) => !recipient.messageId || !byId.has(recipient.messageId));
  const templateNames = [...new Set(missing.flatMap((recipient) => {
    const campaign = campaignById.get(recipient.campaignId);
    return campaign ? [campaign.templateName] : [];
  }))];
  const fallbackMessages = templateNames.length
    ? await getCollection<Document & {
        _id: string;
        status: MessageStatus;
        errorMessage: string | null;
        recipientPhone: string;
        metaTemplateName: string | null;
        createdAt: Date;
      }>('dialog_messages')
        .find({
          organizationId,
          direction: 'OUTBOUND',
          metaTemplateName: { $in: templateNames },
          createdAt: { $gte: minDate },
        })
        .sort({ createdAt: -1 })
        .toArray()
    : [];
  const fallbackByTemplateAndPhone = new Map<string, (typeof fallbackMessages)[number]>();
  for (const message of fallbackMessages) {
    const key = `${message.metaTemplateName ?? ''}:${message.recipientPhone.replace(/\D/g, '').slice(-10)}`;
    if (!fallbackByTemplateAndPhone.has(key)) fallbackByTemplateAndPhone.set(key, message);
  }
  const writes: Array<{
    updateOne: {
      filter: Document;
      update: Document;
    };
  }> = [];
  const touched = new Set<string>();
  for (const recipient of recipients) {
    let message = recipient.messageId ? byId.get(recipient.messageId) : undefined;
    if (!message) {
      const campaign = campaignById.get(recipient.campaignId);
      if (campaign) {
        const last10 = recipient.phone.slice(-10);
        if (last10.length === 10) {
          const candidate = fallbackByTemplateAndPhone.get(`${campaign.templateName}:${last10}`);
          if (candidate && candidate.createdAt.getTime() >= campaign.createdAt.getTime() - 120_000) {
            message = candidate;
          }
        }
      }
    }
    if (!message) continue;
    const next = fromMessageStatus(message.status);
    if (next === recipient.status && recipient.messageId === message._id) continue;
    writes.push({
      updateOne: {
        filter: { _id: recipient._id, campaignId: recipient.campaignId },
        update: {
          $set: {
            status: next,
            messageId: message._id,
            error: message.status === 'FAILED' ? message.errorMessage : null,
            updatedAt: new Date(),
          },
        },
      },
    });
    touched.add(recipient.campaignId);
  }
  if (writes.length) await getCollection('dialog_campaign_recipients').bulkWrite(writes);
  for (const campaignId of touched) await refreshCounts(campaignId);
}

export async function listCampaigns(
  organizationId: string,
  query: ListCampaignsQuery,
): Promise<{ items: CampaignDto[]; total: number; page: number; limit: number }> {
  const filter: Document = { organizationId };
  if (query.search) {
    filter.$or = [
      { name: { $regex: escapeRegex(query.search), $options: 'i' } },
      { templateName: { $regex: escapeRegex(query.search), $options: 'i' } },
    ];
  }
  const collection = getCollection<CampaignRow>('dialog_campaigns');
  const [rows, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  await syncDeliveryFromMessages(organizationId, rows.map((row) => row._id));
  const refreshed = await collection.find({ _id: { $in: rows.map((row) => row._id) }, organizationId }).toArray();
  const order = new Map(rows.map((row, index) => [row._id, index]));
  refreshed.sort((a, b) => (order.get(a._id) ?? 0) - (order.get(b._id) ?? 0));
  return { items: refreshed.map((row) => toDto(row)), total, page: query.page, limit: query.limit };
}

export async function getCampaign(organizationId: string, campaignId: string): Promise<CampaignDto> {
  const row = await getCollection<CampaignRow>('dialog_campaigns').findOne({ _id: campaignId, organizationId });
  if (!row) throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
  await syncDeliveryFromMessages(organizationId, [campaignId]);
  const campaign = await loadCampaign(campaignId, true);
  if (!campaign) throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
  return campaign;
}

export async function createCampaign(
  organizationId: string,
  createdById: string | undefined,
  input: CreateCampaignInput,
): Promise<CampaignDto> {
  const groupIds = [...new Set(input.groupIds ?? [])];
  const groups = groupIds.length
    ? await getCollection<Document & { _id: string }>('dialog_contact_groups')
        .find({ _id: { $in: groupIds }, organizationId })
        .toArray()
    : [];
  if (groups.length !== groupIds.length) {
    throw new ValidationError('One or more contact groups are unavailable', {
      errorCode: 'CONTACT_GROUP_NOT_FOUND',
    });
  }
  const contacts = groupIds.length
    ? await getCollection<Document & { groupId: string; phone: string; variables: unknown }>(
        'dialog_contact_group_contacts',
      ).find({ groupId: { $in: groupIds } }).toArray()
    : [];
  const recipientVariables = new Map<string, Record<string, string>>();
  for (const contact of contacts) {
    if (recipientVariables.has(contact.phone)) continue;
    recipientVariables.set(contact.phone, variablesFromJson(contact.variables) ?? {});
  }
  for (const phone of input.recipients ?? []) {
    if (!recipientVariables.has(phone)) recipientVariables.set(phone, input.variables ?? {});
  }
  const uniqueRecipients = [...recipientVariables.entries()];
  if (!uniqueRecipients.length) throw new ValidationError('At least one recipient is required');
  if (uniqueRecipients.length > 200) throw new ValidationError('Limit is 200 recipients per campaign');

  const now = new Date();
  const campaignId = randomUUID();
  const row: CampaignRow = {
    _id: campaignId,
    organizationId,
    createdById: createdById ?? null,
    name: input.name?.trim() || input.templateName,
    templateName: input.templateName,
    language: input.language,
    phoneNumberId: input.phoneNumberId ?? null,
    variables: input.variables ?? null,
    status: 'SENDING',
    recipientCount: uniqueRecipients.length,
    queuedCount: 0,
    sentCount: 0,
    failedCount: 0,
    duplicateCount: 0,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
  await withMongoTransaction(async (session) => {
    await getCollection<CampaignRow>('dialog_campaigns').insertOne(row, { session });
    await getCollection<RecipientRow>('dialog_campaign_recipients').insertMany(
      uniqueRecipients.map(([phone, variables]) => ({
        _id: randomUUID(),
        campaignId,
        phone,
        variables: Object.keys(variables).length ? variables : null,
        status: 'PENDING',
        messageId: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      })),
      { session, ordered: true },
    );
    if (groupIds.length) {
      await getCollection('dialog_campaign_contact_groups').insertMany(
        groupIds.map((groupId) => ({
          _id: randomUUID(),
          campaignId,
          groupId,
        })),
        { session, ordered: true },
      );
    }
  });
  const created = await loadCampaign(campaignId, true);
  if (!created) throw new Error('Campaign was not persisted');
  return created;
}

export async function stopCampaign(organizationId: string, campaignId: string): Promise<CampaignDto> {
  const existing = await getCollection('dialog_campaigns').findOne(
    { _id: campaignId, organizationId },
    { projection: { _id: 1 } },
  );
  if (!existing) throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
  const now = new Date();
  await withMongoTransaction(async (session) => {
    await getCollection('dialog_campaign_recipients').updateMany(
      { campaignId, status: { $in: ['PENDING', 'SENDING'] } },
      { $set: { status: 'CANCELLED', error: 'Stopped by admin', updatedAt: now } },
      { session },
    );
    await getCollection('dialog_campaigns').updateOne(
      { _id: campaignId, organizationId },
      { $set: { status: 'STOPPED', completedAt: now, updatedAt: now } },
      { session },
    );
  });
  const result = await loadCampaign(campaignId, true);
  if (!result) throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
  return result;
}

export async function updateCampaignRecipient(
  organizationId: string,
  campaignId: string,
  input: UpdateCampaignRecipientInput,
): Promise<CampaignDto> {
  const campaign = await getCollection('dialog_campaigns').findOne(
    { _id: campaignId, organizationId },
    { projection: { _id: 1 } },
  );
  if (!campaign) throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
  const updated = await getCollection('dialog_campaign_recipients').updateOne(
    { campaignId, phone: input.phone },
    {
      $set: {
        status: toRecipientDb(input.status),
        messageId: input.messageId ?? null,
        error: input.error ?? null,
        updatedAt: new Date(),
      },
    },
  );
  if (!updated.matchedCount) throw new NotFoundError('Campaign recipient not found', 'CAMPAIGN_RECIPIENT_NOT_FOUND');
  const row = await refreshCounts(campaignId);
  if (!row) throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
  return row;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
