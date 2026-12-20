/**
 * Inspect WABA subscribed_apps after resubscribe.
 * Usage: npx ts-node --transpile-only scripts/checkWabaSubscriptions.ts
 */
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';
import { decryptField } from '../src/infrastructure/encryption/fieldCrypto';
import { validateEnv } from '../src/config/env';

async function main() {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');

  const env = validateEnv();
  const version = env.META_API_VERSION || 'v23.0';
  const accounts = getCollection('dialog_whatsapp_accounts').find(
    { status: 'ACTIVE' },
    { projection: { _id: 1, name: 1, metaWabaId: 1, accessTokenEnc: 1 } },
  );

  for await (const account of accounts) {
    const token = decryptField(account.accessTokenEnc);
    const url = `https://graph.facebook.com/${version}/${account.metaWabaId}/subscribed_apps`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await res.text();
    console.log('---');
    console.log('account', account.name, account.metaWabaId);
    console.log('http', res.status);
    console.log(body.slice(0, 800));
  }

  // Probe production webhook verify (GET challenge style won't work without params)
  const health = await fetch('https://wa-dialog-backend.backend.extrahand.in/api/v1/health');
  console.log('---');
  console.log('production health', health.status);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
