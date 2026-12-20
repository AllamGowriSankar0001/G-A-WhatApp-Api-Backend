import { validateEnv } from '../../config/env';
import { getCorsOrigins, isCorsConfigured } from '../../config/cors';
import {
  isMongoConfigured,
  pingMongo,
} from '../../infrastructure/mongodb/client';
import {
  isRedisConfigured,
  pingRedis,
} from '../../infrastructure/redis/client';
import { isEncryptionConfigured } from '../../infrastructure/encryption/fieldCrypto';
import type { DependencyStatus, HealthCheckDto, ReadinessCheckDto } from './health.types';

const SERVICE_VERSION = '0.1.0';

export function getLiveness(): HealthCheckDto {
  const env = validateEnv();
  return {
    service: 'trizendialog-backend',
    status: 'ok',
    timestamp: new Date().toISOString(),
    environment: env.NODE_ENV,
    version: SERVICE_VERSION,
  };
}

export async function getReadiness(): Promise<ReadinessCheckDto> {
  const mongodb = await checkMongoDB();
  const redis = await checkRedis();
  const queues = checkQueues(redis);

  const status = [mongodb, redis, queues].every((check) => check !== 'down')
    ? 'ready'
    : 'not_ready';

  return {
    service: 'trizendialog-backend',
    status,
    timestamp: new Date().toISOString(),
    checks: {
      mongodb,
      redis,
      queues,
    },
  };
}

export function getConfigSummary(): Record<string, boolean | string | number> {
  const corsOrigins = getCorsOrigins();
  return {
    mongodbConfigured: isMongoConfigured(),
    corsConfigured: isCorsConfigured(),
    corsOriginCount: corsOrigins.length,
    redisConfigured: isRedisConfigured(),
    encryptionConfigured: isEncryptionConfigured(),
  };
}
async function checkMongoDB(): Promise<DependencyStatus> {
  if (!isMongoConfigured()) {
    return 'not_configured';
  }
  return (await pingMongo()) ? 'up' : 'down';
}

async function checkRedis(): Promise<DependencyStatus> {
  if (!isRedisConfigured()) {
    return 'not_configured';
  }
  return (await pingRedis()) ? 'up' : 'down';
}

function checkQueues(redisStatus: DependencyStatus): DependencyStatus {
  if (redisStatus === 'not_configured') {
    return 'not_configured';
  }
  return redisStatus === 'up' ? 'up' : 'down';
}
