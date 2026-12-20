import { Worker } from 'bullmq';
import type { MessageSendJobData } from '../../modules/messages/messages.schemas';
import { getQueueWorkerOptions, isQueueInfrastructureConfigured } from '../../infrastructure/queues/connection';
import { QUEUE_NAMES } from '../../infrastructure/queues/registry';
import logger from '../../infrastructure/logging/logger';
import { processMessageSendJob } from '../processors/messageSend.processor';

let messageSendWorker: Worker<MessageSendJobData> | null = null;

export function startMessageSendWorker(): void {
  if (!isQueueInfrastructureConfigured() || messageSendWorker) {
    return;
  }

  messageSendWorker = new Worker<MessageSendJobData>(
    QUEUE_NAMES.MESSAGE_SEND,
    async (job) => processMessageSendJob(job),
    {
      ...getQueueWorkerOptions(),
      concurrency: 2,
    },
  );

  messageSendWorker.on('failed', (job, error) => {
    logger.error('Message send job failed', {
      jobId: job?.id,
      messageId: job?.data.messageId,
      message: error.message,
    });
  });
  messageSendWorker.on('active', (job) => {
    logger.info('Message send job started', {
      jobId: job.id,
      messageId: job.data.messageId,
      correlationId: job.data.correlationId,
    });
  });
  messageSendWorker.on('completed', (job) => {
    logger.info('Message send job completed', {
      jobId: job.id,
      messageId: job.data.messageId,
    });
  });
  messageSendWorker.on('error', (error) => {
    logger.error('Message send worker error', { message: error.message });
  });

  logger.info('Message send worker started');
}

export async function stopMessageSendWorker(): Promise<void> {
  if (!messageSendWorker) {
    return;
  }

  await messageSendWorker.close();
  messageSendWorker = null;
  logger.info('Message send worker stopped');
}
