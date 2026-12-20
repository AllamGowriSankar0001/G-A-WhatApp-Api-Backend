import 'dotenv/config';
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';
import { renderTemplateBodyTextFromComponents } from '../src/modules/messages/messages.meta';

async function main(): Promise<void> {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');
  const rows = getCollection('dialog_messages').find({
    type: 'TEMPLATE',
    bodyText: null,
    templateVersionId: { $ne: null },
  });
  let scanned = 0;
  let updated = 0;
  for await (const row of rows) {
    scanned += 1;
    const version = await getCollection<{ components: unknown }>('dialog_template_versions').findOne(
      { _id: row.templateVersionId },
      { projection: { components: 1 } },
    );
    const bodyText = renderTemplateBodyTextFromComponents(version?.components, row.components);
    if (!bodyText) continue;
    const result = await getCollection('dialog_messages').updateOne(
      { _id: row._id, bodyText: null },
      { $set: { bodyText, updatedAt: new Date() } },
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
