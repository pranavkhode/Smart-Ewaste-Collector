const DRIVE_COMMANDS = new Set(['forward', 'backward', 'left', 'right', 'stop']);
const ALLOWED_MODES = new Set(['manual', 'auto']);
const ARM_JOINTS = ['base', 'shoulder', 'elbow', 'gripper'];

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateRegistration(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be a JSON object.' };
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!name || name.length > 80) {
    return { valid: false, error: 'Name is required and must be 80 characters or fewer.' };
  }
  if (!email || email.length > 160 || !EMAIL_REGEX.test(email)) {
    return { valid: false, error: 'Please enter a valid email address.' };
  }
  if (password.length < 8) {
    return { valid: false, error: 'Password must be at least 8 characters long.' };
  }
  if (password.length > 128) {
    return { valid: false, error: 'Password must be 128 characters or fewer.' };
  }

  return { valid: true, value: { name, email, password } };
}

function validateLogin(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be a JSON object.' };
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!email || !EMAIL_REGEX.test(email)) {
    return { valid: false, error: 'Please enter a valid email address.' };
  }
  if (!password) {
    return { valid: false, error: 'Password is required.' };
  }

  return { valid: true, value: { email, password } };
}

function clampServoAngle(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return { valid: false };
  }
  const rounded = Math.round(num);
  const clampedValue = Math.min(180, Math.max(0, rounded));
  return {
    valid: true,
    value: clampedValue,
    clamped: clampedValue !== rounded,
  };
}

function validateCommand(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be a JSON object.' };
  }

  const rawType = typeof body.type === 'string' ? body.type.trim().toLowerCase() : '';
  const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};

  if (DRIVE_COMMANDS.has(rawType)) {
    if (rawType === 'stop') {
      const emergency = Boolean(body.emergency || payload.emergency);
      return {
        valid: true,
        value: {
          type: 'stop',
          payload: emergency ? { emergency: true } : {},
        },
      };
    }

    const rawSpeed = body.speed !== undefined ? body.speed : payload.speed;
    const drivePayload = {};
    if (rawSpeed !== undefined && rawSpeed !== null && rawSpeed !== '') {
      const parsedSpeed = Number(rawSpeed);
      if (!Number.isFinite(parsedSpeed)) {
        return { valid: false, error: 'Drive speed must be a valid number between 30 and 100.' };
      }
      drivePayload.speed = Math.min(100, Math.max(30, Math.round(parsedSpeed)));
    }

    return {
      valid: true,
      value: {
        type: rawType,
        payload: drivePayload,
      },
    };
  }

  if (rawType === 'mode' || rawType === 'set_mode') {
    const modeRaw =
      typeof body.mode === 'string'
        ? body.mode
        : typeof payload.mode === 'string'
          ? payload.mode
          : '';
    const mode = modeRaw.trim().toLowerCase();

    if (!ALLOWED_MODES.has(mode)) {
      return { valid: false, error: 'Mode must be either "manual" or "auto".' };
    }

    return {
      valid: true,
      value: {
        type: 'mode',
        payload: { mode },
      },
    };
  }

  if (rawType === 'arm' || rawType === 'set_arm') {
    const source = { ...payload, ...body };
    const angles = {};
    let clamped = false;

    if (typeof source.joint === 'string' && source.angle !== undefined) {
      const joint = source.joint.trim().toLowerCase();
      if (!ARM_JOINTS.includes(joint)) {
        return {
          valid: false,
          error: `Invalid joint "${joint}". Allowed joints: ${ARM_JOINTS.join(', ')}.`,
        };
      }
      const checked = clampServoAngle(source.angle);
      if (!checked.valid) {
        return { valid: false, error: `Servo angle for "${joint}" must be a valid number.` };
      }
      angles[joint] = checked.value;
      clamped = checked.clamped;
    } else {
      for (const joint of ARM_JOINTS) {
        if (source[joint] === undefined || source[joint] === null || source[joint] === '') {
          continue;
        }
        const checked = clampServoAngle(source[joint]);
        if (!checked.valid) {
          return { valid: false, error: `Servo angle for "${joint}" must be a valid number.` };
        }
        angles[joint] = checked.value;
        if (checked.clamped) {
          clamped = true;
        }
      }
    }

    if (Object.keys(angles).length === 0) {
      return {
        valid: false,
        error: 'Provide at least one servo joint angle (base, shoulder, elbow, gripper).',
      };
    }

    return {
      valid: true,
      value: {
        type: 'arm',
        payload: angles,
        clamped,
      },
    };
  }

  return {
    valid: false,
    error:
      'Invalid command type. Allowed types: forward, backward, left, right, stop, mode, arm.',
  };
}

function validateTelemetry(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be a JSON object.' };
  }

  if (typeof body.binFull !== 'boolean') {
    return { valid: false, error: 'Field "binFull" must be a boolean.' };
  }

  let distanceCm = null;
  if (body.distanceCm !== undefined && body.distanceCm !== null && body.distanceCm !== '') {
    const parsed = Number(body.distanceCm);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1000) {
      return {
        valid: false,
        error: 'Field "distanceCm" must be a number between 0 and 1000, or null.',
      };
    }
    distanceCm = Math.round(parsed * 10) / 10;
  }

  return {
    valid: true,
    value: {
      distanceCm,
      binFull: body.binFull,
    },
  };
}

module.exports = {
  DRIVE_COMMANDS,
  ALLOWED_MODES,
  ARM_JOINTS,
  validateRegistration,
  validateLogin,
  validateCommand,
  validateTelemetry,
};

