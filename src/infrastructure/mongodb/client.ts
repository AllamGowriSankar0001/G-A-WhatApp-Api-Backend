import { ClientSession, Db, MongoClient } from 'mongodb';
import logger from '../logging/logger';
import { getMongoUri } from '../../config/env';
import { InternalServerError } from '../../shared/errors/AppError';

const GLOBAL_MONGO_KEY = Symbol.for('trizendialog.mongodb');

type MongoGlobalStore = typeof globalThis & {
  [GLOBAL_MONGO_KEY]?: MongoClient;
};

const globalStore = globalThis as MongoGlobalStore;
let connectPromise: Promise<boolean> | null = null;
let database: Db | null = null;

export function getDatabase(): Db | null {
  return database;
}

export function getMongoClient(): MongoClient | null {
  return globalStore[GLOBAL_MONGO_KEY] ?? null;
}

export async function withMongoTransaction<T>(
  operation: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const client = getMongoClient();
  if (!client) {
    throw new InternalServerError('Database not configured', 'DATABASE_NOT_CONFIGURED');
  }
  const session = client.startSession();
  let result!: T;
  try {
    await session.withTransaction(async () => {
      result = await operation(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

export function isMongoConfigured(): boolean {
  return Boolean(getMongoUri());
}

export async function connectMongo(): Promise<boolean> {
  if (connectPromise) {
    return connectPromise;
  }

  connectPromise = (async () => {
    const uri = getMongoUri();
    if (!uri) {
      connectPromise = null;
      return false;
    }

    try {
      const client = globalStore[GLOBAL_MONGO_KEY] ?? new MongoClient(uri);
      globalStore[GLOBAL_MONGO_KEY] = client;
      await client.connect();
      database = client.db();
      await database.command({ ping: 1 });
      await ensureIndexes(database);
      logger.info('MongoDB connected');
      return true;
    } catch (error) {
      database = null;
      connectPromise = null;
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error('MongoDB connection failed', { message });
      return false;
    }
  })();

  return connectPromise;
}

export async function disconnectMongo(): Promise<void> {
  connectPromise = null;
  database = null;
  const client = globalStore[GLOBAL_MONGO_KEY];
  if (client) {
    try {
      await client.close();
      logger.info('MongoDB disconnected');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error('MongoDB disconnect error', { message });
    }
  }
  delete globalStore[GLOBAL_MONGO_KEY];
}

export async function pingMongo(): Promise<boolean> {
  try {
    if (!database) {
      return connectMongo();
    }
    await database.command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export function resetMongoForTests(): void {
  connectPromise = null;
  database = null;
  delete globalStore[GLOBAL_MONGO_KEY];
}

async function ensureIndexes(db: Db): Promise<void> {
  const indexes: Array<[string, Record<string, 1 | -1>, boolean?]> = [
    ['dialog_organizations', { isActive: 1 }],
    ['dialog_organizations', { createdById: 1 }],
    ['dialog_organizations', { slug: 1 }, true],
    ['dialog_users', { isActive: 1 }],
    ['dialog_users', { isPlatformAdmin: 1 }],
    ['dialog_users', { email: 1 }, true],
    ['dialog_organization_members', { organizationId: 1, userId: 1 }, true],
    ['dialog_organization_members', { userId: 1 }],
    ['dialog_api_keys', { organizationId: 1 }],
    ['dialog_api_keys', { keyPrefix: 1 }],
    ['dialog_api_keys', { revokedAt: 1 }],
    ['dialog_whatsapp_accounts', { organizationId: 1, metaWabaId: 1 }, true],
    ['dialog_whatsapp_accounts', { organizationId: 1, status: 1 }],
    ['dialog_phone_numbers', { metaPhoneNumberId: 1 }, true],
    ['dialog_phone_numbers', { whatsAppAccountId: 1, isDefault: 1 }],
    ['dialog_phone_numbers', { whatsAppAccountId: 1, status: 1 }],
    ['dialog_phone_numbers', { qualityRating: 1 }],
    ['dialog_templates', { organizationId: 1, metaTemplateName: 1, language: 1 }],
    ['dialog_templates', { organizationId: 1, metaStatus: 1 }],
    ['dialog_templates', { organizationId: 1, deletedAt: 1 }],
    ['dialog_templates', { whatsAppAccountId: 1 }],
    ['dialog_template_versions', { templateId: 1, version: 1 }, true],
    ['dialog_template_versions', { templateId: 1, createdAt: -1 }],
    ['dialog_notification_rules', { organizationId: 1, eventKey: 1 }, true],
    ['dialog_notification_rules', { organizationId: 1, enabled: 1 }],
    ['dialog_notification_rules', { organizationId: 1, deletedAt: 1 }],
    ['dialog_event_ingests', { organizationId: 1, idempotencyKey: 1 }, true],
    ['dialog_event_ingests', { organizationId: 1, createdAt: -1 }],
    ['dialog_event_ingests', { correlationId: 1 }],
    ['dialog_event_ingests', { eventKey: 1, status: 1 }],
    ['dialog_event_ingests', { status: 1, createdAt: 1 }],
    ['dialog_notification_executions', { organizationId: 1, createdAt: -1 }],
    ['dialog_notification_executions', { correlationId: 1 }],
    ['dialog_notification_executions', { eventIngestId: 1 }],
    ['dialog_notification_executions', { status: 1, createdAt: 1 }],
    ['dialog_messages', { organizationId: 1, createdAt: -1 }],
    ['dialog_messages', { organizationId: 1, recipientPhone: 1 }],
    ['dialog_messages', { organizationId: 1, status: 1, createdAt: -1 }],
    ['dialog_messages', { organizationId: 1, phoneNumberId: 1, recipientPhone: 1, createdAt: 1 }],
    ['dialog_messages', { correlationId: 1 }],
    ['dialog_messages', { metaConversationId: 1 }],
    ['dialog_campaigns', { organizationId: 1, createdAt: -1 }],
    ['dialog_campaign_recipients', { campaignId: 1, phone: 1 }, true],
    ['dialog_campaign_recipients', { campaignId: 1, status: 1 }],
    ['dialog_contact_groups', { organizationId: 1, createdAt: -1 }],
    ['dialog_contact_groups', { uploadedById: 1 }],
    ['dialog_contact_group_contacts', { groupId: 1, phone: 1 }, true],
    ['dialog_contact_group_contacts', { groupId: 1 }],
    ['dialog_campaign_contact_groups', { campaignId: 1, groupId: 1 }, true],
    ['dialog_campaign_contact_groups', { groupId: 1 }],
    ['dialog_conversations', { organizationId: 1, phoneNumberId: 1, contactPhone: 1 }, true],
    ['dialog_conversations', { organizationId: 1, lastMessageAt: -1 }],
    ['dialog_webhook_events', { status: 1, receivedAt: 1 }],
    ['dialog_webhook_events', { metaWabaId: 1, receivedAt: -1 }],
    ['dialog_webhook_events', { correlationId: 1 }],
    ['dialog_webhook_events', { organizationId: 1, receivedAt: -1 }],
    ['dialog_outbound_webhook_configs', { enabled: 1 }],
    ['dialog_outbound_webhook_configs', { organizationId: 1 }, true],
    ['dialog_virtual_number_inventory', { countryCode: 1, allocated: 1 }],
    ['dialog_virtual_number_inventory', { e164: 1 }, true],
    ['dialog_virtual_numbers', { organizationId: 1, e164: 1 }, true],
    ['dialog_virtual_numbers', { organizationId: 1, status: 1 }],
    ['dialog_organization_calling_settings', { organizationId: 1 }, true],
    ['dialog_call_contacts', { organizationId: 1, phoneE164: 1 }, true],
    ['dialog_call_contacts', { organizationId: 1, name: 1 }],
    ['dialog_call_records', { organizationId: 1, startedAt: -1 }],
    ['dialog_call_records', { organizationId: 1, status: 1, startedAt: -1 }],
    ['dialog_call_records', { contactId: 1, startedAt: -1 }],
    ['dialog_call_records', { providerCallId: 1 }],
    ['dialog_call_notifications', { organizationId: 1, createdAt: -1 }],
    ['dialog_masked_call_sessions', { organizationId: 1, createdAt: -1 }],
    ['dialog_masked_call_sessions', { providerSessionId: 1 }],
  ];

  for (const [collectionName, keys, unique] of indexes) {
    await db.collection(collectionName).createIndex(keys, unique ? { unique: true } : undefined);
  }

  await db.collection('dialog_templates').createIndex(
    { currentVersionId: 1 },
    { unique: true, partialFilterExpression: { currentVersionId: { $type: 'string' } } },
  );
  await db.collection('dialog_notification_executions').createIndex(
    { messageId: 1 },
    { unique: true, partialFilterExpression: { messageId: { $type: 'string' } } },
  );
  await db.collection('dialog_messages').createIndex(
    { metaMessageId: 1 },
    { unique: true, partialFilterExpression: { metaMessageId: { $type: 'string' } } },
  );
  await db.collection('dialog_webhook_events').createIndex(
    { metaEventId: 1 },
    { unique: true, partialFilterExpression: { metaEventId: { $type: 'string' } } },
  );
  await db.collection('dialog_virtual_numbers').createIndex(
    { inventoryId: 1 },
    { unique: true, partialFilterExpression: { inventoryId: { $type: 'string' } } },
  );
}
