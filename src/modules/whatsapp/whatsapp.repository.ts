import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { getMongoClient, getDatabase } from '../../infrastructure/mongodb/client';
import { ConflictError, InternalServerError, NotFoundError } from '../../shared/errors/AppError';
import { assertPhoneUpsertSameOrganization } from './phoneTenantSafety';
import type {
  PhoneNumberDto,
  PhoneNumberStatus,
  PhoneQualityRating,
  WhatsAppAccountDto,
  WhatsAppAccountStatus,
} from './whatsapp.schemas';

type AccountRow = Document & {
  _id: string;
  organizationId: string;
  metaWabaId: string;
  name: string | null;
  accessTokenEnc: string;
  appSecretEnc: string;
  webhookVerifyToken: string | null;
  status: WhatsAppAccountStatus;
  lastSyncedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type PhoneRow = Document & {
  _id: string;
  whatsAppAccountId: string;
  metaPhoneNumberId: string;
  displayNumber: string;
  verifiedName: string | null;
  qualityRating: PhoneQualityRating;
  messagingTier: string | null;
  status: PhoneNumberStatus;
  isDefault: boolean;
  lastHealthCheckAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function toAccountDto(row: AccountRow, phoneNumberCount = 0): WhatsAppAccountDto {
  return {
    id: row._id,
    organizationId: row.organizationId,
    metaWabaId: row.metaWabaId,
    name: row.name,
    status: row.status,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    lastError: row.lastError,
    phoneNumberCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPhoneDto(row: PhoneRow): PhoneNumberDto {
  return {
    id: row._id,
    whatsAppAccountId: row.whatsAppAccountId,
    metaPhoneNumberId: row.metaPhoneNumberId,
    displayNumber: row.displayNumber,
    verifiedName: row.verifiedName,
    qualityRating: row.qualityRating,
    messagingTier: row.messagingTier,
    status: row.status,
    isDefault: row.isDefault,
    lastHealthCheckAt: row.lastHealthCheckAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function findAccountDto(
  filter: Document,
  options: { includeDisconnected?: boolean } = {},
): Promise<WhatsAppAccountDto | null> {
  const accountFilter = {
    ...filter,
    ...(options.includeDisconnected ? {} : { status: { $ne: 'DISCONNECTED' as WhatsAppAccountStatus } }),
  };
  const account = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne(accountFilter);
  if (!account) return null;
  const phoneNumberCount = await getCollection<PhoneRow>('dialog_phone_numbers').countDocuments({
    whatsAppAccountId: account._id,
  });
  return toAccountDto(account, phoneNumberCount);
}

export type WhatsAppAccountSecretsDto = {
  account: WhatsAppAccountDto;
  accessTokenEnc: string;
  appSecretEnc: string;
};

export async function insertWhatsAppAccount(input: {
  organizationId: string;
  metaWabaId: string;
  name?: string;
  accessTokenEnc: string;
  appSecretEnc: string;
  webhookVerifyToken?: string;
  createdById: string;
}): Promise<WhatsAppAccountDto> {
  const now = new Date();
  const row: AccountRow = {
    _id: randomUUID(),
    ...input,
    name: input.name ?? null,
    webhookVerifyToken: input.webhookVerifyToken ?? null,
    status: 'ACTIVE',
    lastSyncedAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    updatedById: input.createdById,
  };
  try {
    await getCollection<AccountRow>('dialog_whatsapp_accounts').insertOne(row);
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ConflictError('WhatsApp account already connected for this organization', 'WHATSAPP_ACCOUNT_EXISTS');
    }
    throw error;
  }
  return toAccountDto(row);
}

export async function listWhatsAppAccountsByOrganization(
  organizationId: string,
): Promise<WhatsAppAccountDto[]> {
  const rows = await getCollection<AccountRow>('dialog_whatsapp_accounts')
    .aggregate<AccountRow & { phoneNumberCount: number }>([
      { $match: { organizationId, status: { $ne: 'DISCONNECTED' } } },
      {
        $lookup: {
          from: 'dialog_phone_numbers',
          localField: '_id',
          foreignField: 'whatsAppAccountId',
          as: 'phones',
        },
      },
      { $addFields: { phoneNumberCount: { $size: '$phones' } } },
      { $project: { phones: 0 } },
      { $sort: { createdAt: -1 } },
    ])
    .toArray();
  return rows.map((row) => toAccountDto(row, row.phoneNumberCount));
}

export async function listConnectedWhatsAppAccountIds(organizationId: string): Promise<string[]> {
  const rows = await getCollection<AccountRow>('dialog_whatsapp_accounts')
    .find({ organizationId, status: { $ne: 'DISCONNECTED' } }, { projection: { _id: 1 } })
    .sort({ createdAt: -1 })
    .toArray();
  return rows.map((row) => row._id);
}

export async function findWhatsAppAccountById(
  organizationId: string,
  accountId: string,
): Promise<WhatsAppAccountDto | null> {
  return findAccountDto({ _id: accountId, organizationId });
}

export async function findWhatsAppAccountSecrets(
  organizationId: string,
  accountId: string,
): Promise<WhatsAppAccountSecretsDto | null> {
  const row = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne({
    _id: accountId,
    organizationId,
    status: { $in: ['ACTIVE', 'ERROR'] },
  });
  if (!row) return null;
  const count = await getCollection<PhoneRow>('dialog_phone_numbers').countDocuments({
    whatsAppAccountId: row._id,
  });
  return {
    account: toAccountDto(row, count),
    accessTokenEnc: row.accessTokenEnc,
    appSecretEnc: row.appSecretEnc,
  };
}

export async function updateWhatsAppAccountAfterSync(input: {
  organizationId: string;
  accountId: string;
  status: WhatsAppAccountStatus;
  lastError: string | null;
  updatedById: string;
}): Promise<WhatsAppAccountDto> {
  const row = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOneAndUpdate(
    { _id: input.accountId, organizationId: input.organizationId },
    {
      $set: {
        status: input.status,
        lastSyncedAt: new Date(),
        lastError: input.lastError,
        updatedById: input.updatedById,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  );
  if (!row) throw new NotFoundError('WhatsApp account not found', 'WHATSAPP_ACCOUNT_NOT_FOUND');
  const count = await getCollection<PhoneRow>('dialog_phone_numbers').countDocuments({
    whatsAppAccountId: row._id,
  });
  return toAccountDto(row, count);
}

export async function upsertPhoneNumberFromMeta(input: {
  organizationId: string;
  whatsAppAccountId: string;
  metaPhoneNumberId: string;
  displayNumber: string;
  verifiedName?: string | null;
  qualityRating: PhoneQualityRating;
  messagingTier?: string | null;
  status: PhoneNumberStatus;
  updatedById: string;
}): Promise<PhoneNumberDto> {
  const account = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne({
    _id: input.whatsAppAccountId,
    organizationId: input.organizationId,
  });
  if (!account) throw new NotFoundError('WhatsApp account not found', 'WHATSAPP_ACCOUNT_NOT_FOUND');

  const phones = getCollection<PhoneRow>('dialog_phone_numbers');
  const existing = await phones.findOne({ metaPhoneNumberId: input.metaPhoneNumberId });
  let existingOrganizationId: string | undefined;
  if (existing) {
    const owner = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne(
      { _id: existing.whatsAppAccountId },
      { projection: { organizationId: 1 } },
    );
    existingOrganizationId = owner?.organizationId;
  }
  assertPhoneUpsertSameOrganization({
    metaPhoneNumberId: input.metaPhoneNumberId,
    targetOrganizationId: input.organizationId,
    existingOrganizationId,
  });

  const now = new Date();
  const row = await phones.findOneAndUpdate(
    { metaPhoneNumberId: input.metaPhoneNumberId },
    {
      $set: {
        whatsAppAccountId: input.whatsAppAccountId,
        displayNumber: input.displayNumber,
        verifiedName: input.verifiedName ?? null,
        qualityRating: input.qualityRating,
        messagingTier: input.messagingTier ?? null,
        status: input.status,
        updatedById: input.updatedById,
        lastHealthCheckAt: now,
        updatedAt: now,
      },
      $setOnInsert: {
        _id: randomUUID(),
        metaPhoneNumberId: input.metaPhoneNumberId,
        isDefault: false,
        createdById: input.updatedById,
        createdAt: now,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!row) throw new InternalServerError('Failed to sync phone number', 'PHONE_NUMBER_SYNC_FAILED');
  return toPhoneDto(row);
}

export async function listPhoneNumbersByAccount(
  organizationId: string,
  accountId: string,
): Promise<PhoneNumberDto[]> {
  const account = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne({
    _id: accountId,
    organizationId,
  }, { projection: { _id: 1 } });
  if (!account) throw new NotFoundError('WhatsApp account not found', 'WHATSAPP_ACCOUNT_NOT_FOUND');
  const rows = await getCollection<PhoneRow>('dialog_phone_numbers')
    .find({ whatsAppAccountId: accountId })
    .sort({ isDefault: -1, createdAt: 1 })
    .toArray();
  return rows.map(toPhoneDto);
}

export async function setDefaultPhoneNumber(input: {
  organizationId: string;
  accountId: string;
  phoneNumberId: string;
  updatedById: string;
}): Promise<PhoneNumberDto> {
  const accounts = getCollection<AccountRow>('dialog_whatsapp_accounts');
  const phones = getCollection<PhoneRow>('dialog_phone_numbers');
  const phone = await phones.findOne({
    _id: input.phoneNumberId,
    whatsAppAccountId: input.accountId,
  });
  const account = await accounts.findOne({ _id: input.accountId, organizationId: input.organizationId });
  if (!phone || !account) throw new NotFoundError('Phone number not found', 'PHONE_NUMBER_NOT_FOUND');

  const client = getMongoClient();
  const database = getDatabase();
  if (!client || !database) throw new InternalServerError('Database not configured', 'DATABASE_NOT_CONFIGURED');
  const session = client.startSession();
  let updated: PhoneRow | null = null;
  try {
    await session.withTransaction(async () => {
      const now = new Date();
      await phones.updateMany(
        { whatsAppAccountId: input.accountId },
        { $set: { isDefault: false, updatedById: input.updatedById, updatedAt: now } },
        { session },
      );
      updated = await phones.findOneAndUpdate(
        { _id: input.phoneNumberId, whatsAppAccountId: input.accountId },
        { $set: { isDefault: true, updatedById: input.updatedById, updatedAt: now } },
        { returnDocument: 'after', session },
      );
    });
  } finally {
    await session.endSession();
  }
  if (!updated) throw new NotFoundError('Phone number not found', 'PHONE_NUMBER_NOT_FOUND');
  return toPhoneDto(updated);
}

export async function findPhoneNumberInOrganization(
  organizationId: string,
  phoneNumberId: string,
): Promise<PhoneNumberDto | null> {
  const rows = await getCollection<PhoneRow>('dialog_phone_numbers')
    .aggregate<PhoneRow>([
      { $match: { _id: phoneNumberId } },
      {
        $lookup: {
          from: 'dialog_whatsapp_accounts',
          localField: 'whatsAppAccountId',
          foreignField: '_id',
          as: 'account',
        },
      },
      { $match: { 'account.organizationId': organizationId } },
      { $limit: 1 },
      { $project: { account: 0 } },
    ])
    .toArray();
  return rows[0] ? toPhoneDto(rows[0]) : null;
}

export async function findDefaultPhoneForOrganization(
  organizationId: string,
): Promise<PhoneNumberDto | null> {
  const collection = getCollection<PhoneRow>('dialog_phone_numbers');
  const find = async (activeOnly: boolean, defaultOnly: boolean): Promise<PhoneRow | null> => {
    const accountStatuses = activeOnly ? ['ACTIVE'] : ['ACTIVE', 'ERROR'];
    const pipeline: Document[] = [
      ...(activeOnly ? [{ $match: { status: 'ACTIVE' } }] : []),
      ...(defaultOnly ? [{ $match: { isDefault: true } }] : []),
      {
        $lookup: {
          from: 'dialog_whatsapp_accounts',
          localField: 'whatsAppAccountId',
          foreignField: '_id',
          as: 'account',
        },
      },
      { $match: { 'account.organizationId': organizationId, 'account.status': { $in: accountStatuses } } },
      { $sort: { isDefault: -1, updatedAt: -1, createdAt: 1 } },
      { $limit: 1 },
      { $project: { account: 0 } },
    ];
    const rows = await collection.aggregate<PhoneRow>(pipeline).toArray();
    return rows[0] ?? null;
  };
  const selected = (await find(true, true)) ?? (await find(false, true)) ?? (await find(true, false));
  return selected ? toPhoneDto(selected) : null;
}

export async function countMessagesForAccount(organizationId: string, accountId: string): Promise<number> {
  const phoneIds = await getCollection<PhoneRow>('dialog_phone_numbers')
    .find({ whatsAppAccountId: accountId }, { projection: { _id: 1 } })
    .toArray();
  if (!phoneIds.length) return 0;
  return getCollection('dialog_messages').countDocuments({
    organizationId,
    phoneNumberId: { $in: phoneIds.map((phone) => phone._id) },
  });
}

export async function deleteWhatsAppAccount(organizationId: string, accountId: string): Promise<void> {
  const client = getMongoClient();
  const database = getDatabase();
  if (!client || !database) throw new InternalServerError('Database not configured', 'DATABASE_NOT_CONFIGURED');
  const accounts = getCollection<AccountRow>('dialog_whatsapp_accounts');
  const account = await accounts.findOne({ _id: accountId, organizationId }, { projection: { _id: 1 } });
  if (!account) throw new NotFoundError('WhatsApp account not found', 'WHATSAPP_ACCOUNT_NOT_FOUND');
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      await getCollection<PhoneRow>('dialog_phone_numbers').deleteMany({ whatsAppAccountId: accountId }, { session });
      await accounts.deleteOne({ _id: accountId, organizationId }, { session });
    });
  } finally {
    await session.endSession();
  }
}

export async function markWhatsAppAccountDisconnected(input: {
  organizationId: string;
  accountId: string;
  accessTokenEnc: string;
  appSecretEnc: string;
  updatedById: string;
}): Promise<void> {
  const result = await getCollection<AccountRow>('dialog_whatsapp_accounts').updateOne(
    { _id: input.accountId, organizationId: input.organizationId },
    {
      $set: {
        status: 'DISCONNECTED',
        accessTokenEnc: input.accessTokenEnc,
        appSecretEnc: input.appSecretEnc,
        webhookVerifyToken: null,
        lastError: null,
        updatedById: input.updatedById,
        updatedAt: new Date(),
      },
    },
  );
  if (!result.matchedCount) throw new NotFoundError('WhatsApp account not found', 'WHATSAPP_ACCOUNT_NOT_FOUND');
}

export async function findDisconnectedWhatsAppAccountByMetaWabaId(
  organizationId: string,
  metaWabaId: string,
): Promise<WhatsAppAccountDto | null> {
  return findAccountDto({ organizationId, metaWabaId, status: 'DISCONNECTED' }, { includeDisconnected: true });
}

export async function reactivateWhatsAppAccount(input: {
  organizationId: string;
  accountId: string;
  name?: string;
  accessTokenEnc: string;
  appSecretEnc: string;
  webhookVerifyToken?: string;
  updatedById: string;
}): Promise<WhatsAppAccountDto> {
  const row = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOneAndUpdate(
    { _id: input.accountId, organizationId: input.organizationId },
    {
      $set: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        accessTokenEnc: input.accessTokenEnc,
        appSecretEnc: input.appSecretEnc,
        ...(input.webhookVerifyToken !== undefined ? { webhookVerifyToken: input.webhookVerifyToken } : {}),
        status: 'ACTIVE',
        lastError: null,
        updatedById: input.updatedById,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  );
  if (!row) throw new NotFoundError('WhatsApp account not found', 'WHATSAPP_ACCOUNT_NOT_FOUND');
  const count = await getCollection<PhoneRow>('dialog_phone_numbers').countDocuments({
    whatsAppAccountId: row._id,
  });
  return toAccountDto(row, count);
}

export async function countPhoneNumbersForAccount(accountId: string): Promise<number> {
  return getCollection<PhoneRow>('dialog_phone_numbers').countDocuments({ whatsAppAccountId: accountId });
}

export async function ensureDefaultPhoneNumber(
  organizationId: string,
  accountId: string,
  updatedById: string,
): Promise<void> {
  const phones = getCollection<PhoneRow>('dialog_phone_numbers');
  const account = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne({
    _id: accountId,
    organizationId,
  }, { projection: { _id: 1 } });
  if (!account) return;
  const existing = await phones.findOne({ whatsAppAccountId: accountId, isDefault: true }, { projection: { _id: 1 } });
  if (existing) return;
  const first = await phones.findOne(
    { whatsAppAccountId: accountId },
    { sort: { createdAt: 1 }, projection: { _id: 1 } },
  );
  if (first) {
    await phones.updateOne(
      { _id: first._id, whatsAppAccountId: accountId },
      { $set: { isDefault: true, updatedById, updatedAt: new Date() } },
    );
  }
}

export type WhatsAppWebhookAccountDto = {
  id: string;
  organizationId: string;
  metaWabaId: string;
  appSecretEnc: string;
  webhookVerifyToken: string | null;
};

export async function findWhatsAppAccountByMetaWabaId(
  metaWabaId: string,
): Promise<WhatsAppWebhookAccountDto | null> {
  const row = await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne(
    { metaWabaId, status: { $ne: 'DISCONNECTED' } },
    { projection: { _id: 1, organizationId: 1, metaWabaId: 1, appSecretEnc: 1, webhookVerifyToken: 1 } },
  );
  return row
    ? {
        id: row._id,
        organizationId: row.organizationId,
        metaWabaId: row.metaWabaId,
        appSecretEnc: row.appSecretEnc,
        webhookVerifyToken: row.webhookVerifyToken,
      }
    : null;
}

export async function findWhatsAppAccountByWebhookVerifyToken(token: string): Promise<boolean> {
  return Boolean(await getCollection<AccountRow>('dialog_whatsapp_accounts').findOne(
    { webhookVerifyToken: token },
    { projection: { _id: 1 } },
  ));
}

export async function updatePhoneNumberFromQualityWebhook(input: {
  metaPhoneNumberId: string;
  qualityRating?: PhoneQualityRating;
  messagingTier?: string | null;
}): Promise<void> {
  const set: Document = { lastHealthCheckAt: new Date(), updatedAt: new Date() };
  if (input.qualityRating) set.qualityRating = input.qualityRating;
  if (input.messagingTier !== undefined) set.messagingTier = input.messagingTier;
  await getCollection<PhoneRow>('dialog_phone_numbers').updateOne(
    { metaPhoneNumberId: input.metaPhoneNumberId },
    { $set: set },
  );
}

export async function findPhoneNumberWithOrganizationByMetaId(metaPhoneNumberId: string): Promise<{
  phoneNumberId: string;
  organizationId: string;
} | null> {
  const rows = await getCollection<PhoneRow>('dialog_phone_numbers')
    .aggregate<PhoneRow & { account: Array<{ organizationId: string }> }>([
      { $match: { metaPhoneNumberId } },
      {
        $lookup: {
          from: 'dialog_whatsapp_accounts',
          localField: 'whatsAppAccountId',
          foreignField: '_id',
          as: 'account',
        },
      },
      { $limit: 1 },
    ])
    .toArray();
  const row = rows[0];
  if (!row || !row.account[0]) return null;
  return { phoneNumberId: row._id, organizationId: row.account[0].organizationId };
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}
