// middleware/auth.middleware.js
import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';

export async function requireAuth(req, res, next) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    return res.status(500).json({ error: 'Server authentication is not configured' });
  }

  const authHeader = req.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const payload = jwt.verify(token, jwtSecret);

    const { rows } = await pool.query(
      `
      SELECT id, username, role, is_active
      FROM public.users
      WHERE id = $1
        AND is_active = TRUE
        AND deleted_at IS NULL;
      `,
      [payload.sub]
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'User account is inactive or not found' });
    }

    req.user = rows[0];
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}
