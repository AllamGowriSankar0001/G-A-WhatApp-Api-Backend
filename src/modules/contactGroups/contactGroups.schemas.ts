import { z } from 'zod';

export const listContactGroupsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(80).optional(),
});

export const updateContactGroupSchema = z.object({
  name: z.string().trim().min(1).max(120),
});

export type ContactGroupDto = {
  id: string;
  name: string;
  originalFilename: string;
  bucket: string;
  objectKey: string;
  contactCount: number;
  invalidCount: number;
  uploader: { id: string; firstName: string; lastName: string; email: string } | null;
  createdAt: string;
  updatedAt: string;
};

export type ContactGroupContactDto = {
  id: string;
  phone: string;
  name: string | null;
  variables: Record<string, string> | null;
};
