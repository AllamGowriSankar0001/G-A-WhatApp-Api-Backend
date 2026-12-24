import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import type { CallRecordStatus } from '../../shared/database/types';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { InternalServerError, NotFoundError } from '../../shared/errors/AppError';
import {
  avatarColorFromId,
  initialsFromName,
  maskPhone,
  normalizePhoneE164,
} from './calling.phone';
import { getActiveOutgoingNumber, incrementNumberUsage } from '../voice/voice.service';
import { dispatchCustomerCallWebhook } from '../voice/customerWebhook';
import { getTelephonyProvider } from '../../infrastructure/telephony';
import { formatVirtualNumber } from '../voice/voice.catalog';
import type {
  CallContactDto,
  CallRecordDto,
  CallingNotificationDto,
  CallingSettingsDto,
  ConversationTimelineItemDto,
  InitiateCallInput,
  ListCallsQuery,
  UpdateCallingSettingsInput,
} from './calling.schemas';

const PRIVACY_NOTE =
  'Your personal phone number stays private. Calls use a Dialog virtual number so both sides stay masked.';

type ContactRow = Document & {
  _id: string;
  organizationId: string;
  name: string;
  phoneE164: string;
  company: string | null;
  email: string | null;
  avatarInitials: string;
  avatarColor: string;
  whatsappAvailable: boolean;
};

type CallRow = Document & {
  _id: string;
  contactId: string;
  direction: 'OUTGOING' | 'INCOMING';
  status: CallRecordStatus;
  durationSeconds: number | null;
  startedAt: Date;
  endedAt: Date | null;
  virtualNumber: string;
  contact?: ContactRow;
};

function toUiStatus(status: CallRecordStatus): CallRecordDto['status'] {
  if (status === 'ACTIVE') return 'answered';
  if (status === 'REJECTED') return 'cancelled';
  if (status === 'NO_ANSWER') return 'no_answer';
  return status.toLowerCase() as CallRecordDto['status'];
}

function toContactDto(row: ContactRow): CallContactDto {
  return {
    id: row._id,
    name: row.name,
    phoneE164: row.phoneE164,
    maskedPhone: maskPhone(row.phoneE164),
    avatarInitials: row.avatarInitials,
    avatarColor: row.avatarColor,
    whatsappAvailable: row.whatsappAvailable,
    company: row.company,
    email: row.email,
  };
}

function toCallDto(row: CallRow & { contact: ContactRow }): CallRecordDto {
  return {
    id: row._id,
    contactId: row.contactId,
    direction: row.direction === 'INCOMING' ? 'incoming' : 'outgoing',
    status: toUiStatus(row.status),
    durationSeconds: row.durationSeconds,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    virtualNumber: row.virtualNumber,
    maskingActive: true,
    contact: toContactDto(row.contact),
  };
}

