import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { validateEnv } from '../../config/env';

let client: S3Client | null = null;
let bucketEnsured = false;

function getBucket(): string {
  const env = validateEnv();
  return env.MINIO_CSV_BUCKET || 'dialog-csv-uploads';
}

function isConfigured(): boolean {
  const env = validateEnv();
  const endpoint = env.MINIO_CSV_ENDPOINT || env.MINIO_ENDPOINT;
  const accessKey = env.MINIO_CSV_ACCESS_KEY || env.MINIO_ACCESS_KEY;
  const secretKey = env.MINIO_CSV_SECRET_KEY || env.MINIO_SECRET_KEY;
  return Boolean(endpoint && accessKey && secretKey);
}

function getClient(): S3Client {
  const env = validateEnv();
  if (!isConfigured()) throw new Error('MinIO CSV storage is not configured');
  if (!client) {
    client = new S3Client({
      endpoint: env.MINIO_CSV_ENDPOINT || env.MINIO_ENDPOINT,
      region: env.MINIO_CSV_REGION || env.MINIO_REGION,
      credentials: {
        accessKeyId: env.MINIO_CSV_ACCESS_KEY || env.MINIO_ACCESS_KEY!,
        secretAccessKey: env.MINIO_CSV_SECRET_KEY || env.MINIO_SECRET_KEY!,
      },
      forcePathStyle: true,
    });
  }
  return client;
}

async function ensureBucket(): Promise<void> {
  if (bucketEnsured) return;
  const bucket = getBucket();
  const s3 = getClient();
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  }
  bucketEnsured = true;
}

function sanitizeFilename(filename: string): string {
  return filename
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'contacts.csv';
}

export async function uploadCsvObject(input: {
  organizationId: string;
  uploadedById: string;
  fileName: string;
  buffer: Buffer;
}): Promise<{ bucket: string; objectKey: string }> {
  await ensureBucket();
  const bucket = getBucket();
  const objectKey = `${input.organizationId}/contact-groups/${input.uploadedById}/${randomUUID()}-${sanitizeFilename(input.fileName)}`;
  await getClient().send(new PutObjectCommand({
    Bucket: bucket,
    Key: objectKey,
    Body: input.buffer,
    ContentType: 'text/csv',
    ContentLength: input.buffer.byteLength,
  }));
  return { bucket, objectKey };
}

export async function deleteCsvObject(bucket: string, objectKey: string): Promise<void> {
  await getClient().send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey }));
}

export async function downloadCsvObject(bucket: string, objectKey: string): Promise<Buffer> {
  const response = await getClient().send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }));
  if (!response.Body) throw new Error('CSV object has no content');
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.Body as AsyncIterable<Uint8Array>) chunks.push(chunk);
  return Buffer.concat(chunks);
}
