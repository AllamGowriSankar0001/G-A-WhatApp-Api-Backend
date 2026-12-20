import { z } from 'zod';
import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4010),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),

  MONGODB_URI: z.string().url().optional(),
  RUN_MONGODB_INTEGRATION_TESTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  REDIS_URL: z.string().min(1).optional(),
  /**
   * BullMQ key prefix — REQUIRED for local/dev when REDIS_URL points at a shared
   * Redis also used by deployed dialog-backend. Without isolation, remote workers
   * steal jobs and send body-only templates (Meta #132012).
   */
  BULLMQ_PREFIX: z.string().min(1).optional(),

  JWT_SECRET: z.string().min(16).optional(),
  JWT_EXPIRES_IN: z.string().default('7d'),
  ENCRYPTION_KEY: z.string().min(32).optional(),
  SERVICE_AUTH_TOKEN: z.string().min(1).optional(),

  SEED_ADMIN_EMAIL: z.string().email().optional(),
  SEED_ADMIN_PASSWORD: z.string().min(8).optional(),
  PLATFORM_ADMIN_EMAIL: z.string().email().optional(),
  PLATFORM_ADMIN_PASSWORD: z.string().min(8).optional(),
  DIALOG_ORGANIZATION_ID: z.string().uuid().optional(),

  CORS_ORIGIN: z.string().optional(),

  /** Public URL of the TrizenDialog console — optional alias; merged into CORS allowlist when set. */
  FRONTEND_URL: z.string().url().optional(),

  META_API_VERSION: z.string().default('v23.0'),
  META_APP_ID: z.string().min(1).optional(),
  META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
  /**
   * Public HTTPS webhook URL Meta should call for message status updates.
   * When set with META_WEBHOOK_VERIFY_TOKEN, WABA subscribe uses override_callback_uri
   * so statuses are not lost if the Meta App Dashboard callback is wrong/stale.
   */
  META_WEBHOOK_CALLBACK_URL: z.string().url().optional(),

  /** mock until a white-label telecom adapter is configured. Never exposed to customers. */
  TELEPHONY_PROVIDER: z.enum(['mock']).default('mock'),
  TELEPHONY_WEBHOOK_SECRET: z.string().min(8).optional(),

  /** MinIO / S3-compatible storage for template header media previews */
  MINIO_ENDPOINT: z.string().url().optional(),
  MINIO_ACCESS_KEY: z.string().min(1).optional(),
  MINIO_SECRET_KEY: z.string().min(1).optional(),
  MINIO_BUCKET: z.string().min(1).optional(),
  /** Public base URL for browser access, e.g. https://dialog-minio-api.backend.extrahand.in/template-media */
  MINIO_PUBLIC_BASE_URL: z.string().url().optional(),
  MINIO_REGION: z.string().min(1).default('us-east-1'),
  MINIO_CSV_ENDPOINT: z.string().url().optional(),
  MINIO_CSV_ACCESS_KEY: z.string().min(1).optional(),
  MINIO_CSV_SECRET_KEY: z.string().min(1).optional(),
  MINIO_CSV_BUCKET: z.string().min(1).optional(),
  MINIO_CSV_REGION: z.string().min(1).optional(),

  WHATSAPP_SEND_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(80),
  WHATSAPP_SEND_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(100).default(1000),
})
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production' && !data.MONGODB_URI) {
      ctx.addIssue({
        code: 'custom',
        message: 'MONGODB_URI is required in production',
        path: ['MONGODB_URI'],
      });
    }

    const hasCors =
      Boolean(data.CORS_ORIGIN?.trim()) || Boolean(data.FRONTEND_URL?.trim());

    if (data.NODE_ENV === 'production' && !hasCors) {
      ctx.addIssue({
        code: 'custom',
        message:
          'CORS_ORIGIN or FRONTEND_URL is required in production (frontend origin for browser API access)',
        path: ['CORS_ORIGIN'],
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

let cachedEnv: Env | null = null;

export function validateEnv(): Env {
  if (cachedEnv) {
    return cachedEnv;
  }

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Environment validation failed: ${message}`);
  }

  cachedEnv = parsed.data;
  return cachedEnv;
}

export function getMongoUri(env: Env = validateEnv()): string | undefined {
  return env.MONGODB_URI;
}

export function resetEnvCacheForTests(): void {
  cachedEnv = null;
}
