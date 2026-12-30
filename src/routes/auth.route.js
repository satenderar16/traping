import { Router } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { pool } from '../config/db.js';
import { requireAuth } from '../middleware/auth.middleware.js';

const router = Router();

const BCRYPT_ROUNDS = 10;
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '30d';

function cleanText(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      username: user.username,
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
}

function issueSession(user) {
  const token = signToken(user);
  const decoded = jwt.verify(token, JWT_SECRET);
  const expSeconds = typeof decoded.exp === 'number' ? decoded.exp : null;
  const nowSeconds = Math.floor(Date.now() / 1000);

  return {
    token,
    expires_in: expSeconds !== null ? Math.max(0, expSeconds - nowSeconds) : null,
    expires_at: expSeconds !== null ? new Date(expSeconds * 1000).toISOString() : null,
  };
}

function extractToken(req) {
  const authHeader = req.get('authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;
  const bodyToken =
    req.body && typeof req.body.token === 'string' ? req.body.token.trim() : null;

  return bearerToken || req.get('x-auth-token')?.trim() || bodyToken || null;
}

// POST /api/auth/signup — Register a new user
router.post('/signup', async (req, res) => {
  if (!JWT_SECRET) {
    return res.status(500).json({ error: 'JWT_SECRET is not configured' });
  }

  const body = req.body ?? {};
  const username = cleanText(body.username)?.toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';

  if (!username || username.length < 3) {
    return res.status(400).json({ error: 'username must be at least 3 characters' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'password must be at least 8 characters' });
  }

  try {
    const existing = await pool.query(
      `
      SELECT id
      FROM public.users
      WHERE LOWER(username) = $1
        AND deleted_at IS NULL;
      `,
      [username]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Username already exists' });
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    const { rows } = await pool.query(
      `
      INSERT INTO public.users (username, password_hash, is_active)
      VALUES ($1, $2, TRUE)
      RETURNING id, username, is_active, created_at;
      `,
      [username, passwordHash]
    );

    const user = rows[0];
    const session = issueSession(user);

    return res.status(201).json({
      ...session,
      user: {
        id: user.id,
        username: user.username,
        is_active: user.is_active,
        created_at: user.created_at,
      },
    });
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(409).json({ error: 'Username already exists' });
    }
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/signin — Authenticate with username & password
router.post('/signin', async (req, res) => {
  if (!JWT_SECRET) {
    return res.status(500).json({ error: 'JWT_SECRET is not configured' });
  }

  const body = req.body ?? {};
  const username = cleanText(body.username)?.toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';

  if (!username || !password) {
    return res.status(400).json({ error: 'username and password are required' });
  }

  try {
    const { rows } = await pool.query(
      `
      SELECT id, username, password_hash, is_active
      FROM public.users
      WHERE LOWER(username) = $1
        AND deleted_at IS NULL;
      `,
      [username]
    );

    const user = rows[0];
    if (!user || !user.password_hash) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    if (!user.is_active) {
      return res.status(403).json({ error: 'Account is disabled' });
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const session = issueSession(user);

    return res.json({
      ...session,
      user: {
        id: user.id,
        username: user.username,
        is_active: user.is_active,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/refresh — Issue a new token when given a valid token
router.post('/refresh', async (req, res) => {
  if (!JWT_SECRET) {
    return res.status(500).json({ error: 'JWT_SECRET is not configured' });
  }

  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Token is required' });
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

    const user = rows[0];
    if (!user) {
      return res.status(401).json({ error: 'User account is inactive or not found' });
    }

    const session = issueSession(user);

    return res.json({
      ...session,
      user: {
        id: user.id,
        username: user.username,
        is_active: user.is_active,
      },
    });
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
});

// GET /api/auth/me — Verify current token and return active user
router.get('/me', requireAuth, (req, res) => {
  return res.json({ user: req.user });
});

export default router;
