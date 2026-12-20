/**
 * Prints active Dialog organization id(s) for ExtraHand notification-service env.
 * Usage (from dialog-backend): npx tsx scripts/print-org-id.ts
 */
import 'dotenv/config';
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';

async function main() {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');
  const orgs = await getCollection('dialog_organizations')
    .find({ isActive: true }, { projection: { _id: 1, name: 1, slug: 1 } })
    .sort({ createdAt: 1 })
    .limit(10)
    .toArray();

  if (orgs.length === 0) {
    console.log('No active organizations found. Log into dialog-frontend and create/connect an org first.');
    return;
  }

  console.log('Active Dialog organizations:');
  for (const org of orgs) {
    console.log(`- ${org.name} (${org.slug})`);
    console.log(`  DIALOG_ORGANIZATION_ID=${org._id}`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
