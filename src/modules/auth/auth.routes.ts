import { Router } from 'express';
import { asyncHandler } from '../../middleware/errorHandler';
import { jwtAuth } from '../../middleware/jwtAuth';
import { validate } from '../../middleware/validate';
import { loginSchema, updateProfileSchema } from './auth.schemas';
import { loginHandler, meHandler, updateMeHandler } from './auth.handlers';

export function createAuthRouter(): Router {
  const router = Router();

  router.post('/login', validate(loginSchema), asyncHandler(loginHandler));
  router.get('/me', jwtAuth, asyncHandler(meHandler));
  router.patch('/me', jwtAuth, validate(updateProfileSchema), asyncHandler(updateMeHandler));

  return router;
}
