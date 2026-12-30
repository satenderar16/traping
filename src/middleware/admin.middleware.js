// middleware/admin.middleware.js
import crypto from 'node:crypto';

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function adminAuth(req, res, next) {
  const expectedKey = process.env.ADMIN_API_KEY;
  if (!expectedKey) {
    return res.status(500).json({ error: 'Server authentication is not configured' });
  }

  const providedKey = req.get('x-admin-key')?.trim();
  if (!providedKey || !timingSafeEqualString(providedKey, expectedKey)) {
    return res.status(401).json({ error: 'Unauthorized admin request' });
  }

  return next();
}
