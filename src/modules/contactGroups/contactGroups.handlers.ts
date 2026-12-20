import type { Request, Response } from 'express';
import { AppResponse } from '../../shared/responses/AppResponse';
import { ValidationError } from '../../shared/errors/AppError';
import { getValidated } from '../../middleware/validate';
import type { listContactGroupsQuerySchema, updateContactGroupSchema } from './contactGroups.schemas';
import type { z } from 'zod';
import {
  createContactGroup,
  deleteContactGroup,
  downloadContactGroupCsv,
  getContactGroup,
  listContactGroups,
  previewContactCsv,
  updateContactGroup,
} from './contactGroups.service';

function requireJwt(req: Request) {
  const auth = req.auth;
  if (!auth || auth.type !== 'jwt') throw new Error('JWT context missing after auth middleware');
  return { organizationId: auth.organizationId, userId: auth.userId };
}

export async function listContactGroupsHandler(req: Request, res: Response) {
  const { organizationId } = requireJwt(req);
  const query = getValidated<z.infer<typeof listContactGroupsQuerySchema>>(req, 'query');
  const result = await listContactGroups(organizationId, query);
  AppResponse.paginated(res, 'Contact groups retrieved', result.items, {
    page: result.page,
    limit: result.limit,
    total: result.total,
    totalPages: Math.max(1, Math.ceil(result.total / result.limit)),
  });
}

export async function previewContactGroupHandler(req: Request, res: Response) {
  if (!req.file) throw new ValidationError('CSV file is required');
  const result = previewContactCsv(req.file.buffer);
  AppResponse.success(res, 'CSV preview generated', {
    validCount: result.valid.length,
    invalidCount: result.invalidRows.length,
    contacts: result.valid.slice(0, 100),
    invalidRows: result.invalidRows.slice(0, 100),
    headers: result.headers,
  });
}

export async function createContactGroupHandler(req: Request, res: Response) {
  const { organizationId, userId } = requireJwt(req);
  if (!req.file) throw new ValidationError('CSV file is required');
  const name = String(req.body.name ?? '').trim();
  if (!name) throw new ValidationError('Group name is required');
  if (name.length > 120) throw new ValidationError('Group name must be 120 characters or fewer');
  const result = await createContactGroup({
    organizationId,
    uploadedById: userId,
    name,
    originalFilename: req.file.originalname,
    buffer: req.file.buffer,
  });
  AppResponse.created(res, 'Contact group created', result);
}

export async function getContactGroupHandler(req: Request, res: Response) {
  const { organizationId } = requireJwt(req);
  const result = await getContactGroup(organizationId, req.params.id, true);
  AppResponse.success(res, 'Contact group retrieved', result);
}

export async function updateContactGroupHandler(req: Request, res: Response) {
  const { organizationId } = requireJwt(req);
  const body = getValidated<z.infer<typeof updateContactGroupSchema>>(req, 'body');
  const result = await updateContactGroup(organizationId, req.params.id, body.name);
  AppResponse.updated(res, 'Contact group updated', result);
}

export async function deleteContactGroupHandler(req: Request, res: Response) {
  const { organizationId } = requireJwt(req);
  await deleteContactGroup(organizationId, req.params.id);
  AppResponse.success(res, 'Contact group deleted', { id: req.params.id });
}

export async function downloadContactGroupCsvHandler(req: Request, res: Response) {
  const { organizationId } = requireJwt(req);
  const result = await downloadContactGroupCsv(organizationId, req.params.id);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${result.originalFilename.replace(/["\r\n]/g, '_')}"`);
  res.send(result.buffer);
}
