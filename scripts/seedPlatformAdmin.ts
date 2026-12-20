import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { validateEnv } from '../src/config/env';
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';
import logger from '../src/infrastructure/logging/logger';

async function main(): Promise<void> {
  const env = validateEnv();
  const email = env.PLATFORM_ADMIN_EMAIL?.toLowerCase();
  const password = env.PLATFORM_ADMIN_PASSWORD;
  if (!email || !password) {
    logger.info('Skipping platform admin seed — bootstrap credentials are not configured');
    return;
  }
  if (!(await connectMongo())) {
    throw new Error('MongoDB is not available');
  }

  const now = new Date();
  await getCollection('dialog_users').updateOne(
    { email },
    {
      $set: { passwordHash: await bcrypt.hash(password, 12), isActive: true, isPlatformAdmin: true, updatedAt: now },
      $setOnInsert: {
        _id: randomUUID(),
        email,
        firstName: 'Platform',
        lastName: 'Admin',
        createdAt: now,
      },
    },
    { upsert: true },
  );
  logger.info('Platform administrator bootstrap completed');
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Platform admin seed failed', { message });
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
