const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const config = require('./config');

const REDIS_KEYS = {
  users: 'ewaste:users',
  mode: 'ewaste:robot:mode',
  distanceCm: 'ewaste:robot:distanceCm',
  binFull: 'ewaste:robot:binFull',
  lastSeen: 'ewaste:robot:lastSeen',
  lastCommand: 'ewaste:robot:lastCommand',
  arm: 'ewaste:robot:arm',
  notifications: 'ewaste:notifications',
  commands: 'ewaste:commands',
};

const DRIVE_TYPES = new Set(['forward', 'backward', 'left', 'right', 'stop']);

function isOnlineFromTimestamp(lastSeen) {
  if (!lastSeen) return false;
  const ms = Date.parse(lastSeen);
  if (!Number.isFinite(ms)) return false;
  return Date.now() - ms <= config.onlineTimeoutMs;
}

function makeCommand(type, payload = {}) {
  return {
    id: `cmd-${crypto.randomUUID()}`,
    type,
    payload,
    createdAt: new Date().toISOString(),
  };
}

function makeNotification(type, message) {
  return {
    id: `ntf-${crypto.randomUUID()}`,
    type,
    message,
    createdAt: new Date().toISOString(),
  };
}

function createInitialDb() {
  const initCmd = {
    id: 'cmd-init',
    type: 'stop',
    payload: {},
    createdAt: new Date().toISOString(),
  };
  return {
    users: [],
    robot: {
      deviceId: config.deviceId,
      online: false,
      mode: 'manual',
      distanceCm: null,
      binFull: false,
      lastSeen: null,
      lastCommand: initCmd,
      arm: { ...config.defaultArm },
    },
    pendingCommands: [],
    notifications: [],
  };
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatRobot(rawRobot) {
  const lastSeen = rawRobot.lastSeen || null;
  const distanceCm =
    typeof rawRobot.distanceCm === 'number' && Number.isFinite(rawRobot.distanceCm)
      ? rawRobot.distanceCm
      : null;
  const arm = {
    base: Number.isFinite(rawRobot.arm?.base) ? rawRobot.arm.base : config.defaultArm.base,
    shoulder: Number.isFinite(rawRobot.arm?.shoulder)
      ? rawRobot.arm.shoulder
      : config.defaultArm.shoulder,
    elbow: Number.isFinite(rawRobot.arm?.elbow) ? rawRobot.arm.elbow : config.defaultArm.elbow,
    gripper: Number.isFinite(rawRobot.arm?.gripper)
      ? rawRobot.arm.gripper
      : config.defaultArm.gripper,
  };
  const lastCommand = rawRobot.lastCommand || {
    id: 'cmd-init',
    type: 'stop',
    payload: {},
    createdAt: null,
  };

  return {
    deviceId: config.deviceId,
    online: isOnlineFromTimestamp(lastSeen),
    mode: rawRobot.mode === 'auto' ? 'auto' : 'manual',
    distanceCm,
    binFull: Boolean(rawRobot.binFull),
    lastSeen,
    lastCommand: {
      id: lastCommand.id,
      type: lastCommand.type,
      payload: lastCommand.payload || {},
      createdAt: lastCommand.createdAt || null,
    },
    arm,
  };
}

function getStorageMode() {
  if (config.hasUpstash) return 'upstash-redis';
  if (config.isVercel) return 'unconfigured-vercel';
  return 'local-json';
}

function ensureConfigured() {
  if (config.isVercel && !config.hasUpstash) {
    const err = new Error(
      'Persistent storage is not configured for Vercel. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.'
    );
    err.status = 503;
    throw err;
  }
}

// =============================================================================
// Local JSON File Store (data/db.json) for development
// =============================================================================
let localMutex = Promise.resolve();

function withLocalLock(fn) {
  const next = localMutex.then(fn, fn);
  localMutex = next.catch(() => {});
  return next;
}

async function readLocalDb() {
  try {
    const raw = await fs.readFile(config.localDbPath, 'utf8');
    const parsed = JSON.parse(raw);
    const base = createInitialDb();
    return {
      users: Array.isArray(parsed.users) ? parsed.users : base.users,
      robot: {
        ...base.robot,
        ...(parsed.robot && typeof parsed.robot === 'object' ? parsed.robot : {}),
        deviceId: config.deviceId,
        arm: {
          ...config.defaultArm,
          ...(parsed.robot?.arm && typeof parsed.robot.arm === 'object' ? parsed.robot.arm : {}),
        },
      },
      pendingCommands: Array.isArray(parsed.pendingCommands) ? parsed.pendingCommands : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      const initial = createInitialDb();
      await writeLocalDb(initial);
      return initial;
    }
    throw err;
  }
}

async function writeLocalDb(db) {
  await fs.mkdir(path.dirname(config.localDbPath), { recursive: true });
  const tmpPath = `${config.localDbPath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(db, null, 2), 'utf8');
  await fs.rename(tmpPath, config.localDbPath);
}

function pushLocalNotification(db, type, message) {
  const item = makeNotification(type, message);
  db.notifications.unshift(item);
  if (db.notifications.length > config.maxNotifications) {
    db.notifications.length = config.maxNotifications;
  }
  return item;
}

function enqueueLocalQueueCommand(db, command) {
  if (command.type === 'stop') {
    db.pendingCommands = db.pendingCommands.filter(
      (item) => !DRIVE_TYPES.has(item.type)
    );
  } else if (DRIVE_TYPES.has(command.type)) {
    db.pendingCommands = db.pendingCommands.filter(
      (item) => !DRIVE_TYPES.has(item.type)
    );
  } else if (command.type === 'arm') {
    db.pendingCommands = db.pendingCommands.filter((item) => item.type !== 'arm');
  }

  db.pendingCommands.push(command);
  if (db.pendingCommands.length > config.maxCommandQueue) {
    db.pendingCommands = db.pendingCommands.slice(-config.maxCommandQueue);
  }
}

const localStore = {
  async findUserByEmail(email) {
    return withLocalLock(async () => {
      const db = await readLocalDb();
      return db.users.find((u) => u.email === email) || null;
    });
  },

  async createUser(user) {
    return withLocalLock(async () => {
      const db = await readLocalDb();
      if (db.users.some((u) => u.email === user.email)) {
        return { created: false };
      }
      db.users.push(user);
      await writeLocalDb(db);
      return { created: true, user };
    });
  },

  async getDashboardState() {
    return withLocalLock(async () => {
      const db = await readLocalDb();
      return {
        robot: formatRobot(db.robot),
        notifications: db.notifications.slice(0, config.maxNotifications),
      };
    });
  },

  async enqueueCommand({ type, payload }) {
    return withLocalLock(async () => {
      const db = await readLocalDb();
      const robot = formatRobot(db.robot);

      if (type === 'mode') {
        const nextMode = payload.mode;
        if (nextMode === 'auto' && robot.binFull) {
          return {
            ok: false,
            status: 409,
            error: 'Cannot enable automatic mode while the waste container is full.',
          };
        }
        const prevMode = db.robot.mode;
        db.robot.mode = nextMode;
        const cmd = makeCommand('mode', { mode: nextMode });
        db.robot.lastCommand = cmd;
        if (nextMode === 'manual') {
          const stopCmd = makeCommand('stop', { reason: 'mode_manual' });
          enqueueLocalQueueCommand(db, stopCmd);
        } else {
          db.pendingCommands = db.pendingCommands.filter(
            (item) => !DRIVE_TYPES.has(item.type)
          );
        }
        enqueueLocalQueueCommand(db, cmd);
        if (prevMode !== nextMode) {
          pushLocalNotification(
            db,
            'info',
            `Operating mode changed to ${nextMode.toUpperCase()}.`
          );
        }
        await writeLocalDb(db);
        return {
          ok: true,
          command: cmd,
          robot: formatRobot(db.robot),
        };
      }

      if (type === 'stop') {
        const isEmergency = Boolean(payload?.emergency);
        const cmd = makeCommand('stop', payload);
        if (isEmergency && db.robot.mode === 'auto') {
          db.robot.mode = 'manual';
          pushLocalNotification(
            db,
            'warning',
            'Emergency stop triggered. Switched robot to MANUAL mode.'
          );
        }
        db.robot.lastCommand = cmd;
        enqueueLocalQueueCommand(db, cmd);
        await writeLocalDb(db);
        return {
          ok: true,
          command: cmd,
          robot: formatRobot(db.robot),
        };
      }

      if (DRIVE_TYPES.has(type)) {
        if (robot.mode !== 'manual') {
          return {
            ok: false,
            status: 409,
            error: 'Manual drive is locked while in automatic mode. Switch to manual mode first.',
          };
        }
        const cmd = makeCommand(type, payload);
        db.robot.lastCommand = cmd;
        enqueueLocalQueueCommand(db, cmd);
        await writeLocalDb(db);
        return {
          ok: true,
          command: cmd,
          robot: formatRobot(db.robot),
        };
      }

      if (type === 'arm') {
        const mergedArm = {
          base: payload.base !== undefined ? payload.base : robot.arm.base,
          shoulder: payload.shoulder !== undefined ? payload.shoulder : robot.arm.shoulder,
          elbow: payload.elbow !== undefined ? payload.elbow : robot.arm.elbow,
          gripper: payload.gripper !== undefined ? payload.gripper : robot.arm.gripper,
        };
        db.robot.arm = mergedArm;
        const cmd = makeCommand('arm', mergedArm);
        db.robot.lastCommand = cmd;
        enqueueLocalQueueCommand(db, cmd);
        await writeLocalDb(db);
        return {
          ok: true,
          command: cmd,
          robot: formatRobot(db.robot),
        };
      }

      return { ok: false, status: 400, error: 'Unsupported command type.' };
    });
  },

  async recordPoll() {
    return withLocalLock(async () => {
      const db = await readLocalDb();
      const wasOnline = isOnlineFromTimestamp(db.robot.lastSeen);
      db.robot.lastSeen = new Date().toISOString();
      if (!wasOnline) {
        pushLocalNotification(db, 'info', 'ESP32 device connected.');
      }

      const nextCommand = db.pendingCommands.length > 0 ? db.pendingCommands.shift() : null;
      await writeLocalDb(db);
      const robot = formatRobot(db.robot);

      return {
        ok: true,
        deviceId: config.deviceId,
        mode: robot.mode,
        binFull: robot.binFull,
        arm: robot.arm,
        command: nextCommand,
        serverTime: new Date().toISOString(),
      };
    });
  },

  async recordTelemetry({ distanceCm, binFull }) {
    return withLocalLock(async () => {
      const db = await readLocalDb();
      const wasOnline = isOnlineFromTimestamp(db.robot.lastSeen);
      const wasBinFull = Boolean(db.robot.binFull);
      const now = new Date().toISOString();

      db.robot.lastSeen = now;
      db.robot.distanceCm = distanceCm;
      db.robot.binFull = binFull;

      if (!wasOnline) {
        pushLocalNotification(db, 'info', 'ESP32 device connected.');
      }

      let forcedStop = false;
      let forcedStopCommand = null;

      if (binFull && !wasBinFull) {
        forcedStop = true;
        db.robot.mode = 'manual';
        forcedStopCommand = makeCommand('stop', { reason: 'bin_full' });
        db.robot.lastCommand = forcedStopCommand;
        // Clear pending movement/auto commands and enqueue forced stop
        db.pendingCommands = db.pendingCommands.filter(
          (item) => item.type === 'arm'
        );
        db.pendingCommands.push(forcedStopCommand);
        pushLocalNotification(
          db,
          'warning',
          'Waste container is full. Robot switched to manual mode and sent stop command.'
        );
      } else if (!binFull && wasBinFull) {
        pushLocalNotification(
          db,
          'info',
          'Waste container is no longer full. Automatic mode is available again.'
        );
      }

      await writeLocalDb(db);
      const robot = formatRobot(db.robot);

      return {
        ok: true,
        deviceId: config.deviceId,
        mode: robot.mode,
        binFull: robot.binFull,
        distanceCm: robot.distanceCm,
        lastSeen: robot.lastSeen,
        forcedStop,
        command: forcedStopCommand,
        serverTime: new Date().toISOString(),
      };
    });
  },
};

// =============================================================================
// Upstash Redis REST Store (persistent production storage on Vercel)
// =============================================================================
async function redisPipeline(commands) {
  const response = await fetch(`${config.upstashUrl}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.upstashToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Upstash Redis request failed (${response.status}): ${body.slice(0, 200)}`);
  }

  const data = await response.json();
  if (!Array.isArray(data)) {
    throw new Error('Unexpected Upstash Redis pipeline response format.');
  }

  for (const entry of data) {
    if (entry && entry.error) {
      throw new Error(`Upstash Redis error: ${entry.error}`);
    }
  }
  return data.map((entry) => entry.result);
}

async function redisReadRobotSnapshot() {
  const [mode, distanceRaw, binFullRaw, lastSeen, lastCmdRaw, armRaw] = await redisPipeline([
    ['GET', REDIS_KEYS.mode],
    ['GET', REDIS_KEYS.distanceCm],
    ['GET', REDIS_KEYS.binFull],
    ['GET', REDIS_KEYS.lastSeen],
    ['GET', REDIS_KEYS.lastCommand],
    ['GET', REDIS_KEYS.arm],
  ]);

  const parsedDistance =
    typeof distanceRaw === 'string' && distanceRaw !== '' ? Number(distanceRaw) : null;

  return formatRobot({
    mode: mode === 'auto' ? 'auto' : 'manual',
    distanceCm: Number.isFinite(parsedDistance) ? parsedDistance : null,
    binFull: binFullRaw === 'true',
    lastSeen: lastSeen || null,
    lastCommand: safeJsonParse(lastCmdRaw, null),
    arm: safeJsonParse(armRaw, config.defaultArm),
  });
}

// Atomic Lua script: sets mode='auto' ONLY if binFull is not 'true', clearing stale drive commands.
const LUA_SET_MODE_AUTO = `
if redis.call('GET', KEYS[1]) == 'true' then
  return 0
end
redis.call('SET', KEYS[2], 'auto')
redis.call('SET', KEYS[3], ARGV[1])
local items = redis.call('LRANGE', KEYS[4], 0, -1)
local kept = {}
for _, raw in ipairs(items) do
  local ok, obj = pcall(cjson.decode, raw)
  if ok and obj and obj.type then
    local t = obj.type
    local isDrive = (t == 'forward' or t == 'backward' or t == 'left' or t == 'right' or t == 'stop')
    if not isDrive then
      table.insert(kept, raw)
    end
  end
end
table.insert(kept, ARGV[1])
local startIdx = 1
if #kept > 20 then
  startIdx = #kept - 19
end
redis.call('DEL', KEYS[4])
for i = startIdx, #kept do
  redis.call('RPUSH', KEYS[4], kept[i])
end
return 1
`;

// Atomic Lua script: queues a command while replacing stale commands of the same category.
const LUA_QUEUE_COMMAND = `
local cmdJson = ARGV[1]
local mode = ARGV[2]
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local kept = {}
for _, raw in ipairs(items) do
  local ok, obj = pcall(cjson.decode, raw)
  if ok and obj and obj.type then
    local t = obj.type
    local isDrive = (t == 'forward' or t == 'backward' or t == 'left' or t == 'right' or t == 'stop')
    if mode == 'drive' and isDrive then
      -- drop stale drive/stop commands so the newest wins
    elseif mode == 'arm' and t == 'arm' then
      -- drop stale arm angle updates so the arm targets the latest slider state
    elseif mode == 'binfull' and t ~= 'arm' then
      -- drop stale movement/mode commands on forced container-full stop
    else
      table.insert(kept, raw)
    end
  end
end
table.insert(kept, cmdJson)
local startIdx = 1
if #kept > 20 then
  startIdx = #kept - 19
end
redis.call('DEL', KEYS[1])
for i = startIdx, #kept do
  redis.call('RPUSH', KEYS[1], kept[i])
end
return #kept - startIdx + 1
`;

const redisStore = {
  async findUserByEmail(email) {
    const [raw] = await redisPipeline([['HGET', REDIS_KEYS.users, email]]);
    return safeJsonParse(raw, null);
  },

  async createUser(user) {
    const [inserted] = await redisPipeline([
      ['HSETNX', REDIS_KEYS.users, user.email, JSON.stringify(user)],
    ]);
    if (inserted === 1) {
      return { created: true, user };
    }
    return { created: false };
  },

  async getDashboardState() {
    const [robot, notifRawList] = await Promise.all([
      redisReadRobotSnapshot(),
      redisPipeline([['LRANGE', REDIS_KEYS.notifications, 0, config.maxNotifications - 1]]).then(
        (res) => res[0] || []
      ),
    ]);

    const notifications = notifRawList
      .map((raw) => safeJsonParse(raw, null))
      .filter(Boolean);

    return { robot, notifications };
  },

  async enqueueCommand({ type, payload }) {
    const snapshot = await redisReadRobotSnapshot();

    if (type === 'mode') {
      const nextMode = payload.mode;
      const cmd = makeCommand('mode', { mode: nextMode });
      const cmdJson = JSON.stringify(cmd);

      if (nextMode === 'auto') {
        const [allowed] = await redisPipeline([
          [
            'EVAL',
            LUA_SET_MODE_AUTO,
            4,
            REDIS_KEYS.binFull,
            REDIS_KEYS.mode,
            REDIS_KEYS.lastCommand,
            REDIS_KEYS.commands,
            cmdJson,
          ],
        ]);
        if (allowed !== 1) {
          return {
            ok: false,
            status: 409,
            error: 'Cannot enable automatic mode while the waste container is full.',
          };
        }
      } else {
        const stopCmd = makeCommand('stop', { reason: 'mode_manual' });
        await redisPipeline([
          ['SET', REDIS_KEYS.mode, 'manual'],
          ['SET', REDIS_KEYS.lastCommand, cmdJson],
          ['EVAL', LUA_QUEUE_COMMAND, 1, REDIS_KEYS.commands, JSON.stringify(stopCmd), 'drive'],
          ['RPUSH', REDIS_KEYS.commands, cmdJson],
          ['LTRIM', REDIS_KEYS.commands, -config.maxCommandQueue, -1],
        ]);
      }

      if (snapshot.mode !== nextMode) {
        const ntf = makeNotification(
          'info',
          `Operating mode changed to ${nextMode.toUpperCase()}.`
        );
        await redisPipeline([
          ['LPUSH', REDIS_KEYS.notifications, JSON.stringify(ntf)],
          ['LTRIM', REDIS_KEYS.notifications, 0, config.maxNotifications - 1],
        ]);
      }

      return {
        ok: true,
        command: cmd,
        robot: await redisReadRobotSnapshot(),
      };
    }

    if (type === 'stop') {
      const isEmergency = Boolean(payload?.emergency);
      const cmd = makeCommand('stop', payload);
      const cmdJson = JSON.stringify(cmd);
      const ops = [
        ['SET', REDIS_KEYS.lastCommand, cmdJson],
        ['EVAL', LUA_QUEUE_COMMAND, 1, REDIS_KEYS.commands, cmdJson, 'drive'],
      ];
      if (isEmergency && snapshot.mode === 'auto') {
        ops.push(['SET', REDIS_KEYS.mode, 'manual']);
        const ntf = makeNotification(
          'warning',
          'Emergency stop triggered. Switched robot to MANUAL mode.'
        );
        ops.push(['LPUSH', REDIS_KEYS.notifications, JSON.stringify(ntf)]);
        ops.push(['LTRIM', REDIS_KEYS.notifications, 0, config.maxNotifications - 1]);
      }
      await redisPipeline(ops);
      return {
        ok: true,
        command: cmd,
        robot: await redisReadRobotSnapshot(),
      };
    }

    if (DRIVE_TYPES.has(type)) {
      if (snapshot.mode !== 'manual') {
        return {
          ok: false,
          status: 409,
          error: 'Manual drive is locked while in automatic mode. Switch to manual mode first.',
        };
      }
      const cmd = makeCommand(type, payload);
      const cmdJson = JSON.stringify(cmd);
      await redisPipeline([
        ['SET', REDIS_KEYS.lastCommand, cmdJson],
        ['EVAL', LUA_QUEUE_COMMAND, 1, REDIS_KEYS.commands, cmdJson, 'drive'],
      ]);
      return {
        ok: true,
        command: cmd,
        robot: await redisReadRobotSnapshot(),
      };
    }

    if (type === 'arm') {
      const mergedArm = {
        base: payload.base !== undefined ? payload.base : snapshot.arm.base,
        shoulder: payload.shoulder !== undefined ? payload.shoulder : snapshot.arm.shoulder,
        elbow: payload.elbow !== undefined ? payload.elbow : snapshot.arm.elbow,
        gripper: payload.gripper !== undefined ? payload.gripper : snapshot.arm.gripper,
      };
      const cmd = makeCommand('arm', mergedArm);
      const cmdJson = JSON.stringify(cmd);
      await redisPipeline([
        ['SET', REDIS_KEYS.arm, JSON.stringify(mergedArm)],
        ['SET', REDIS_KEYS.lastCommand, cmdJson],
        ['EVAL', LUA_QUEUE_COMMAND, 1, REDIS_KEYS.commands, cmdJson, 'arm'],
      ]);
      return {
        ok: true,
        command: cmd,
        robot: await redisReadRobotSnapshot(),
      };
    }

    return { ok: false, status: 400, error: 'Unsupported command type.' };
  },

  async recordPoll() {
    const now = new Date().toISOString();
    const [prevLastSeen, nextCmdRaw, mode, binFullRaw, armRaw] = await redisPipeline([
      ['GETSET', REDIS_KEYS.lastSeen, now],
      ['LPOP', REDIS_KEYS.commands],
      ['GET', REDIS_KEYS.mode],
      ['GET', REDIS_KEYS.binFull],
      ['GET', REDIS_KEYS.arm],
    ]);

    if (!isOnlineFromTimestamp(prevLastSeen)) {
      const ntf = makeNotification('info', 'ESP32 device connected.');
      await redisPipeline([
        ['LPUSH', REDIS_KEYS.notifications, JSON.stringify(ntf)],
        ['LTRIM', REDIS_KEYS.notifications, 0, config.maxNotifications - 1],
      ]);
    }

    return {
      ok: true,
      deviceId: config.deviceId,
      mode: mode === 'auto' ? 'auto' : 'manual',
      binFull: binFullRaw === 'true',
      arm: safeJsonParse(armRaw, config.defaultArm),
      command: safeJsonParse(nextCmdRaw, null),
      serverTime: now,
    };
  },

  async recordTelemetry({ distanceCm, binFull }) {
    const now = new Date().toISOString();
    const [prevLastSeen, prevBinFullRaw, , modeRaw] = await redisPipeline([
      ['GETSET', REDIS_KEYS.lastSeen, now],
      ['GETSET', REDIS_KEYS.binFull, String(binFull)],
      ['SET', REDIS_KEYS.distanceCm, distanceCm === null ? '' : String(distanceCm)],
      ['GET', REDIS_KEYS.mode],
    ]);

    const followUp = [];
    if (!isOnlineFromTimestamp(prevLastSeen)) {
      const ntf = makeNotification('info', 'ESP32 device connected.');
      followUp.push(['LPUSH', REDIS_KEYS.notifications, JSON.stringify(ntf)]);
      followUp.push(['LTRIM', REDIS_KEYS.notifications, 0, config.maxNotifications - 1]);
    }

    const wasBinFull = prevBinFullRaw === 'true';
    let forcedStop = false;
    let forcedStopCommand = null;
    let currentMode = modeRaw === 'auto' ? 'auto' : 'manual';

    if (binFull && !wasBinFull) {
      forcedStop = true;
      currentMode = 'manual';
      forcedStopCommand = makeCommand('stop', { reason: 'bin_full' });
      const cmdJson = JSON.stringify(forcedStopCommand);
      const ntf = makeNotification(
        'warning',
        'Waste container is full. Robot switched to manual mode and sent stop command.'
      );
      followUp.push(['SET', REDIS_KEYS.mode, 'manual']);
      followUp.push(['SET', REDIS_KEYS.lastCommand, cmdJson]);
      followUp.push(['EVAL', LUA_QUEUE_COMMAND, 1, REDIS_KEYS.commands, cmdJson, 'binfull']);
      followUp.push(['LPUSH', REDIS_KEYS.notifications, JSON.stringify(ntf)]);
      followUp.push(['LTRIM', REDIS_KEYS.notifications, 0, config.maxNotifications - 1]);
    } else if (!binFull && wasBinFull) {
      const ntf = makeNotification(
        'info',
        'Waste container is no longer full. Automatic mode is available again.'
      );
      followUp.push(['LPUSH', REDIS_KEYS.notifications, JSON.stringify(ntf)]);
      followUp.push(['LTRIM', REDIS_KEYS.notifications, 0, config.maxNotifications - 1]);
    }

    if (followUp.length > 0) {
      await redisPipeline(followUp);
    }

    return {
      ok: true,
      deviceId: config.deviceId,
      mode: currentMode,
      binFull,
      distanceCm,
      lastSeen: now,
      forcedStop,
      command: forcedStopCommand,
      serverTime: now,
    };
  },
};

function activeStore() {
  ensureConfigured();
  return config.hasUpstash ? redisStore : localStore;
}

module.exports = {
  getStorageMode,
  findUserByEmail: (...args) => activeStore().findUserByEmail(...args),
  createUser: (...args) => activeStore().createUser(...args),
  getDashboardState: (...args) => activeStore().getDashboardState(...args),
  enqueueCommand: (...args) => activeStore().enqueueCommand(...args),
  recordPoll: (...args) => activeStore().recordPoll(...args),
  recordTelemetry: (...args) => activeStore().recordTelemetry(...args),
};
