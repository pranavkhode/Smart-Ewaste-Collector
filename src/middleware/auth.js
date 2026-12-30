const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireOperatorAuth(req, res, next) {
  if (!config.jwtSecret) {
    return res.status(500).json({
      error: 'Server authentication is not configured. Set JWT_SECRET in environment variables.',
    });
  }

  const authHeader = req.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);

  if (!match) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }

  try {
    const decoded = jwt.verify(match[1], config.jwtSecret);
    if (!decoded || typeof decoded.sub !== 'string') {
      return res.status(401).json({ error: 'Invalid authentication token.' });
    }
    req.user = {
      id: decoded.sub,
      name: decoded.name || 'Operator',
      email: decoded.email || '',
    };
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Session expired or invalid token. Please log in again.' });
  }
}

function requireDeviceAuth(req, res, next) {
  if (!config.deviceId || !config.deviceToken) {
    return res.status(500).json({
      error:
        'Device authentication is not configured. Set DEVICE_ID and DEVICE_TOKEN in environment variables.',
    });
  }

  const deviceId = req.get('x-device-id') || '';
  const deviceToken = req.get('x-device-token') || '';

  if (!deviceId || !deviceToken) {
    return res.status(401).json({ error: 'Missing device credentials.' });
  }

  const idOk = safeEqual(deviceId, config.deviceId);
  const tokenOk = safeEqual(deviceToken, config.deviceToken);

  if (!idOk || !tokenOk) {
    return res.status(401).json({ error: 'Invalid device credentials.' });
  }

  req.deviceId = config.deviceId;
  return next();
}

module.exports = {
  requireOperatorAuth,
  requireDeviceAuth,
};

