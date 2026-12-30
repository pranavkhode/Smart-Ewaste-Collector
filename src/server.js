const crypto = require('crypto');
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const config = require('./config');
const store = require('./store');
const {
  validateRegistration,
  validateLogin,
  validateCommand,
  validateTelemetry,
} = require('./validation');
const { requireOperatorAuth, requireDeviceAuth } = require('./middleware/auth');

const app = express();
const publicDir = path.resolve(__dirname, '../public');

app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function issueToken(user) {
  if (!config.jwtSecret) {
    const err = new Error(
      'Server authentication is not configured. Set JWT_SECRET in environment variables.'
    );
    err.status = 500;
    throw err;
  }
  return jwt.sign(
    {
      sub: user.id,
      name: user.name,
      email: user.email,
    },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn }
  );
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt,
  };
}

// =============================================================================
// Health Check
// =============================================================================
app.get('/api/health', (req, res) => {
  const storage = store.getStorageMode();
  const ok = storage !== 'unconfigured-vercel';
  res.status(ok ? 200 : 503).json({
    ok,
    service: 'smart-ewaste-collector',
    storage,
    serverTime: new Date().toISOString(),
  });
});

// =============================================================================
// Authentication Routes (FR-01, FR-02)
// =============================================================================
app.post(
  '/api/auth/register',
  asyncRoute(async (req, res) => {
    const parsed = validateRegistration(req.body);
    if (!parsed.valid) {
      return res.status(400).json({ error: parsed.error });
    }

    const { name, email, password } = parsed.value;
    const existing = await store.findUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const user = {
      id: `usr-${crypto.randomUUID()}`,
      name,
      email,
      passwordHash,
      createdAt: new Date().toISOString(),
    };

    const result = await store.createUser(user);
    if (!result.created) {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }

    const token = issueToken(user);
    return res.status(201).json({
      token,
      user: publicUser(user),
    });
  })
);

app.post(
  '/api/auth/login',
  asyncRoute(async (req, res) => {
    const parsed = validateLogin(req.body);
    if (!parsed.valid) {
      return res.status(400).json({ error: parsed.error });
    }

    const { email, password } = parsed.value;
    const user = await store.findUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const token = issueToken(user);
    return res.json({
      token,
      user: publicUser(user),
    });
  })
);

// =============================================================================
// Web Dashboard Routes (JWT Protected — FR-03, FR-04, FR-05, FR-06)
// =============================================================================
app.get(
  '/api/dashboard',
  requireOperatorAuth,
  asyncRoute(async (req, res) => {
    const { robot, notifications } = await store.getDashboardState();
    return res.json({
      user: req.user,
      robot,
      notifications,
      onlineTimeoutMs: config.onlineTimeoutMs,
      serverTime: new Date().toISOString(),
    });
  })
);

app.post(
  '/api/commands',
  requireOperatorAuth,
  asyncRoute(async (req, res) => {
    const parsed = validateCommand(req.body);
    if (!parsed.valid) {
      return res.status(400).json({ error: parsed.error });
    }

    const result = await store.enqueueCommand(parsed.value);
    if (!result.ok) {
      return res.status(result.status || 400).json({ error: result.error });
    }

    return res.json({
      ok: true,
      command: result.command,
      clamped: Boolean(parsed.value.clamped),
      robot: result.robot,
    });
  })
);

// =============================================================================
// ESP32 Device Routes (x-device-id / x-device-token Protected — FR-06, FR-07)
// =============================================================================
app.get(
  '/api/device/poll',
  requireDeviceAuth,
  asyncRoute(async (req, res) => {
    const payload = await store.recordPoll();
    return res.json(payload);
  })
);

app.post(
  '/api/device/telemetry',
  requireDeviceAuth,
  asyncRoute(async (req, res) => {
    const parsed = validateTelemetry(req.body);
    if (!parsed.valid) {
      return res.status(400).json({ error: parsed.error });
    }

    const payload = await store.recordTelemetry(parsed.value);
    return res.json(payload);
  })
);

// Catch unknown API routes with JSON 404
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Static frontend assets (local development; Vercel serves /public natively)
app.use(express.static(publicDir));

app.get(['/login', '/register'], (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// JSON parse error & fallback error handler
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  const status = Number.isInteger(err?.status) ? err.status : 500;
  if (status >= 500) {
    console.error('[server]', err?.message || err);
  }
  return res.status(status).json({
    error:
      status >= 500 && !err?.status
        ? 'An internal server error occurred.'
        : err?.message || 'Request failed.',
  });
});

if (require.main === module) {
  app.listen(config.port, () => {
    console.log(
      `Smart E-Waste Collector running at http://localhost:${config.port} (storage: ${store.getStorageMode()})`
    );
  });
}

module.exports = { app };

