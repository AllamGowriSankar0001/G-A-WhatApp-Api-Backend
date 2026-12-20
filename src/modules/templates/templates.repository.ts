import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { withMongoTransaction } from '../../infrastructure/mongodb/client';
import { NotFoundError } from '../../shared/errors/AppError';
import { listConnectedWhatsAppAccountIds } from '../whatsapp/whatsapp.repository';
import {
  languageLookupVariants,
  normalizeStoredTemplateLanguage,
  coerceMetaTemplateId,
} from './templateLanguage';
import {
  extractVariableSchema,
  mergeDialogMediaUrlsIntoSyncedComponents,
  parseTemplateComponents,
  resolveTemplatePreviewMediaUrlsForClient,
} from './templates.meta';
import type {
  MetaTemplateStatus,
  TemplateCategory,
  TemplateDetailDto,
  TemplateSummaryDto,
} from './templates.schemas';

type VersionDocument = Document & {
  _id: string;
  templateId: string;
  version: number;
  components: unknown;
  variableSchema: unknown;
  rejectionReason: string | null;
  submittedAt: Date | null;
  approvedAt: Date | null;
  createdAt: Date;
};

type TemplateDocument = Document & {
  _id: string;
  organizationId: string;
  whatsAppAccountId: string | null;
  metaTemplateName: string;
  metaTemplateId: string | null;
  category: TemplateCategory;
  language: string;
  metaStatus: MetaTemplateStatus;
  currentVersionId: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  currentVersion?: VersionDocument | null;
  createdBy?: { firstName: string; lastName: string } | null;
};

function formatCreatedByName(user: { firstName: string; lastName: string } | null | undefined): string | null {
  if (!user) return null;
  return `${user.firstName} ${user.lastName}`.trim() || null;
}

async function attachTemplateRelations(
  templates: TemplateDocument[],
): Promise<TemplateDocument[]> {
  if (!templates.length) return templates;
  const versionIds = templates.flatMap((template) => template.currentVersionId ? [template.currentVersionId] : []);
  const userIds = templates.flatMap((template) => template.createdById ? [template.createdById] : []);
  const [versions, users] = await Promise.all([
    versionIds.length
      ? getCollection<VersionDocument>('dialog_template_versions').find({ _id: { $in: versionIds } }).toArray()
      : Promise.resolve([] as VersionDocument[]),
    userIds.length
      ? getCollection<Document & { _id: string; firstName: string; lastName: string }>('dialog_users')
          .find({ _id: { $in: userIds } })
          .project({ firstName: 1, lastName: 1 })
          .toArray()
      : Promise.resolve([]),
  ]);
  const versionsById = new Map(versions.map((version) => [version._id, version]));
  const usersById = new Map(users.map((user) => [user._id, user]));
  return templates.map((template) => {
    const user = template.createdById ? usersById.get(template.createdById) : undefined;
    return {
      ...template,
      currentVersion: template.currentVersionId ? versionsById.get(template.currentVersionId) ?? null : null,
      createdBy: user ? { firstName: user.firstName, lastName: user.lastName } : null,
    };
  });
}

async function loadTemplate(filter: Document): Promise<TemplateDocument | null> {
  const template = await getCollection<TemplateDocument>('dialog_templates').findOne(filter);
  if (!template) return null;
  return (await attachTemplateRelations([template]))[0];
}

function toSummaryDto(row: TemplateDocument): TemplateSummaryDto {
  const rawPreview = row.currentVersion?.components
    ? parseTemplateComponents(row.currentVersion.components)
    : undefined;
  const preview = rawPreview
    ? resolveTemplatePreviewMediaUrlsForClient(row.organizationId, rawPreview)
    : undefined;
  return {
    id: row._id,
    organizationId: row.organizationId,
    metaTemplateName: row.metaTemplateName,
    metaTemplateId: row.metaTemplateId,
    category: row.category,
    language: row.language,
    metaStatus: row.metaStatus,
    currentVersion: row.currentVersion?.version ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(preview ? { preview } : {}),
    createdByName: formatCreatedByName(row.createdBy),
  };
}

