import { NextFunction, Request, Response, Router } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../shared/errors/AppError';
import { asyncHandler } from '../../middleware/errorHandler';
import { apiKeyOrJwtAuth } from '../../middleware/apiKeyOrJwtAuth';
import { jwtAuth } from '../../middleware/jwtAuth';
import { requireManagerOrAdmin } from '../../middleware/requireRole';
import { validate } from '../../middleware/validate';
import { listTemplatesQuerySchema, syncTemplatesSchema, copyTemplatesSchema, deleteTemplatesSchema, createTemplateSchema, updateTemplateSchema, updateTemplateVariableNamesSchema } from './templates.schemas';
import {
  copyTemplatesHandler,
  createTemplateHandler,
  deleteTemplatesHandler,
  getTemplateHandler,
  listTemplatesHandler,
  syncTemplatesHandler,
  updateTemplateHandler,
  updateTemplateVariableNamesHandler,
} from './templates.handlers';

function requireTemplatesRead(req: Request, _res: Response, next: NextFunction): void {
  const auth = req.auth;
  if (!auth) {
    next(new UnauthorizedError('Authentication required'));
    return;
  }
  if (
    auth.type === 'apiKey' &&
    !auth.scopes.includes('templates:read') &&
    !auth.scopes.includes('messages:write')
  ) {
    next(
      new ForbiddenError(
        'Missing required scope: templates:read or messages:write',
        'INSUFFICIENT_SCOPE',
      ),
    );
    return;
  }
  next();
}

export function createTemplatesRouter(): Router {
  const router = Router();

  router.get(
    '/',
    apiKeyOrJwtAuth,
    requireTemplatesRead,
    validate(listTemplatesQuerySchema, 'query'),
    asyncHandler(listTemplatesHandler),
  );
  router.get('/:id', apiKeyOrJwtAuth, requireTemplatesRead, asyncHandler(getTemplateHandler));

  router.use(jwtAuth);

  router.post(
    '/',
    requireManagerOrAdmin,
    validate(createTemplateSchema),
    asyncHandler(createTemplateHandler),
  );
  router.post(
    '/sync',
    requireManagerOrAdmin,
    validate(syncTemplatesSchema),
    asyncHandler(syncTemplatesHandler),
  );
  router.post(
    '/copy',
    requireManagerOrAdmin,
    validate(copyTemplatesSchema),
    asyncHandler(copyTemplatesHandler),
  );
  router.post(
    '/delete',
    requireManagerOrAdmin,
    validate(deleteTemplatesSchema),
    asyncHandler(deleteTemplatesHandler),
  );
  router.patch(
    '/:id',
    requireManagerOrAdmin,
    validate(updateTemplateSchema),
    asyncHandler(updateTemplateHandler),
  );
  router.patch(
    '/:id/variable-names',
    requireManagerOrAdmin,
    validate(updateTemplateVariableNamesSchema),
    asyncHandler(updateTemplateVariableNamesHandler),
  );
  return router;
}
