import { createApp } from './app';
import { getCorsOrigins } from './config/cors';
import { getMongoUri, validateEnv } from './config/env';
import logger from './infrastructure/logging/logger';
import { connectMongo, disconnectMongo } from './infrastructure/mongodb/client';
import { connectRedis, disconnectRedis } from './infrastructure/redis/client';
import { registerTemplateEventHandlers } from './modules/templates';
import { startWorkers, stopWorkers } from './workers';

async function startServer(): Promise<void> {
  const env = validateEnv();
  logger.info('Starting TrizenDialog backend', {
    nodeEnv: env.NODE_ENV,
    mongoConfigured: Boolean(getMongoUri()),
    corsOrigins: getCorsOrigins(),
  });

  registerTemplateEventHandlers();

  const mongoConnected = await connectMongo();
  let mongoRetryTimer: NodeJS.Timeout | undefined;
  if (getMongoUri() && !mongoConnected) {
    logger.warn('MongoDB configured but not reachable — readiness will report degraded');
    mongoRetryTimer = setInterval(() => {
      void connectMongo().then((connected) => {
        if (connected && mongoRetryTimer) {
          clearInterval(mongoRetryTimer);
          mongoRetryTimer = undefined;
        }
      });
    }, 10_000);
    mongoRetryTimer.unref();
  }

  const redisConnected = await connectRedis();
  if (env.REDIS_URL && !redisConnected) {
    logger.warn('Redis configured but not reachable — readiness will report degraded');
  }

  if (redisConnected) {
    startWorkers();
  }

  const app = createApp();
  const port = env.PORT;

  const server = app.listen(port, '0.0.0.0', () => {
    logger.info('TrizenDialog backend listening', {
      port,
      health: `http://localhost:${port}/api/v1/health`,
      readiness: `http://localhost:${port}/api/v1/health/ready`,
    });
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutdown signal received', { signal });
    if (mongoRetryTimer) {
      clearInterval(mongoRetryTimer);
    }
    server.close(async () => {
      await stopWorkers();
      await disconnectRedis();
      await disconnectMongo();
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

startServer().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown startup error';
  logger.error('Failed to start server', { message });
  process.exit(1);
});