function toDetailDto(row: TemplateDocument): TemplateDetailDto {
  return {
    ...toSummaryDto(row),
    currentVersionDetail: row.currentVersion
      ? {
          id: row.currentVersion._id,
          version: row.currentVersion.version,
          components: row.currentVersion.components,
          variableSchema: row.currentVersion.variableSchema,
          rejectionReason: row.currentVersion.rejectionReason,
          submittedAt: row.currentVersion.submittedAt?.toISOString() ?? null,
          approvedAt: row.currentVersion.approvedAt?.toISOString() ?? null,
          createdAt: row.currentVersion.createdAt.toISOString(),
        }
      : null,
  };
}

function connectedAccountFilter(ids: string[], accountId?: string): Document {
  if (accountId) return ids.includes(accountId) ? { whatsAppAccountId: accountId } : { _id: { $in: [] } };
  return { whatsAppAccountId: { $in: ids } };
}

export async function softDeleteTemplate(input: {
  organizationId: string;
  templateId: string;
  deletedById: string;
}): Promise<void> {
  await getCollection('dialog_templates').updateOne(
    { _id: input.templateId, organizationId: input.organizationId, deletedAt: null },
    { $set: { deletedAt: new Date(), deletedById: input.deletedById, updatedAt: new Date() } },
  );
}

export async function softDeleteTemplatesForWhatsAppAccount(input: {
  organizationId: string;
  whatsAppAccountId: string;
  deletedById: string;
}): Promise<void> {
  await getCollection('dialog_templates').updateMany(
    {
      organizationId: input.organizationId,
      whatsAppAccountId: input.whatsAppAccountId,
      deletedAt: null,
    },
    { $set: { deletedAt: new Date(), deletedById: input.deletedById, updatedAt: new Date() } },
  );
}

export async function findActiveTemplateForCreate(input: {
  organizationId: string;
  whatsAppAccountId: string;
  metaTemplateName: string;
  language: string;
}): Promise<{ id: string; whatsAppAccountId: string | null } | null> {
  const languageVariants = languageLookupVariants(input.language);
  const row = await getCollection<TemplateDocument>('dialog_templates').findOne(
    {
      organizationId: input.organizationId,
      metaTemplateName: input.metaTemplateName,
      deletedAt: null,
      $and: [
        { language: { $in: [normalizeStoredTemplateLanguage(input.language), ...languageVariants] } },
        { $or: [{ whatsAppAccountId: input.whatsAppAccountId }, { whatsAppAccountId: null }] },
      ],
    },
    { sort: { updatedAt: -1 }, projection: { _id: 1, whatsAppAccountId: 1 } },
  );
  return row ? { id: row._id, whatsAppAccountId: row.whatsAppAccountId } : null;
}

async function findTemplateForMetaUpsert(input: {
  organizationId: string;
  whatsAppAccountId?: string;
  metaTemplateId: string;
  metaTemplateName: string;
  language: string;
}): Promise<TemplateDocument | null> {
  const lookup: Document[] = [
    { metaTemplateId: coerceMetaTemplateId(input.metaTemplateId) ?? input.metaTemplateId },
    ...languageLookupVariants(input.language).map((language) => ({
      metaTemplateName: input.metaTemplateName,
      language,
    })),
  ];
  return loadTemplate({
    organizationId: input.organizationId,
    deletedAt: null,
    $and: [
      { $or: lookup },
      ...(input.whatsAppAccountId
        ? [{ $or: [{ whatsAppAccountId: input.whatsAppAccountId }, { whatsAppAccountId: null }] }]
        : []),
    ],
  });
}

export async function isTemplateReplaceableForCreate(
  organizationId: string,
  template: { id: string; whatsAppAccountId: string | null },
): Promise<boolean> {
  if (!template.whatsAppAccountId) return true;
  const account = await getCollection<Document & { status: string }>('dialog_whatsapp_accounts').findOne(
    { _id: template.whatsAppAccountId, organizationId },
    { projection: { status: 1 } },
  );
  return !account || account.status === 'DISCONNECTED';
}

