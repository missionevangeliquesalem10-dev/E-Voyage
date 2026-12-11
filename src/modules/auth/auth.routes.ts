// src/modules/auth/auth.routes.ts
import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware.js';
import {
  getMe,
  patchMe,
  postRegisterStaff,
  postRequestOtp,
  postVerifyOtp,
  postWakeDatabase,
} from './auth.controller.js';

export const authRoutes = Router();

authRoutes.post('/wake-db', postWakeDatabase);
authRoutes.post('/register-staff', postRegisterStaff);
authRoutes.post('/request-otp', postRequestOtp);
authRoutes.post('/verify-otp', postVerifyOtp);
authRoutes.get('/me', requireAuth, getMe);
authRoutes.patch('/me', requireAuth, patchMe);