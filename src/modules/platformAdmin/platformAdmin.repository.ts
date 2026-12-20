import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { withMongoTransaction } from '../../infrastructure/mongodb/client';
import { ConflictError, InternalServerError } from '../../shared/errors/AppError';
import type {
  OrganizationDetailDto,
  OrganizationSummaryDto,
  PlatformPhoneNumberDto,
  PlatformWhatsAppAccountDto,
} from './platformAdmin.schemas';

type UserDocument = Document & {
  _id: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string | null;
  isActive: boolean;
  isPlatformAdmin?: boolean;
};

export type PlatformAdminRow = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string | null;
  isActive: boolean;
};

function platformAdminDto(user: UserDocument): PlatformAdminRow {
  return {
    id: user._id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    passwordHash: user.passwordHash,
    isActive: user.isActive,
  };
}

export async function findPlatformAdminByEmail(email: string): Promise<PlatformAdminRow | null> {
  const row = await getCollection<UserDocument>('dialog_users').findOne({
    email: email.toLowerCase(),
    isPlatformAdmin: true,
  });
  return row ? platformAdminDto(row) : null;
}

export async function findPlatformAdminById(userId: string): Promise<PlatformAdminRow | null> {
  const row = await getCollection<UserDocument>('dialog_users').findOne({
    _id: userId,
    isPlatformAdmin: true,
  });
  return row ? platformAdminDto(row) : null;
}

export async function touchPlatformAdminLastLogin(userId: string): Promise<void> {
  await getCollection('dialog_users').updateOne(
    { _id: userId, isPlatformAdmin: true },
    { $set: { lastLoginAt: new Date(), updatedAt: new Date() } },
  );
}

function slugify(name: string): string {
  const base = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return base || 'org';
}

export async function generateUniqueOrganizationSlug(
  name: string,
  options?: { excludeOrganizationId?: string },
): Promise<string> {
  const base = slugify(name);
  const rows = await getCollection<Document & { slug: string }>('dialog_organizations')
    .find({
      slug: { $regex: `^${escapeRegex(base)}` },
      ...(options?.excludeOrganizationId ? { _id: { $ne: options.excludeOrganizationId } } : {}),
    })
    .project({ slug: 1 })
    .toArray();
  const taken = new Set(rows.map((row) => row.slug));
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export type CreateOrganizationWithAdminInput = {
  name: string;
  slug: string;
  createdById: string;
  adminEmail: string;
  adminFirstName: string;
  adminLastName: string;
  adminPasswordHash: string;
};

export type CreateOrganizationWithAdminResult = {
  organizationId: string;
  adminUserId: string;
};

export async function createOrganizationWithAdmin(
  input: CreateOrganizationWithAdminInput,
): Promise<CreateOrganizationWithAdminResult> {
  const now = new Date();
  const organizationId = randomUUID();
  const adminUserId = randomUUID();
  try {
    return await withMongoTransaction(async (session) => {
      const email = input.adminEmail.toLowerCase();
      const existing = await getCollection<UserDocument>('dialog_users').findOne(
        { email },
        { projection: { _id: 1 }, session },
      );
      if (existing) {
        throw new ConflictError('A user with this email already exists', 'ADMIN_EMAIL_ALREADY_EXISTS');
      }
      await getCollection('dialog_organizations').insertOne(
        {
          _id: organizationId,
          name: input.name,
          slug: input.slug,
          isActive: true,
          createdById: input.createdById,
          createdAt: now,
          updatedAt: now,
        },
        { session },
      );
      await getCollection('dialog_users').insertOne(
        {
          _id: adminUserId,
          email,
          passwordHash: input.adminPasswordHash,
          firstName: input.adminFirstName,
          lastName: input.adminLastName,
          isActive: true,
          isPlatformAdmin: false,
          createdAt: now,
          updatedAt: now,
        },
        { session },
      );
      await getCollection('dialog_organization_members').insertOne(
        {
          _id: randomUUID(),
          organizationId,
          userId: adminUserId,
          role: 'ADMIN',
          createdAt: now,
          updatedAt: now,
        },
        { session },
      );
      return { organizationId, adminUserId };
    });
  } catch (error) {
    if (isDuplicateKeyErrorForField(error, 'email')) {
      throw new ConflictError(
        'A user with this email already exists',
        'ADMIN_EMAIL_ALREADY_EXISTS',
      );
    }
    if (isDuplicateKeyErrorForField(error, 'slug')) {
      throw new ConflictError(
        'An organization with this slug already exists',
        'ORGANIZATION_SLUG_EXISTS',
      );
    }
    throw error;
  }
}

type OrganizationDocument = Document & {
  _id: string;
  name: string;
  slug: string;
  isActive: boolean;
  createdAt: Date;
  createdById?: string;
  memberCount?: number;
  whatsAppAccountCount?: number;
  templateCount?: number;
};

function toSummaryDto(row: OrganizationDocument): OrganizationSummaryDto {
  return {
    id: row._id,
    name: row.name,
    slug: row.slug,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    counts: {
      members: row.memberCount ?? 0,
      whatsAppAccounts: row.whatsAppAccountCount ?? 0,
      templates: row.templateCount ?? 0,
    },
  };
}

function organizationSummaryPipeline(match: Document): Document[] {
  return [
    { $match: match },
    {
      $lookup: {
        from: 'dialog_organization_members',
        localField: '_id',
        foreignField: 'organizationId',
        as: 'members',
      },
    },
    {
      $lookup: {
        from: 'dialog_whatsapp_accounts',
        localField: '_id',
        foreignField: 'organizationId',
        as: 'accounts',
      },
    },
    {
      $lookup: {
        from: 'dialog_templates',
        let: { orgId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$organizationId', '$$orgId'] },
              deletedAt: null,
            },
          },
          {
            $lookup: {
              from: 'dialog_whatsapp_accounts',
              localField: 'whatsAppAccountId',
              foreignField: '_id',
              as: 'account',
            },
          },
          {
            $match: {
              $or: [
                { whatsAppAccountId: null },
                { 'account.status': { $ne: 'DISCONNECTED' } },
              ],
            },
          },
        ],
        as: 'templates',
      },
    },
    {
      $addFields: {
        memberCount: { $size: '$members' },
        whatsAppAccountCount: { $size: '$accounts' },
        templateCount: { $size: '$templates' },
      },
    },
    { $project: { members: 0, accounts: 0, templates: 0 } },
  ];
}

