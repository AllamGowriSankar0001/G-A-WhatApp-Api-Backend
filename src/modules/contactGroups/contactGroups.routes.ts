import { Router } from 'express';
import { asyncHandler } from '../../middleware/errorHandler';
import { jwtAuth } from '../../middleware/jwtAuth';
import { requireMessagesWrite } from '../../middleware/requireMessagesWrite';
import { validate } from '../../middleware/validate';
import { contactGroupUploadMiddleware } from './contactGroups.middleware';
import { listContactGroupsQuerySchema, updateContactGroupSchema } from './contactGroups.schemas';
import {
  createContactGroupHandler,
  deleteContactGroupHandler,
  downloadContactGroupCsvHandler,
  getContactGroupHandler,
  listContactGroupsHandler,
  previewContactGroupHandler,
  updateContactGroupHandler,
} from './contactGroups.handlers';

export function createContactGroupsRouter(): Router {
  const router = Router();
  router.use(jwtAuth);

  router.get('/', validate(listContactGroupsQuerySchema, 'query'), asyncHandler(listContactGroupsHandler));
  router.post('/preview', requireMessagesWrite, contactGroupUploadMiddleware, asyncHandler(previewContactGroupHandler));
  router.post('/', requireMessagesWrite, contactGroupUploadMiddleware, asyncHandler(createContactGroupHandler));
  router.get('/:id', asyncHandler(getContactGroupHandler));
  router.get('/:id/download', asyncHandler(downloadContactGroupCsvHandler));
  router.patch('/:id', requireMessagesWrite, validate(updateContactGroupSchema), asyncHandler(updateContactGroupHandler));
  router.delete('/:id', requireMessagesWrite, asyncHandler(deleteContactGroupHandler));
  return router;
}
