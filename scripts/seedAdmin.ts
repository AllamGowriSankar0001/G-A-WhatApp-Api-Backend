import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { validateEnv } from '../src/config/env';
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';
import logger from '../src/infrastructure/logging/logger';

async function main(): Promise<void> {
  const env = validateEnv();
  const email = env.SEED_ADMIN_EMAIL?.toLowerCase();
  const password = env.SEED_ADMIN_PASSWORD;
  if (!email || !password) {
    logger.info('Skipping admin seed — SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are not configured');
    return;
  }
  if (!(await connectMongo())) {
    throw new Error('MongoDB is not available');
  }

  const now = new Date();
  const passwordHash = await bcrypt.hash(password, 12);
  const organizations = getCollection('dialog_organizations');
  const organization = await organizations.findOneAndUpdate(
    { slug: 'trizen' },
    {
      $set: { name: 'Trizen', isActive: true, updatedAt: now },
      $setOnInsert: { _id: randomUUID(), slug: 'trizen', createdAt: now },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!organization) {
    throw new Error('Failed to seed organization');
  }

  const users = getCollection('dialog_users');
  const user = await users.findOneAndUpdate(
    { email },
    {
      $set: { passwordHash, isActive: true, updatedAt: now },
      $setOnInsert: {
        _id: randomUUID(),
        email,
        firstName: 'Admin',
        lastName: 'User',
        isPlatformAdmin: false,
        createdAt: now,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!user) {
    throw new Error('Failed to seed administrator');
  }

  await getCollection('dialog_organization_members').updateOne(
    { organizationId: organization._id, userId: user._id },
    {
      $set: { role: 'ADMIN', updatedAt: now },
      $setOnInsert: { _id: randomUUID(), createdAt: now },
    },
    { upsert: true },
  );
  logger.info('Admin account bootstrap completed');
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Admin seed failed', { message });
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