export async function listTemplatesByOrganization(input: {
  organizationId: string;
  page: number;
  limit: number;
  metaStatus?: MetaTemplateStatus;
  category?: TemplateCategory;
  search?: string;
  whatsAppAccountId?: string;
}): Promise<{ items: TemplateSummaryDto[]; total: number }> {
  const connectedIds = await listConnectedWhatsAppAccountIds(input.organizationId);
  const filter: Document = {
    organizationId: input.organizationId,
    deletedAt: null,
    ...connectedAccountFilter(connectedIds, input.whatsAppAccountId),
  };
  if (input.metaStatus) filter.metaStatus = input.metaStatus;
  if (input.category) filter.category = input.category;
  if (input.search) filter.metaTemplateName = { $regex: escapeRegex(input.search), $options: 'i' };
  const collection = getCollection<TemplateDocument>('dialog_templates');
  const [rows, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ updatedAt: -1 })
      .skip((input.page - 1) * input.limit)
      .limit(input.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return {
    items: (await attachTemplateRelations(rows)).map(toSummaryDto),
    total,
  };
}

export type TemplateCopySourceRow = {
  id: string;
  metaTemplateName: string;
  metaTemplateId: string | null;
  language: string;
  category: TemplateCategory;
  components: unknown | null;
  variableSchema: unknown | null;
};

export async function listTemplatesForCopy(input: {
  organizationId: string;
  whatsAppAccountId: string;
  templateIds?: string[];
  limit?: number;
}): Promise<TemplateCopySourceRow[]> {
  const filter: Document = {
    organizationId: input.organizationId,
    whatsAppAccountId: input.whatsAppAccountId,
    deletedAt: null,
  };
  if (input.templateIds?.length) filter._id = { $in: input.templateIds };
  const rows = await getCollection<TemplateDocument>('dialog_templates')
    .find(filter)
    .sort({ updatedAt: -1 })
    .limit(Math.min(input.limit ?? 100, 100))
    .toArray();
  const templates = await attachTemplateRelations(rows);
  return templates.map((row) => ({
    id: row._id,
    metaTemplateName: row.metaTemplateName,
    metaTemplateId: row.metaTemplateId,
    language: row.language,
    category: row.category,
    components: row.currentVersion?.components ?? null,
    variableSchema: row.currentVersion?.variableSchema ?? null,
  }));
}

export async function findActiveNotificationRuleNamesByTemplateIds(
  organizationId: string,
  templateIds: string[],
): Promise<Map<string, string[]>> {
  if (!templateIds.length) return new Map();
  const rules = await getCollection<Document & { templateId: string; name: string }>(
    'dialog_notification_rules',
  )
    .find({ organizationId, templateId: { $in: templateIds }, deletedAt: null })
    .project({ templateId: 1, name: 1 })
    .toArray();
  const result = new Map<string, string[]>();
  for (const rule of rules) {
    const names = result.get(rule.templateId) ?? [];
    names.push(rule.name);
    result.set(rule.templateId, names);
  }
  return result;
}

export async function findTemplateById(
  organizationId: string,
  templateId: string,
): Promise<TemplateDetailDto | null> {
  const connectedIds = await listConnectedWhatsAppAccountIds(organizationId);
  const row = await loadTemplate({
    _id: templateId,
    organizationId,
    deletedAt: null,
    ...connectedAccountFilter(connectedIds),
  });
  return row ? toDetailDto(row) : null;
}

export async function requireTemplateById(organizationId: string, templateId: string): Promise<TemplateDetailDto> {
  const template = await findTemplateById(organizationId, templateId);
  if (!template) throw new NotFoundError('Template not found', 'TEMPLATE_NOT_FOUND');
  return template;
}

