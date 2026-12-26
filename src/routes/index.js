import { Router } from 'express';
import { pool } from '../config/db.js';
import { adminAuth } from '../middleware/admin.middleware.js';
import adminRouter from './admin/index.js';
import apiRouter from './api/index.js';
import authRouter from '../routes/auth.route.js';
import { requireAuth } from '../middleware/auth.middleware.js';


const router = Router();

router.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.use('/api/auth', adminAuth,authRouter);//adminAuth required only the admin_key access to signin as user:
router.use('/api',requireAuth, apiRouter);
router.use('/admin', requireAuth, adminRouter);

export default router;