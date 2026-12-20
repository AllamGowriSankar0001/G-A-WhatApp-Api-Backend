import 'dotenv/config';
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';

const PREVIEW_MAX_LENGTH = 120;

async function main(): Promise<void> {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');
  const stale = getCollection('dialog_conversations').find({
    lastMessagePreview: { $regex: '^Template: ' },
  });
  let scanned = 0;
  let updated = 0;
  for await (const conversation of stale) {
    scanned += 1;
    const latest = await getCollection<{ bodyText?: string | null }>('dialog_messages').findOne(
      {
        organizationId: conversation.organizationId,
        phoneNumberId: conversation.phoneNumberId,
        recipientPhone: conversation.contactPhone,
        type: 'TEMPLATE',
        bodyText: { $ne: null },
      },
      { sort: { createdAt: -1 }, projection: { bodyText: 1 } },
    );
    if (!latest?.bodyText) continue;
    const trimmed = latest.bodyText.trim();
    const preview = trimmed.length > PREVIEW_MAX_LENGTH
      ? `${trimmed.slice(0, PREVIEW_MAX_LENGTH)}…`
      : trimmed;
    const result = await getCollection('dialog_conversations').updateOne(
      { _id: conversation._id },
      { $set: { lastMessagePreview: preview, updatedAt: new Date() } },
    );
    if (result.modifiedCount) updated += 1;
  }
  console.log(`Backfill complete — updated ${updated} of ${scanned}`);
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown backfill error';
    console.error('Backfill failed:', message);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