export async function listOrganizationsForPlatform(input: {
  page: number;
  limit: number;
  search?: string;
}): Promise<{ items: OrganizationSummaryDto[]; total: number }> {
  const match: Document = input.search
    ? {
        $or: [
          { name: { $regex: escapeRegex(input.search), $options: 'i' } },
          { slug: { $regex: escapeRegex(input.search), $options: 'i' } },
        ],
      }
    : {};
  const collection = getCollection<OrganizationDocument>('dialog_organizations');
  const [rows, total] = await Promise.all([
    collection
      .aggregate<OrganizationDocument>([
        ...organizationSummaryPipeline(match),
        { $sort: { createdAt: -1 } },
        { $skip: (input.page - 1) * input.limit },
        { $limit: input.limit },
      ])
      .toArray(),
    collection.countDocuments(match),
  ]);
  return { items: rows.map(toSummaryDto), total };
}

export async function findOrganizationDetailForPlatform(
  organizationId: string,
): Promise<OrganizationDetailDto | null> {
  const rows = await getCollection<OrganizationDocument>('dialog_organizations')
    .aggregate<OrganizationDocument & { activeAccountStatuses: string[]; creator?: { firstName: string; lastName: string } }>([
      ...organizationSummaryPipeline({ _id: organizationId }),
      {
        $lookup: {
          from: 'dialog_whatsapp_accounts',
          let: { orgId: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$organizationId', '$$orgId'] } } },
            { $project: { status: 1 } },
            { $limit: 20 },
          ],
          as: 'accountsForStatus',
        },
      },
      {
        $lookup: {
          from: 'dialog_users',
          localField: 'createdById',
          foreignField: '_id',
          as: 'creator',
        },
      },
      {
        $addFields: {
          activeAccountStatuses: '$accountsForStatus.status',
          creator: { $arrayElemAt: ['$creator', 0] },
        },
      },
      { $project: { accountsForStatus: 0 } },
    ])
    .toArray();
  const row = rows[0];
  if (!row) return null;
  const createdByName = row.creator
    ? `${row.creator.firstName} ${row.creator.lastName}`.trim()
    : null;
  return {
    ...toSummaryDto(row),
    hasActiveWhatsAppAccount: row.activeAccountStatuses.includes('ACTIVE'),
    createdByName: createdByName || null,
  };
}

export async function setOrganizationActiveStatus(
  organizationId: string,
  isActive: boolean,
): Promise<OrganizationSummaryDto | null> {
  return updateOrganizationForPlatform(organizationId, { isActive });
}

export async function updateOrganizationForPlatform(
  organizationId: string,
  input: { name?: string; isActive?: boolean },
): Promise<OrganizationSummaryDto | null> {
  const organizations = getCollection<OrganizationDocument>('dialog_organizations');
  const existing = await organizations.findOne({ _id: organizationId }, { projection: { _id: 1 } });
  if (!existing) return null;
  const set: Document = { updatedAt: new Date() };
  if (input.name !== undefined) {
    set.name = input.name;
    set.slug = await generateUniqueOrganizationSlug(input.name, { excludeOrganizationId: organizationId });
  }
  if (input.isActive !== undefined) set.isActive = input.isActive;
  try {
    await organizations.updateOne({ _id: organizationId }, { $set: set });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ConflictError('An organization with this slug already exists', 'ORGANIZATION_SLUG_EXISTS');
    }
    throw error;
  }
  const row = await organizations.aggregate<OrganizationDocument>(
    organizationSummaryPipeline({ _id: organizationId }),
  ).next();
  return row ? toSummaryDto(row) : null;
}

