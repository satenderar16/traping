export function adminAuth(req, res, next) {
  const expectedKey = process.env.ADMIN_API_KEY;
  if (!expectedKey) {
    return res.status(500).json({ error: 'ADMIN_API_KEY is not configured' });
  }

  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;
  const providedKey = req.headers['x-admin-key'] || bearerToken;

  if (!providedKey || providedKey !== expectedKey) {
    return res.status(401).json({ error: 'Unauthorized admin request' });
  }

  next();
}