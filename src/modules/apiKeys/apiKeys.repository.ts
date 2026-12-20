import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { NotFoundError } from '../../shared/errors/AppError';
import type { ApiKeySummaryDto } from './apiKeys.schemas';

type ApiKeyRow = Document & {
  _id: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  organizationId: string;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
};

function toSummaryDto(row: ApiKeyRow): ApiKeySummaryDto {
  return {
    id: row._id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: row.scopes,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function insertApiKey(input: {
  organizationId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  createdById: string;
  expiresAt?: Date;
}): Promise<ApiKeySummaryDto> {
  const now = new Date();
  const row: ApiKeyRow = {
    _id: randomUUID(),
    ...input,
    expiresAt: input.expiresAt ?? null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  await getCollection<ApiKeyRow>('dialog_api_keys').insertOne(row);
  return toSummaryDto(row);
}

export async function listApiKeysByOrganization(organizationId: string): Promise<ApiKeySummaryDto[]> {
  const rows = await getCollection<ApiKeyRow>('dialog_api_keys')
    .find({ organizationId })
    .sort({ createdAt: -1 })
    .toArray();
  return rows.map(toSummaryDto);
}

export async function findActiveApiKeysByPrefix(keyPrefix: string): Promise<ApiKeyRow[]> {
  const now = new Date();
  return getCollection<ApiKeyRow>('dialog_api_keys')
    .find({
      keyPrefix,
      revokedAt: null,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    })
    .toArray();
}

export async function touchApiKeyLastUsed(apiKeyId: string): Promise<void> {
  await getCollection<ApiKeyRow>('dialog_api_keys').updateOne(
    { _id: apiKeyId },
    { $set: { lastUsedAt: new Date(), updatedAt: new Date() } },
  );
}

export async function revokeApiKey(input: {
  apiKeyId: string;
  organizationId: string;
  revokedById: string;
}): Promise<ApiKeySummaryDto> {
  const now = new Date();
  const row = await getCollection<ApiKeyRow>('dialog_api_keys').findOneAndUpdate(
    { _id: input.apiKeyId, organizationId: input.organizationId, revokedAt: null },
    { $set: { revokedAt: now, revokedById: input.revokedById, updatedAt: now } },
    { returnDocument: 'after' },
  );
  if (!row) {
    throw new NotFoundError('API key not found', 'API_KEY_NOT_FOUND');
  }
  return toSummaryDto(row);
}
