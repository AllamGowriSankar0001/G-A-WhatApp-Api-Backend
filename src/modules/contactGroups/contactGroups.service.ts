import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { withMongoTransaction } from '../../infrastructure/mongodb/client';
import { deleteCsvObject, downloadCsvObject, uploadCsvObject } from '../../infrastructure/storage/csvGroupStorage';
import { NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { parseContactCsv } from './csvParser';
import type { ContactGroupDto, ContactGroupContactDto, listContactGroupsQuerySchema } from './contactGroups.schemas';
import type { z } from 'zod';

type ContactGroupRow = Document & {
  _id: string;
  organizationId: string;
  uploadedById: string;
  name: string;
  originalFilename: string;
  bucket: string;
  objectKey: string;
  contactCount: number;
  invalidCount: number;
  createdAt: Date;
  updatedAt: Date;
  uploader?: { _id: string; firstName: string; lastName: string; email: string } | null;
};

function toDto(row: ContactGroupRow): ContactGroupDto {
  return {
    id: row._id,
    name: row.name,
    originalFilename: row.originalFilename,
    bucket: row.bucket,
    objectKey: row.objectKey,
    contactCount: row.contactCount,
    invalidCount: row.invalidCount,
    uploader: row.uploader
      ? {
          id: row.uploader._id,
          firstName: row.uploader.firstName,
          lastName: row.uploader.lastName,
          email: row.uploader.email,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type PreviewCsvResult = ReturnType<typeof parseContactCsv>;

export function previewContactCsv(buffer: Buffer): PreviewCsvResult {
  const result = parseContactCsv(buffer);
  if (result.valid.length === 0 && result.invalidRows.length > 0) {
    throw new ValidationError('No valid contacts found', {
      headers: result.headers,
      validCount: 0,
      invalidCount: result.invalidRows.length,
      invalidRows: result.invalidRows.slice(0, 100),
    });
  }
  return result;
}

async function attachUploader(row: ContactGroupRow): Promise<ContactGroupRow> {
  const uploader = await getCollection<Document & {
    _id: string;
    firstName: string;
    lastName: string;
    email: string;
  }>('dialog_users').findOne(
    { _id: row.uploadedById },
    { projection: { _id: 1, firstName: 1, lastName: 1, email: 1 } },
  );
  return { ...row, uploader };
}

export async function listContactGroups(
  organizationId: string,
  query: z.infer<typeof listContactGroupsQuerySchema>,
) {
  const filter: Document = { organizationId };
  if (query.search) filter.name = { $regex: escapeRegex(query.search), $options: 'i' };
  const groups = getCollection<ContactGroupRow>('dialog_contact_groups');
  const [rows, total] = await Promise.all([
    groups
      .find(filter)
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .toArray(),
    groups.countDocuments(filter),
  ]);
  const items = await Promise.all(rows.map(async (row) => toDto(await attachUploader(row))));
  return { items, total, page: query.page, limit: query.limit };
}

export async function getContactGroup(organizationId: string, groupId: string, includeContacts = false) {
  const row = await getCollection<ContactGroupRow>('dialog_contact_groups').findOne({
    _id: groupId,
    organizationId,
  });
  if (!row) throw new NotFoundError('Contact group not found', 'CONTACT_GROUP_NOT_FOUND');
  const group = await attachUploader(row);
  if (!includeContacts) return toDto(group);
  const contacts = await getCollection<Document & {
    _id: string;
    phone: string;
    name: string | null;
    variables: unknown;
  }>('dialog_contact_group_contacts')
    .find({ groupId })
    .sort({ phone: 1 })
    .toArray();
  return {
    ...toDto(group),
    contacts: contacts.map((contact): ContactGroupContactDto => ({
      id: contact._id,
      phone: contact.phone,
      name: contact.name,
      variables: contact.variables && typeof contact.variables === 'object' && !Array.isArray(contact.variables)
        ? contact.variables as Record<string, string>
        : null,
    })),
  };
}

export async function createContactGroup(input: {
  organizationId: string;
  uploadedById: string;
  name: string;
  originalFilename: string;
  buffer: Buffer;
}) {
  const parsed = previewContactCsv(input.buffer);
  const stored = await uploadCsvObject({
    organizationId: input.organizationId,
    uploadedById: input.uploadedById,
    fileName: input.originalFilename,
    buffer: input.buffer,
  });
  const now = new Date();
  const groupId = randomUUID();
  try {
    await withMongoTransaction(async (session) => {
      await getCollection('dialog_contact_groups').insertOne(
        {
          _id: groupId,
          organizationId: input.organizationId,
          uploadedById: input.uploadedById,
          name: input.name,
          originalFilename: input.originalFilename,
          bucket: stored.bucket,
          objectKey: stored.objectKey,
          contactCount: parsed.valid.length,
          invalidCount: parsed.invalidRows.length,
          createdAt: now,
          updatedAt: now,
        },
        { session },
      );
      if (parsed.valid.length) {
        await getCollection('dialog_contact_group_contacts').insertMany(
          parsed.valid.map((contact) => ({
            _id: randomUUID(),
            groupId,
            phone: contact.phone,
            name: contact.name,
            variables: contact.variables,
            createdAt: now,
          })),
          { session, ordered: true },
        );
      }
    });
    const row = await getCollection<ContactGroupRow>('dialog_contact_groups').findOne({ _id: groupId });
    if (!row) throw new Error('Contact group was not persisted');
    return {
      group: toDto(await attachUploader(row)),
      invalidRows: parsed.invalidRows.slice(0, 100),
      headers: parsed.headers,
    };
  } catch (error) {
    await deleteCsvObject(stored.bucket, stored.objectKey).catch(() => undefined);
    throw error;
  }
}

export async function updateContactGroup(organizationId: string, groupId: string, name: string) {
  const row = await getCollection<ContactGroupRow>('dialog_contact_groups').findOneAndUpdate(
    { _id: groupId, organizationId },
    { $set: { name, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!row) throw new NotFoundError('Contact group not found', 'CONTACT_GROUP_NOT_FOUND');
  return toDto(await attachUploader(row));
}

export async function deleteContactGroup(organizationId: string, groupId: string) {
  const group = await getCollection<ContactGroupRow>('dialog_contact_groups').findOne({
    _id: groupId,
    organizationId,
  });
  if (!group) throw new NotFoundError('Contact group not found', 'CONTACT_GROUP_NOT_FOUND');
  await withMongoTransaction(async (session) => {
    await getCollection('dialog_campaign_contact_groups').deleteMany({ groupId }, { session });
    await getCollection('dialog_contact_group_contacts').deleteMany({ groupId }, { session });
    await getCollection('dialog_contact_groups').deleteOne(
      { _id: groupId, organizationId },
      { session },
    );
  });
  await deleteCsvObject(group.bucket, group.objectKey).catch(() => undefined);
}

export async function downloadContactGroupCsv(organizationId: string, groupId: string) {
  const row = await getCollection<ContactGroupRow>('dialog_contact_groups').findOne(
    { _id: groupId, organizationId },
    { projection: { originalFilename: 1, bucket: 1, objectKey: 1 } },
  );
  if (!row) throw new NotFoundError('Contact group not found', 'CONTACT_GROUP_NOT_FOUND');
  const buffer = await downloadCsvObject(row.bucket, row.objectKey);
  return { buffer, originalFilename: row.originalFilename };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
