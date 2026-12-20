import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';

const PREVIEW_MAX_LENGTH = 120;

function buildPreview(bodyText: string | null, type: string, metaTemplateName: string | null): string | null {
  if (bodyText?.trim()) {
    const trimmed = bodyText.trim();
    return trimmed.length > PREVIEW_MAX_LENGTH ? `${trimmed.slice(0, PREVIEW_MAX_LENGTH)}…` : trimmed;
  }
  switch (type) {
    case 'IMAGE': return '📷 Photo';
    case 'VIDEO': return '🎥 Video';
    case 'DOCUMENT': return '📄 Document';
    case 'AUDIO': return '🎤 Audio';
    case 'INTERACTIVE': return '[Interactive message]';
    case 'TEMPLATE': return metaTemplateName ? `Template: ${metaTemplateName}` : 'Template message';
    default: return '[Message]';
  }
}

async function main(): Promise<void> {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');
  const groups = await getCollection('dialog_messages')
    .aggregate<{
      _id: { organizationId: string; phoneNumberId: string; recipientPhone: string };
      lastMessage: {
        createdAt: Date;
        direction: 'INBOUND' | 'OUTBOUND';
        type: string;
        bodyText: string | null;
        metaTemplateName: string | null;
      };
      lastInboundAt: Date | null;
    }>([
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: {
            organizationId: '$organizationId',
            phoneNumberId: '$phoneNumberId',
            recipientPhone: '$recipientPhone',
          },
          lastMessage: { $first: '$$ROOT' },
          lastInboundAt: {
            $max: {
              $cond: [{ $eq: ['$direction', 'INBOUND'] }, '$createdAt', null],
            },
          },
        },
      },
    ])
    .toArray();
  console.log(`Found ${groups.length} distinct conversation(s) to backfill`);
  const now = new Date();
  if (!groups.length) {
    console.log('Backfill complete — created 0, updated 0');
    return;
  }
  const result = await getCollection('dialog_conversations').bulkWrite(
    groups.map((group) => {
      const { organizationId, phoneNumberId, recipientPhone } = group._id;
      const latest = group.lastMessage;
      const preview = buildPreview(latest.bodyText, latest.type, latest.metaTemplateName);
      return {
        updateOne: {
          filter: { organizationId, phoneNumberId, contactPhone: recipientPhone },
          update: {
            $set: {
              lastMessageAt: latest.createdAt,
              lastMessagePreview: preview,
              lastMessageDirection: latest.direction,
              lastInboundAt: group.lastInboundAt,
              updatedAt: now,
            },
            $setOnInsert: {
              _id: randomUUID(),
              organizationId,
              phoneNumberId,
              contactPhone: recipientPhone,
              unreadCount: 0,
              createdAt: now,
            },
          },
          upsert: true,
        },
      };
    }),
    { ordered: false },
  );
  console.log(`Backfill complete — created ${result.upsertedCount}, updated ${result.modifiedCount}`);
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown backfill error';
    console.error('Backfill failed:', message);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