async function ensureSettings(organizationId: string) {
  const now = new Date();
  const result = await getCollection('dialog_organization_calling_settings').findOneAndUpdate(
    { organizationId },
    {
      $setOnInsert: {
        _id: randomUUID(),
        organizationId,
        virtualNumber: '',
        callerIdDisplay: 'Organization virtual number',
        recordCalls: false,
        announceMaskedCalling: true,
        businessHoursOnly: false,
        createdAt: now,
        updatedAt: now,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!result) throw new InternalServerError('Failed to load calling settings', 'CALLING_SETTINGS_UNAVAILABLE');
  return result;
}

async function upsertContactFromPhone(input: {
  organizationId: string;
  phoneE164: string;
  name?: string;
}): Promise<CallContactDto> {
  const contacts = getCollection<ContactRow>('dialog_call_contacts');
  const existing = await contacts.findOne({ organizationId: input.organizationId, phoneE164: input.phoneE164 });
  if (existing) {
    if (input.name?.trim() && input.name.trim() !== existing.name) {
      const updated = await contacts.findOneAndUpdate(
        { _id: existing._id, organizationId: input.organizationId },
        { $set: { name: input.name.trim(), avatarInitials: initialsFromName(input.name.trim()), updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
      if (updated) return toContactDto(updated);
    }
    return toContactDto(existing);
  }
  const now = new Date();
  const name = input.name?.trim() || `+${input.phoneE164}`;
  const row: ContactRow = {
    _id: randomUUID(),
    organizationId: input.organizationId,
    name,
    phoneE164: input.phoneE164,
    company: null,
    email: null,
    avatarInitials: initialsFromName(name),
    avatarColor: avatarColorFromId(input.phoneE164),
    whatsappAvailable: true,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await contacts.insertOne(row);
    return toContactDto(row);
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const winner = await contacts.findOne({ organizationId: input.organizationId, phoneE164: input.phoneE164 });
    if (!winner) throw error;
    return toContactDto(winner);
  }
}

async function syncContactsFromMessages(organizationId: string): Promise<void> {
  const rows = await getCollection<Document & { recipientPhone: string }>('dialog_messages')
    .find({ organizationId, recipientPhone: { $ne: '' } })
    .sort({ createdAt: -1 })
    .limit(80)
    .project({ recipientPhone: 1 })
    .toArray();
  const phones = new Set<string>();
  for (const row of rows) {
    const phone = normalizePhoneE164(row.recipientPhone);
    if (phone.length >= 10) phones.add(phone);
  }
  const now = new Date();
  if (phones.size) {
    await getCollection<ContactRow>('dialog_call_contacts').bulkWrite(
      [...phones].map((phoneE164) => {
        const name = `+${phoneE164}`;
        return {
          updateOne: {
            filter: { organizationId, phoneE164 },
            update: {
              $setOnInsert: {
                _id: randomUUID(),
                organizationId,
                name,
                phoneE164,
                company: null,
                email: null,
                avatarInitials: initialsFromName(name),
                avatarColor: avatarColorFromId(phoneE164),
                whatsappAvailable: true,
                createdAt: now,
              },
              $set: { updatedAt: now },
            },
            upsert: true,
          },
        };
      }),
      { ordered: false },
    );
  }
}

export async function listCallingContacts(organizationId: string): Promise<CallContactDto[]> {
  await syncContactsFromMessages(organizationId);
  const rows = await getCollection<ContactRow>('dialog_call_contacts')
    .find({ organizationId })
    .sort({ name: 1 })
    .limit(200)
    .toArray();
  return rows.map(toContactDto);
}

export async function getCallingContact(organizationId: string, contactId: string): Promise<CallContactDto> {
  const row = await getCollection<ContactRow>('dialog_call_contacts').findOne({
    _id: contactId,
    organizationId,
  });
  if (!row) throw new NotFoundError('Contact not found', 'CALL_CONTACT_NOT_FOUND');
  return toContactDto(row);
}

async function attachContacts(rows: CallRow[]): Promise<Array<CallRow & { contact: ContactRow }>> {
  const contactIds = [...new Set(rows.map((row) => row.contactId))];
  const contacts = contactIds.length
    ? await getCollection<ContactRow>('dialog_call_contacts').find({ _id: { $in: contactIds } }).toArray()
    : [];
  const byId = new Map(contacts.map((contact) => [contact._id, contact]));
  return rows.flatMap((row) => {
    const contact = byId.get(row.contactId);
    return contact ? [{ ...row, contact }] : [];
  });
}

export async function listCalls(
  organizationId: string,
  query: ListCallsQuery,
): Promise<{ items: CallRecordDto[]; total: number; page: number; limit: number }> {
  const filter: Document = { organizationId };
  if (query.contactId) filter.contactId = query.contactId;
  if (query.filter === 'incoming') filter.direction = 'INCOMING';
  if (query.filter === 'outgoing') filter.direction = 'OUTGOING';
  if (query.filter === 'missed') filter.status = 'MISSED';
  if (query.search) {
    const searchDigits = query.search.replace(/\D/g, '');
    const contactFilter: Document = {
      organizationId,
      $or: [
        { name: { $regex: escapeRegex(query.search), $options: 'i' } },
        ...(searchDigits ? [{ phoneE164: { $regex: escapeRegex(searchDigits) } }] : []),
      ],
    };
    const contacts = await getCollection<ContactRow>('dialog_call_contacts')
      .find(contactFilter, { projection: { _id: 1 } })
      .toArray();
    const contactIds = contacts.map((contact) => contact._id);
    if (!contactIds.length) return { items: [], total: 0, page: query.page, limit: query.limit };
    filter.contactId = { $in: contactIds };
  }
  const calls = getCollection<CallRow>('dialog_call_records');
  const [total, rows] = await Promise.all([
    calls.countDocuments(filter),
    calls
      .find(filter)
      .sort({ startedAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
  ]);
  return {
    items: (await attachContacts(rows)).map(toCallDto),
    total,
    page: query.page,
    limit: query.limit,
  };
}

export async function getCall(organizationId: string, callId: string): Promise<CallRecordDto> {
  const row = await getCollection<CallRow>('dialog_call_records').findOne({ _id: callId, organizationId });
  if (!row) throw new NotFoundError('Call not found', 'CALL_NOT_FOUND');
  const [call] = await attachContacts([row]);
  if (!call) throw new NotFoundError('Call not found', 'CALL_NOT_FOUND');
  return toCallDto(call);
}

export async function getConversation(
  organizationId: string,
  contactId: string,
): Promise<{ contact: CallContactDto; items: ConversationTimelineItemDto[] }> {
  const contact = await getCallingContact(organizationId, contactId);
  const [calls, messages] = await Promise.all([
    getCollection<CallRow>('dialog_call_records')
      .find({ organizationId, contactId })
      .sort({ startedAt: 1 })
      .toArray(),
    getCollection<Document & {
      _id: string;
      direction: string;
      bodyText: string | null;
      metaTemplateName: string | null;
      createdAt: Date;
    }>('dialog_messages')
      .find({ organizationId, recipientPhone: { $regex: `${escapeRegex(contact.phoneE164.slice(-10))}` } })
      .sort({ createdAt: 1 })
      .limit(50)
      .toArray(),
  ]);
  const items: ConversationTimelineItemDto[] = [
    ...calls.map((call) => ({
      id: `call:${call._id}`,
      kind: 'call' as const,
      callId: call._id,
      direction: call.direction === 'INCOMING' ? 'incoming' as const : 'outgoing' as const,
      status: toUiStatus(call.status),
      durationSeconds: call.durationSeconds,
      at: call.startedAt.toISOString(),
    })),
    ...messages.map((message) => ({
      id: `msg:${message._id}`,
      kind: 'message' as const,
      direction: message.direction === 'INBOUND' ? 'inbound' as const : 'outbound' as const,
      body: message.bodyText || message.metaTemplateName || 'WhatsApp message',
      at: message.createdAt.toISOString(),
    })),
  ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  return { contact, items };
}

export async function listCallingNotifications(organizationId: string): Promise<CallingNotificationDto[]> {
  const rows = await getCollection<Document & {
    _id: string;
    type: string;
    contactId: string;
    title: string;
    body: string;
    createdAt: Date;
    read: boolean;
  }>('dialog_call_notifications')
    .find({ organizationId })
    .sort({ createdAt: -1 })
    .limit(40)
    .toArray();
  return rows.map((row) => ({
    id: row._id,
    type: row.type as CallingNotificationDto['type'],
    contactId: row.contactId,
    title: row.title,
    body: row.body,
    at: row.createdAt.toISOString(),
    read: row.read,
  }));
}

export async function getCallingSettings(organizationId: string): Promise<CallingSettingsDto> {
  const settings = await ensureSettings(organizationId);
  const number = await getCollection<Document & { e164: string }>('dialog_virtual_numbers').findOne(
    { organizationId, status: 'ACTIVE' },
    { sort: { createdAt: 1 } },
  );
  return {
    providerName: 'Dialog Voice',
    providerStatus: number ? 'connected' : 'disconnected',
    virtualNumber: number ? formatVirtualNumber(number.e164) : 'No number activated',
    callerIdDisplay: settings.callerIdDisplay,
    recordCalls: settings.recordCalls,
    announceMaskedCalling: settings.announceMaskedCalling,
    businessHoursOnly: settings.businessHoursOnly,
    privacyNote: PRIVACY_NOTE,
  };
}

export async function updateCallingSettings(
  organizationId: string,
  input: UpdateCallingSettingsInput,
): Promise<CallingSettingsDto> {
  await ensureSettings(organizationId);
  const set: Document = { updatedAt: new Date() };
  for (const field of [
    'virtualNumber',
    'callerIdDisplay',
    'recordCalls',
    'announceMaskedCalling',
    'businessHoursOnly',
  ] as const) {
    if (input[field] !== undefined) set[field] = input[field];
  }
  await getCollection('dialog_organization_calling_settings').updateOne({ organizationId }, { $set: set });
  return getCallingSettings(organizationId);
}

async function createNotification(input: {
  organizationId: string;
  contactId: string;
  callId?: string;
  type: CallingNotificationDto['type'];
  title: string;
  body: string;
}): Promise<void> {
  const now = new Date();
  await getCollection('dialog_call_notifications').insertOne({
    _id: randomUUID(),
    ...input,
    read: false,
    createdAt: now,
  });
}

export async function initiateCall(
  organizationId: string,
  userId: string | undefined,
  input: InitiateCallInput,
): Promise<CallRecordDto> {
  const settings = await ensureSettings(organizationId);
  const voiceNumber = await getActiveOutgoingNumber(organizationId, input.virtualNumberId);
  const contact = input.contactId
    ? await getCallingContact(organizationId, input.contactId)
    : await upsertContactFromPhone({
        organizationId,
        phoneE164: normalizePhoneE164(input.phone!),
        name: input.name,
      });
  const now = new Date();
  const callId = randomUUID();
  const virtualNumber = formatVirtualNumber(voiceNumber.e164);
  const baseCall = {
    _id: callId,
    organizationId,
    contactId: contact.id,
    createdByUserId: userId ?? null,
    direction: 'OUTGOING',
    status: 'QUEUED',
    virtualNumber,
    virtualNumberId: voiceNumber.id,
    provider: 'TRIZEN',
    callerE164: voiceNumber.e164,
    receiverE164: contact.phoneE164,
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  await getCollection('dialog_call_records').insertOne(baseCall);
  const placed = await getTelephonyProvider().initiateCall({
    fromE164: voiceNumber.e164,
    toE164: contact.phoneE164,
    virtualNumberId: voiceNumber.id,
    record: settings.recordCalls,
  });
  const ringing = await getCollection<CallRow>('dialog_call_records').findOneAndUpdate(
    { _id: callId, organizationId },
    {
      $set: {
        status: placed.status === 'QUEUED' ? 'QUEUED' : 'RINGING',
        providerCallId: placed.providerCallId,
        providerReference: placed.providerReference,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  );
  if (!ringing) throw new NotFoundError('Call not found', 'CALL_NOT_FOUND');
  await incrementNumberUsage({ virtualNumberId: voiceNumber.id, direction: 'OUTGOING' });
  void dispatchCustomerCallWebhook(voiceNumber.id, {
    event: 'call.initiated',
    callId,
    virtualNumber,
    direction: 'outgoing',
    status: toUiStatus(ringing.status),
  });
  void dispatchCustomerCallWebhook(voiceNumber.id, {
    event: 'call.ringing',
    callId,
    virtualNumber,
    direction: 'outgoing',
    status: 'ringing',
  });
  return toCallDto({ ...ringing, contact: await getContactDoc(organizationId, contact.id) });
}

async function getContactDoc(organizationId: string, contactId: string): Promise<ContactRow> {
  const contact = await getCollection<ContactRow>('dialog_call_contacts').findOne({
    _id: contactId,
    organizationId,
  });
  if (!contact) throw new NotFoundError('Contact not found', 'CALL_CONTACT_NOT_FOUND');
  return contact;
}

export async function endCall(
  organizationId: string,
  callId: string,
  status: 'COMPLETED' | 'MISSED' | 'REJECTED' | 'FAILED' | 'CANCELLED' | 'BUSY' | 'NO_ANSWER' = 'COMPLETED',
): Promise<CallRecordDto> {
  const existing = await getCollection<CallRow>('dialog_call_records').findOne({ _id: callId, organizationId });
  if (!existing) throw new NotFoundError('Call not found', 'CALL_NOT_FOUND');
  const existingContact = await getContactDoc(organizationId, existing.contactId);
  if (['COMPLETED', 'MISSED', 'REJECTED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED'].includes(existing.status)) {
    return toCallDto({ ...existing, contact: existingContact });
  }
  if (existing.providerCallId) await getTelephonyProvider().endCall(existing.providerCallId);
  const now = new Date();
  const wasAnswered = existing.status === 'ACTIVE' && Boolean(existing.answeredAt);
  const durationSeconds = wasAnswered && status === 'COMPLETED'
    ? Math.max(1, Math.round((now.getTime() - (existing.answeredAt ?? existing.startedAt).getTime()) / 1000))
    : null;
  const resolvedStatus: CallRecordStatus =
    !wasAnswered && (status === 'COMPLETED' || status === 'REJECTED')
      ? 'CANCELLED'
      : status === 'REJECTED' ? 'CANCELLED' : status;
  const updated = await getCollection<CallRow>('dialog_call_records').findOneAndUpdate(
    { _id: callId, organizationId },
    { $set: { status: resolvedStatus, durationSeconds, endedAt: now, updatedAt: now } },
    { returnDocument: 'after' },
  );
  if (!updated) throw new NotFoundError('Call not found', 'CALL_NOT_FOUND');
  const contact = await getContactDoc(organizationId, updated.contactId);
  await createNotification({
    organizationId,
    contactId: updated.contactId,
    callId: updated._id,
    type: resolvedStatus === 'COMPLETED' ? 'completed_call' : 'missed_call',
    title: resolvedStatus === 'COMPLETED' ? 'Call completed' : 'Call ended',
    body: `${contact.name} · ${toUiStatus(resolvedStatus)}`,
  });
  if (updated.virtualNumberId && durationSeconds) {
    await incrementNumberUsage({
      virtualNumberId: updated.virtualNumberId,
      direction: updated.direction,
      minutes: Math.max(1, Math.round(durationSeconds / 60)),
      count: false,
    });
  }
  const event =
    resolvedStatus === 'COMPLETED' ? 'call.completed'
    : resolvedStatus === 'BUSY' ? 'call.busy'
    : resolvedStatus === 'NO_ANSWER' ? 'call.no_answer'
    : resolvedStatus === 'FAILED' ? 'call.failed'
    : 'call.ended';
  void dispatchCustomerCallWebhook(updated.virtualNumberId, {
    event,
    callId: updated._id,
    virtualNumber: updated.virtualNumber,
    direction: updated.direction === 'INCOMING' ? 'incoming' : 'outgoing',
    status: toUiStatus(resolvedStatus),
    durationSeconds,
  });
  return toCallDto({ ...updated, contact });
}

export async function applyProviderCallEvent(input: {
  providerCallId: string;
  status?: CallRecordStatus;
  durationSeconds?: number | null;
  recordingReference?: string | null;
  event: string;
}): Promise<void> {
  const calls = getCollection<CallRow>('dialog_call_records');
  const existing = await calls.findOne({ providerCallId: input.providerCallId });
  if (!existing) return;
  const statusMap: Record<string, CallRecordStatus> = {
    'call.ringing': 'RINGING',
    'call.answered': 'ACTIVE',
    'call.completed': 'COMPLETED',
    'call.failed': 'FAILED',
    'call.busy': 'BUSY',
    'call.no_answer': 'NO_ANSWER',
    'call.ended': 'CANCELLED',
  };
  const status = input.status ?? statusMap[input.event];
  if (!status) return;
  const answeredAt = status === 'ACTIVE' ? existing.answeredAt ?? new Date() : existing.answeredAt;
  const ended = ['COMPLETED', 'FAILED', 'BUSY', 'NO_ANSWER', 'CANCELLED', 'MISSED'].includes(status);
  const durationSeconds = status === 'COMPLETED' && input.durationSeconds != null
    ? input.durationSeconds
    : existing.durationSeconds;
  await calls.updateOne(
    { _id: existing._id },
    {
      $set: {
        status,
        answeredAt,
        ...(ended ? { endedAt: new Date() } : {}),
        durationSeconds,
        recordingReference: input.recordingReference ?? existing.recordingReference ?? null,
        updatedAt: new Date(),
      },
    },
  );
  if (existing.virtualNumberId && durationSeconds && status === 'COMPLETED' && !existing.durationSeconds) {
    await incrementNumberUsage({
      virtualNumberId: existing.virtualNumberId,
      direction: existing.direction,
      minutes: Math.max(1, Math.round(durationSeconds / 60)),
      count: false,
    });
  }
  void dispatchCustomerCallWebhook(existing.virtualNumberId, {
    event: input.event,
    callId: existing._id,
    virtualNumber: existing.virtualNumber,
    direction: existing.direction === 'INCOMING' ? 'incoming' : 'outgoing',
    status: toUiStatus(status),
    durationSeconds,
  });
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
