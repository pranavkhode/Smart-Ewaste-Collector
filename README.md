# Smart E-Waste Collector (v1.0)

Responsive web monitoring and remote control platform for an ESP32-based four-wheel drive e-waste collection robot with a 4-DOF servo claw arm, HC-SR04 ultrasonic sensor, and IR container-level sensor.

## Project Structure

```text
├── api/
│   └── index.js                          # Vercel serverless Express entry
├── firmware/
│   └── smart_ewaste_collector/
│       └── smart_ewaste_collector.ino    # ESP32 DevKit V1 Arduino sketch
├── public/
│   ├── index.html                        # Auth + Dashboard UI (Tailwind CSS CDN)
│   ├── styles.css                        # Sliders, accessible tabs, toasts, focus states
│   └── app.js                            # Vanilla JS client, drive control, SVG kinematics
├── src/
│   ├── config.js                         # Environment & runtime configuration
│   ├── server.js                         # Express API + static file server
│   ├── store.js                          # Upstash Redis (prod) / data/db.json (local dev)
│   ├── validation.js                     # Input validation & servo angle clamping
│   └── middleware/
│       └── auth.js                       # JWT bearer auth + ESP32 token auth
├── .env.example
├── package.json
└── vercel.json
```

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your values (for local dev, leaving `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` blank automatically uses `data/db.json`):
   ```bash
   copy .env.example .env
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Open `http://localhost:3000`.

## Deploying to Vercel with Upstash Redis

1. Push this repository to GitHub and import it at [vercel.com/new](https://vercel.com/new). Keep the project root set to the repository root; Vercel detects `api/index.js` as the serverless API and serves `public/` as static assets.
2. Create an Upstash Redis database, or add **Upstash Redis** from the Vercel Marketplace. Vercel's filesystem is not persistent, so do not use `data/db.json` for production data.
3. In Vercel **Project Settings → Environment Variables**, add these values for the Production environment (and Preview if you use preview deployments):
   - `JWT_SECRET` — long random string (32+ characters)
   - `DEVICE_ID` — e.g. `ewaste-robot-01`
   - `DEVICE_TOKEN` — long random token shared with the ESP32 sketch
   - `ONLINE_TIMEOUT_MS` — `12000` (optional default)
   - `UPSTASH_REDIS_REST_URL` — from Upstash console (or `KV_REST_API_URL`)
   - `UPSTASH_REDIS_REST_TOKEN` — from Upstash console (or `KV_REST_API_TOKEN`)
4. Deploy from the Vercel dashboard (or run `npx vercel --prod` after installing/logging in to the Vercel CLI). After deployment, open `https://<your-project>.vercel.app/api/health`; confirm the response has `"ok": true` and `"storage": "upstash-redis"`.
5. Before uploading the firmware, set `API_BASE_URL` in `firmware/smart_ewaste_collector/smart_ewaste_collector.ino` to your deployed Vercel origin, with no trailing slash, and set its device ID/token to match the Vercel environment variables.

`api/index.js` serves all `/api/*` routes and `public/` serves the frontend. User accounts, robot state, the command queue, and notifications persist in Upstash Redis.

## API Overview

| Route | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/health` | Public | Server readiness & active storage mode |
| `POST /api/auth/register` | Public | Register operator (`name`, `email`, `password` min 8 chars) |
| `POST /api/auth/login` | Public | Sign in and obtain JWT |
| `GET /api/dashboard` | JWT Bearer | Robot status, `online` (12s timeout), sensor readings, notifications |
| `POST /api/commands` | JWT Bearer | Send drive (`forward`, `backward`, `left`, `right`, `stop`), `mode` (`manual`/`auto`), or `arm` angles (`0–180°`, clamped) |
| `GET /api/device/poll` | `x-device-id` + `x-device-token` | Heartbeat + fetch next unique queued command |
| `POST /api/device/telemetry` | `x-device-id` + `x-device-token` | Report `distanceCm` and `binFull` (triggers forced stop + manual mode + alert when full) |

## ESP32 Firmware Setup

1. Install **ESP32 board support** (`esp32` by Espressif Systems) in Arduino IDE.
2. Install libraries: **ESP32Servo** and **ArduinoJson**.
3. Open `firmware/smart_ewaste_collector/smart_ewaste_collector.ino`.
4. Update `WIFI_SSID`, `WIFI_PASSWORD`, `API_BASE_URL`, `DEVICE_ID`, and `DEVICE_TOKEN`.
5. Verify `IR_BIN_FULL_STATE` (`LOW` or `HIGH`) against your IR module's output polarity.
6. Use a **voltage divider on HC-SR04 ECHO** to protect the ESP32 3.3V GPIO, a **regulated 5V supply** for the 4× MG90S servos, a **shared GND**, and a **physical power disconnect switch** for emergency stops.

## Safety Notes

- **Automatic mode** is a demonstration pickup sequence using ultrasonic distance only — supervise closely.
- **MG90S servos** are suitable only for lightweight acrylic arms and payloads.
- **Arm SVG illustration** displays commanded servo angles, not physical feedback.
- Manual driving stays enabled when the waste container is full, while automatic mode is locked until the IR sensor clears.
- Firmware includes a `2.5s` drive command timeout so motors stop if Wi-Fi drops.