export async function templateVersionBelongsToTemplate(input: {
  organizationId: string;
  templateId: string;
  templateVersionId: string;
}): Promise<boolean> {
  const template = await getCollection('dialog_templates').findOne(
    { _id: input.templateId, organizationId: input.organizationId, deletedAt: null },
    { projection: { _id: 1 } },
  );
  if (!template) return false;
  return Boolean(await getCollection('dialog_template_versions').findOne(
    { _id: input.templateVersionId, templateId: input.templateId },
    { projection: { _id: 1 } },
  ));
}

export type TemplateVersionSendContext = {
  templateVersionId: string;
  metaTemplateName: string;
  language: string;
  components: unknown;
};

export async function resolveTemplateVersionForSend(input: {
  organizationId: string;
  templateId: string;
  templateVersionId?: string | null;
}): Promise<TemplateVersionSendContext | null> {
  const template = await getCollection<TemplateDocument>('dialog_templates').findOne({
    _id: input.templateId,
    organizationId: input.organizationId,
    deletedAt: null,
    metaStatus: 'APPROVED',
  });
  if (!template) return null;
  const versionId = input.templateVersionId ?? template.currentVersionId;
  if (!versionId) return null;
  const version = await getCollection<VersionDocument>('dialog_template_versions').findOne({
    _id: versionId,
    templateId: input.templateId,
  });
  if (!version) return null;
  return {
    templateVersionId: version._id,
    metaTemplateName: template.metaTemplateName,
    language: template.language,
    components: version.components,
  };
}

export type UpsertTemplateFromMetaInput = {
  organizationId: string;
  userId: string;
  whatsAppAccountId?: string;
  metaTemplateId: string;
  metaTemplateName: string;
  category: TemplateCategory;
  language: string;
  metaStatus: MetaTemplateStatus;
  components: unknown;
  variableSchema: unknown;
  rejectionReason: string | null;
  preserveExistingStatus?: boolean;
};

export type UpsertTemplateFromMetaResult = { action: 'created' | 'updated' | 'versioned' };

