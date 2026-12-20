import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';

const HEADER = 'header_media_url';

async function main(): Promise<void> {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');
  const templates = getCollection('dialog_templates')
    .find({ metaTemplateName: { $regex: '^extrahand_' } })
    .sort({ metaTemplateName: 1 });

  for await (const template of templates) {
    const current = template.currentVersionId
      ? await getCollection('dialog_template_versions').findOne({
          _id: template.currentVersionId,
          templateId: template._id,
        })
      : null;
    const versions = await getCollection('dialog_template_versions')
      .find({ templateId: template._id })
      .sort({ version: -1 })
      .limit(5)
      .toArray();
    const currentJson = JSON.stringify(current?.components ?? '');
    const hasCurrent = currentJson.includes(HEADER);
    let hasOld = false;
    let oldUrl = '';

    for (const version of versions) {
      const versionJson = JSON.stringify(version.components);
      if (versionJson.includes(HEADER)) {
        hasOld = true;
        const match = versionJson.match(/header_media_url":"([^"]+)/);
        if (match?.[1]) {
          oldUrl = match[1];
        }
        break;
      }
    }

    const components = current?.components;
    const hasImageHeader =
      Array.isArray(components) &&
      components.some(
        (c) =>
          typeof c === 'object' &&
          c !== null &&
          (c as { type?: string }).type === 'HEADER' &&
          (c as { format?: string }).format === 'IMAGE',
      );

    if (hasImageHeader) {
      console.log(
        `${template.metaTemplateName} | current MinIO: ${hasCurrent} | older version MinIO: ${hasOld}`,
        oldUrl ? `| ${oldUrl.slice(0, 100)}` : '',
      );
    }
  }

  await disconnectMongo();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
