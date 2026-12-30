const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const isVercel = Boolean(process.env.VERCEL);
const isProduction = process.env.NODE_ENV === 'production' || isVercel;

const upstashUrl = (
  process.env.UPSTASH_REDIS_REST_URL ||
  process.env.KV_REST_API_URL ||
  ''
).replace(/\/+$/, '');

const upstashToken =
  process.env.UPSTASH_REDIS_REST_TOKEN ||
  process.env.KV_REST_API_TOKEN ||
  '';

const parsedTimeout = Number(process.env.ONLINE_TIMEOUT_MS);
const onlineTimeoutMs =
  Number.isFinite(parsedTimeout) && parsedTimeout >= 1000 ? parsedTimeout : 12000;

const parsedPort = Number(process.env.PORT);
const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;

const jwtSecret =
  process.env.JWT_SECRET || (isProduction ? '' : 'dev-only-jwt-secret-change-in-production');

const deviceId = (process.env.DEVICE_ID || 'ewaste-robot-01').trim();
const deviceToken =
  process.env.DEVICE_TOKEN || (isProduction ? '' : 'dev-only-device-token');

if (!isProduction) {
  if (!process.env.JWT_SECRET) {
    console.warn('[config] Warning: JWT_SECRET is not set; using local development fallback.');
  }
  if (!process.env.DEVICE_TOKEN) {
    console.warn(
      '[config] Warning: DEVICE_TOKEN is not set; using local development fallback ("dev-only-device-token").'
    );
  }
}

const config = {
  isVercel,
  isProduction,
  port,
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
  deviceId,
  deviceToken,
  onlineTimeoutMs,
  maxNotifications: 50,
  maxCommandQueue: 20,
  upstashUrl,
  upstashToken,
  hasUpstash: Boolean(upstashUrl && upstashToken),
  localDbPath: path.resolve(__dirname, '../data/db.json'),
  defaultArm: {
    base: 90,
    shoulder: 90,
    elbow: 90,
    gripper: 45,
  },
};

module.exports = config;