export async function upsertTemplateFromMeta(input: UpsertTemplateFromMetaInput): Promise<UpsertTemplateFromMetaResult> {
  const now = new Date();
  const language = normalizeStoredTemplateLanguage(input.language);
  const metaTemplateId = coerceMetaTemplateId(input.metaTemplateId) ?? input.metaTemplateId;
  const existing = await findTemplateForMetaUpsert({
    organizationId: input.organizationId,
    whatsAppAccountId: input.whatsAppAccountId,
    metaTemplateId,
    metaTemplateName: input.metaTemplateName,
    language,
  });
  const preserveStatus = Boolean(input.preserveExistingStatus && existing);
  const components = existing
    ? mergeDialogMediaUrlsIntoSyncedComponents(input.components, existing.currentVersion?.components)
    : input.components;

  if (!existing) {
    const templateId = randomUUID();
    const versionId = randomUUID();
    await withMongoTransaction(async (session) => {
      await getCollection('dialog_templates').insertOne(
        {
          _id: templateId,
          organizationId: input.organizationId,
          whatsAppAccountId: input.whatsAppAccountId ?? null,
          metaTemplateName: input.metaTemplateName,
          metaTemplateId,
          category: input.category,
          language,
          metaStatus: input.metaStatus,
          currentVersionId: versionId,
          createdById: input.userId,
          updatedById: input.userId,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        { session },
      );
      await getCollection('dialog_template_versions').insertOne(
        {
          _id: versionId,
          templateId,
          version: 1,
          components,
          variableSchema: input.variableSchema,
          rejectionReason: input.rejectionReason,
          submittedAt: input.metaStatus === 'PENDING' ? now : null,
          approvedAt: input.metaStatus === 'APPROVED' ? now : null,
          createdById: input.userId,
          createdAt: now,
        },
        { session },
      );
    });
    return { action: 'created' };
  }

  const changed = JSON.stringify(existing.currentVersion?.components) !== JSON.stringify(components);
  const templateUpdate: Document = {
    ...(input.whatsAppAccountId && !existing.whatsAppAccountId
      ? { whatsAppAccountId: input.whatsAppAccountId }
      : {}),
    metaTemplateId,
    metaTemplateName: input.metaTemplateName,
    category: input.category,
    language,
    updatedById: input.userId,
    updatedAt: now,
    ...(preserveStatus ? {} : { metaStatus: input.metaStatus }),
  };
  if (!changed) {
    await getCollection('dialog_templates').updateOne({ _id: existing._id }, { $set: templateUpdate });
    if (existing.currentVersion && !preserveStatus) {
      await getCollection('dialog_template_versions').updateOne(
        { _id: existing.currentVersion._id, templateId: existing._id },
        {
          $set: {
            ...(input.rejectionReason ? { rejectionReason: input.rejectionReason } : {}),
            ...(input.metaStatus === 'APPROVED' ? { approvedAt: now, rejectionReason: null } : {}),
          },
        },
      );
    }
    return { action: 'updated' };
  }

  const versionId = randomUUID();
  const nextVersion = (existing.currentVersion?.version ?? 0) + 1;
  await withMongoTransaction(async (session) => {
    await getCollection('dialog_template_versions').insertOne(
      {
        _id: versionId,
        templateId: existing._id,
        version: nextVersion,
        components,
        variableSchema: input.variableSchema,
        rejectionReason: preserveStatus ? null : input.rejectionReason,
        submittedAt: preserveStatus ? null : input.metaStatus === 'PENDING' ? now : null,
        approvedAt: preserveStatus ? null : input.metaStatus === 'APPROVED' ? now : null,
        createdById: input.userId,
        createdAt: now,
      },
      { session },
    );
    await getCollection('dialog_templates').updateOne(
      { _id: existing._id },
      { $set: { ...templateUpdate, currentVersionId: versionId } },
      { session },
    );
  });
  return { action: 'versioned' };
}

export async function updateTemplateStatusFromWebhook(input: {
  organizationId: string;
  whatsAppAccountId?: string;
  metaTemplateId?: string;
  metaTemplateName?: string;
  language?: string;
  metaStatus: MetaTemplateStatus;
  rejectionReason?: string | null;
  rawWebhookPayload?: object;
}): Promise<boolean> {
  const filters: Document[] = [];
  const metaTemplateId = input.metaTemplateId
    ? coerceMetaTemplateId(input.metaTemplateId) ?? input.metaTemplateId
    : undefined;
  if (metaTemplateId) filters.push({ metaTemplateId });
  if (input.metaTemplateName) {
    const variants = languageLookupVariants(input.language);
    filters.push(...(variants.length
      ? variants.map((language) => ({ metaTemplateName: input.metaTemplateName, language }))
      : [{ metaTemplateName: input.metaTemplateName }]));
  }
  if (!filters.length) return false;
  const row = await getCollection<TemplateDocument>('dialog_templates').findOne(
    {
      organizationId: input.organizationId,
      deletedAt: null,
      $and: [
        { $or: filters },
        ...(input.whatsAppAccountId
          ? [{ $or: [{ whatsAppAccountId: input.whatsAppAccountId }, { whatsAppAccountId: null }] }]
          : []),
      ],
    },
    { sort: { updatedAt: -1 }, projection: { _id: 1, currentVersionId: 1 } },
  );
  if (!row) return false;
  const now = new Date();
  await withMongoTransaction(async (session) => {
    await getCollection('dialog_templates').updateOne(
      { _id: row._id, organizationId: input.organizationId },
      {
        $set: {
          metaStatus: input.metaStatus,
          lastWebhookAt: now,
          updatedAt: now,
          ...(input.rawWebhookPayload ? { rawWebhookPayload: input.rawWebhookPayload } : {}),
          ...(metaTemplateId ? { metaTemplateId } : {}),
        },
      },
      { session },
    );
    if (!row.currentVersionId) return;
    await getCollection('dialog_template_versions').updateOne(
      { _id: row.currentVersionId, templateId: row._id },
      {
        $set: {
          ...(input.rejectionReason !== undefined ? { rejectionReason: input.rejectionReason } : {}),
          ...(input.metaStatus === 'APPROVED' ? { approvedAt: now, rejectionReason: null } : {}),
          ...(input.metaStatus === 'REJECTED' && input.rejectionReason
            ? { rejectionReason: input.rejectionReason }
            : {}),
        },
      },
      { session },
    );
  });
  return true;
}

export type ApprovedTemplateSendContext = {
  templateVersionId: string;
  metaTemplateName: string;
  language: string;
  variableSchema: unknown;
  components: unknown;
};

export async function findApprovedTemplateForSend(input: {
  organizationId: string;
  metaTemplateName: string;
  language: string;
  whatsAppAccountId?: string;
}): Promise<ApprovedTemplateSendContext | null> {
  const template = await getCollection<TemplateDocument>('dialog_templates').findOne(
    {
      organizationId: input.organizationId,
      metaTemplateName: input.metaTemplateName,
      language: input.language,
      deletedAt: null,
      metaStatus: 'APPROVED',
      ...(input.whatsAppAccountId ? { whatsAppAccountId: input.whatsAppAccountId } : {}),
    },
    { sort: { updatedAt: -1 } },
  );
  if (!template?.currentVersionId) return null;
  const version = await getCollection<VersionDocument>('dialog_template_versions').findOne({
    _id: template.currentVersionId,
    templateId: template._id,
  });
  if (!version) return null;
  return {
    templateVersionId: version._id,
    metaTemplateName: template.metaTemplateName,
    language: template.language,
    variableSchema: version.variableSchema,
    components: version.components,
  };
}

export async function findTemplateByName(
  organizationId: string,
  metaTemplateName: string,
  language: string,
): Promise<TemplateDetailDto | null> {
  const row = await loadTemplate({
    organizationId,
    metaTemplateName,
    language,
    deletedAt: null,
  });
  return row ? toDetailDto(row) : null;
}

export async function requireTemplateByName(
  organizationId: string,
  metaTemplateName: string,
  language: string,
  whatsAppAccountId?: string,
): Promise<TemplateDetailDto> {
  const variants = languageLookupVariants(language);
  const row = await loadTemplate({
    organizationId,
    metaTemplateName,
    deletedAt: null,
    language: { $in: variants },
    ...(whatsAppAccountId ? { whatsAppAccountId } : {}),
  });
  if (!row) throw new NotFoundError('Template not found', 'TEMPLATE_NOT_FOUND');
  return toDetailDto(row);
}

export async function updateTemplateVariableNames(input: {
  organizationId: string;
  templateId: string;
  userId: string;
  variableNames: string[];
}): Promise<TemplateDetailDto> {
  const template = await getCollection<TemplateDocument>('dialog_templates').findOne({
    _id: input.templateId,
    organizationId: input.organizationId,
    deletedAt: null,
  });
  if (!template?.currentVersionId) throw new NotFoundError('Template not found', 'TEMPLATE_NOT_FOUND');
  const version = await getCollection<VersionDocument>('dialog_template_versions').findOne({
    _id: template.currentVersionId,
    templateId: template._id,
  });
  if (!version) throw new NotFoundError('Template not found', 'TEMPLATE_NOT_FOUND');
  const variableSchema = extractVariableSchema(version.components, input.variableNames);
  await withMongoTransaction(async (session) => {
    await getCollection('dialog_template_versions').updateOne(
      { _id: version._id, templateId: template._id },
      { $set: { variableSchema } },
      { session },
    );
    await getCollection('dialog_templates').updateOne(
      { _id: template._id, organizationId: input.organizationId },
      { $set: { updatedById: input.userId, updatedAt: new Date() } },
      { session },
    );
  });
  return requireTemplateById(input.organizationId, input.templateId);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
