import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';

const JWT_SECRET = process.env.JWT_SECRET;

export async function requireAuth(req, res, next) {
  if (!JWT_SECRET) {
    return res.status(500).json({ error: 'JWT_SECRET is not configured' });
  }

  const authHeader = req.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;
  const token = bearerToken || req.get('x-auth-token')?.trim() || null;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);

    const { rows } = await pool.query(
      `
      SELECT id, username, is_active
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