type WhatsAppAccountDocument = Document & {
  _id: string;
  organizationId: string;
  metaWabaId: string;
  name: string | null;
  status: 'ACTIVE' | 'ERROR' | 'DISCONNECTED';
  lastSyncedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  phoneNumberCount?: number;
};

function toPlatformWhatsAppAccountDto(row: WhatsAppAccountDocument): PlatformWhatsAppAccountDto {
  return {
    id: row._id,
    organizationId: row.organizationId,
    metaWabaId: row.metaWabaId,
    name: row.name,
    status: row.status,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    lastError: row.lastError,
    phoneNumberCount: row.phoneNumberCount ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function loadAccountDto(row: WhatsAppAccountDocument): Promise<PlatformWhatsAppAccountDto> {
  const count = await getCollection('dialog_phone_numbers').countDocuments({ whatsAppAccountId: row._id });
  return toPlatformWhatsAppAccountDto({ ...row, phoneNumberCount: count });
}

export async function listWhatsAppAccountsForPlatform(
  organizationId: string,
): Promise<PlatformWhatsAppAccountDto[] | null> {
  const organization = await getCollection('dialog_organizations').findOne(
    { _id: organizationId },
    { projection: { _id: 1 } },
  );
  if (!organization) return null;
  const rows = await getCollection<WhatsAppAccountDocument>('dialog_whatsapp_accounts')
    .aggregate<WhatsAppAccountDocument & { phoneNumberCount: number }>([
      { $match: { organizationId } },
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
  return rows.map(toPlatformWhatsAppAccountDto);
}

export async function updateWhatsAppAccountNameForPlatform(input: {
  organizationId: string;
  accountId: string;
  name: string;
  updatedById: string;
}): Promise<PlatformWhatsAppAccountDto | null> {
  const row = await getCollection<WhatsAppAccountDocument>('dialog_whatsapp_accounts').findOneAndUpdate(
    { _id: input.accountId, organizationId: input.organizationId },
    { $set: { name: input.name, updatedById: input.updatedById, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  return row ? loadAccountDto(row) : null;
}

export async function forceDeleteWhatsAppAccountForPlatform(input: {
  organizationId: string;
  accountId: string;
}): Promise<boolean> {
  const account = await getCollection<WhatsAppAccountDocument>('dialog_whatsapp_accounts').findOne(
    { _id: input.accountId, organizationId: input.organizationId },
    { projection: { _id: 1 } },
  );
  if (!account) return false;
  await withMongoTransaction(async (session) => {
    const phones = await getCollection<Document & { _id: string }>('dialog_phone_numbers')
      .find({ whatsAppAccountId: input.accountId }, { projection: { _id: 1 }, session })
      .toArray();
    const phoneIds = phones.map((phone) => phone._id);
    if (phoneIds.length) {
      await getCollection('dialog_messages').deleteMany(
        { organizationId: input.organizationId, phoneNumberId: { $in: phoneIds } },
        { session },
      );
      await getCollection('dialog_phone_numbers').deleteMany(
        { whatsAppAccountId: input.accountId },
        { session },
      );
    }
    await getCollection('dialog_whatsapp_accounts').deleteOne(
      { _id: input.accountId, organizationId: input.organizationId },
      { session },
    );
  });
  return true;
}

type PhoneDocument = Document & {
  _id: string;
  whatsAppAccountId: string;
  metaPhoneNumberId: string;
  displayNumber: string;
  verifiedName: string | null;
  qualityRating: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';
  messagingTier: string | null;
  status: 'ACTIVE' | 'PENDING' | 'RESTRICTED' | 'INACTIVE';
  isDefault: boolean;
  lastHealthCheckAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function toPlatformPhoneNumberDto(row: PhoneDocument): PlatformPhoneNumberDto {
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

export async function findWhatsAppAccountDetailForPlatform(input: {
  organizationId: string;
  accountId: string;
}): Promise<{ account: PlatformWhatsAppAccountDto; phoneNumbers: PlatformPhoneNumberDto[] } | null> {
  const account = await getCollection<WhatsAppAccountDocument>('dialog_whatsapp_accounts').findOne({
    _id: input.accountId,
    organizationId: input.organizationId,
  });
  if (!account) return null;
  const phones = await getCollection<PhoneDocument>('dialog_phone_numbers')
    .find({ whatsAppAccountId: input.accountId })
    .sort({ isDefault: -1, createdAt: 1 })
    .toArray();
  return {
    account: await loadAccountDto(account),
    phoneNumbers: phones.map(toPlatformPhoneNumberDto),
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function isDuplicateKeyErrorForField(error: unknown, field: string): boolean {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    error.code !== 11000 ||
    !('keyPattern' in error)
  ) {
    return false;
  }
  const { keyPattern } = error;
  return typeof keyPattern === 'object' && keyPattern !== null && field in keyPattern;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
