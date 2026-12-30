
/*
  SMART E-WASTE COLLECTOR
  ESP8266 Firmware v1.2

  Required libraries:
  1. ESP8266WiFi
  2. ESP8266HTTPClient
  3. ESP8266 Servo
  4. ArduinoJson (Version 6 or 7)

  Board: NodeMCU 1.0 (ESP-12E Module)
*/

// =====================================================
// 1. LIBRARIES
// =====================================================

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClient.h>
#include <WiFiClientSecure.h>
#include <Servo.h>
#include <ArduinoJson.h>

// =====================================================
// 2. WIFI AND SERVER CONFIGURATION
// =====================================================

const char* WIFI_SSID = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

const char* API_BASE_URL =
  "https://smart-ewaste-collector.onrender.com";

const char* DEVICE_ID = "ewaste-robot-01";
const char* DEVICE_TOKEN = "YOUR_DEVICE_TOKEN";

// =====================================================
// 3. PWM CONFIGURATION
// =====================================================

#define PWMRANGE 1023

const int MOTOR_SPEED = 700;

// =====================================================
// 4. PIN CONFIGURATION
// =====================================================

// L298N LEFT MOTOR DRIVER
const int L298N_LEFT_ENA = 5;
const int L298N_LEFT_IN1 = 4;
const int L298N_LEFT_IN2 = 14;

// L298N RIGHT MOTOR DRIVER
const int L298N_RIGHT_ENB = 12;
const int L298N_RIGHT_IN3 = 13;
const int L298N_RIGHT_IN4 = 15;

// SERVO PINS
const int SERVO_BASE_PIN = 16;
const int SERVO_SHOULDER_PIN = 0;
const int SERVO_ELBOW_PIN = 2;
const int SERVO_GRIPPER_PIN = 3;

// ULTRASONIC SENSOR
const int ULTRASONIC_TRIG_PIN = 9;
const int ULTRASONIC_ECHO_PIN = 10;

// BIN LEVEL SENSOR
const int IR_BIN_SENSOR_PIN = A0;
const int IR_BIN_FULL_ADC_THRESHOLD = 700;

// =====================================================
// 5. TIMING CONFIGURATION
// =====================================================

const unsigned long POLL_INTERVAL_MS = 600;
const unsigned long TELEMETRY_INTERVAL_MS = 2000;
const unsigned long WIFI_RETRY_INTERVAL_MS = 5000;
const unsigned long DRIVE_COMMAND_TIMEOUT_MS = 2500;

const float AUTO_PICKUP_DISTANCE_CM = 15.0;

// =====================================================
// 6. GLOBAL VARIABLES
// =====================================================

Servo servoBase;
Servo servoShoulder;
Servo servoElbow;
Servo servoGripper;

int currentBase = 90;
int currentShoulder = 90;
int currentElbow = 90;
int currentGripper = 45;

int currentMotorPwm = MOTOR_SPEED;

String currentMode = "manual";
String activeDriveState = "stop";
String lastExecutedCommandId = "";

bool binFullState = false;

float lastDistanceCm = -1.0;

unsigned long lastPollMs = 0;
unsigned long lastTelemetryMs = 0;
unsigned long lastWifiAttemptMs = 0;
unsigned long lastDriveRefreshMs = 0;

// =====================================================
// 7. AUTOMATIC MODE STATES
// =====================================================

enum AutoStep {
  AUTO_IDLE,
  AUTO_APPROACH_POSE,
  AUTO_CLOSE_CLAW,
  AUTO_LIFT_TO_BIN,
  AUTO_DROP_CLAW,
  AUTO_RETURN_HOME
};

AutoStep autoStep = AUTO_IDLE;

unsigned long autoStepStartedMs = 0;

// =====================================================
// 8. SERVO CONTROL
// =====================================================

int clampAngle(int angle) {

  return constrain(angle, 0, 180);

}

void writeArm(int base, int shoulder, int elbow, int gripper) {

  currentBase = clampAngle(base);
  currentShoulder = clampAngle(shoulder);
  currentElbow = clampAngle(elbow);
  currentGripper = clampAngle(gripper);

  servoBase.write(currentBase);
  servoShoulder.write(currentShoulder);
  servoElbow.write(currentElbow);
  servoGripper.write(currentGripper);

}

// =====================================================
// 9. MOTOR CONTROL
// =====================================================

void setLeftMotor(int direction) {

  if (direction > 0) {

    digitalWrite(L298N_LEFT_IN1, HIGH);
    digitalWrite(L298N_LEFT_IN2, LOW);

    analogWrite(L298N_LEFT_ENA, currentMotorPwm);

  }

  else if (direction < 0) {

    digitalWrite(L298N_LEFT_IN1, LOW);
    digitalWrite(L298N_LEFT_IN2, HIGH);

    analogWrite(L298N_LEFT_ENA, currentMotorPwm);

  }

  else {

    digitalWrite(L298N_LEFT_IN1, LOW);
    digitalWrite(L298N_LEFT_IN2, LOW);

    analogWrite(L298N_LEFT_ENA, 0);

  }

}

void setRightMotor(int direction) {

  if (direction > 0) {

    digitalWrite(L298N_RIGHT_IN3, HIGH);
    digitalWrite(L298N_RIGHT_IN4, LOW);

    analogWrite(L298N_RIGHT_ENB, currentMotorPwm);

  }

  else if (direction < 0) {

    digitalWrite(L298N_RIGHT_IN3, LOW);
    digitalWrite(L298N_RIGHT_IN4, HIGH);

    analogWrite(L298N_RIGHT_ENB, currentMotorPwm);

  }

  else {

    digitalWrite(L298N_RIGHT_IN3, LOW);
    digitalWrite(L298N_RIGHT_IN4, LOW);

    analogWrite(L298N_RIGHT_ENB, 0);

  }

}

void stopMotors() {

  setLeftMotor(0);
  setRightMotor(0);

  activeDriveState = "stop";

}

void driveMotors(const String& direction, int speedPct = -1) {

  if (speedPct >= 0) {

    int clamped = constrain(speedPct, 30, 100);

    // FIXED: ESP8266 PWM RANGE
    currentMotorPwm = map(clamped, 0, 100, 0, 1023);

  }

  else {

    currentMotorPwm = MOTOR_SPEED;

  }

  if (direction == "forward") {

    setLeftMotor(1);
    setRightMotor(1);

  }

  else if (direction == "backward") {

    setLeftMotor(-1);
    setRightMotor(-1);

  }

  else if (direction == "left") {

    setLeftMotor(-1);
    setRightMotor(1);

  }

  else if (direction == "right") {

    setLeftMotor(1);
    setRightMotor(-1);

  }

  else {

    stopMotors();
    return;

  }

  activeDriveState = direction;

  lastDriveRefreshMs = millis();

}

// =====================================================
// 10. ULTRASONIC SENSOR
// =====================================================

float readUltrasonicCm() {

  digitalWrite(ULTRASONIC_TRIG_PIN, LOW);
  delayMicroseconds(2);

  digitalWrite(ULTRASONIC_TRIG_PIN, HIGH);
  delayMicroseconds(10);

  digitalWrite(ULTRASONIC_TRIG_PIN, LOW);

  unsigned long duration =
    pulseIn(ULTRASONIC_ECHO_PIN, HIGH, 30000UL);

  if (duration == 0) {

    return -1.0;

  }

  float distance = (duration * 0.0343) / 2.0;

  if (distance > 500 || distance <= 0) {

    return -1.0;

  }

  return distance;

}

// =====================================================
// 11. BIN FULL DETECTION
// =====================================================

bool readBinFull() {

  int sensorValue = analogRead(IR_BIN_SENSOR_PIN);

  return sensorValue >= IR_BIN_FULL_ADC_THRESHOLD;

}

// =====================================================
// 12. WIFI CONNECTION
// =====================================================

void ensureWiFi() {

  if (WiFi.status() == WL_CONNECTED) {

    return;

  }

  stopMotors();

  autoStep = AUTO_IDLE;

  unsigned long now = millis();

  if (now - lastWifiAttemptMs < WIFI_RETRY_INTERVAL_MS &&
      lastWifiAttemptMs != 0) {

    return;

  }

  lastWifiAttemptMs = now;

  Serial.println("[WiFi] Connecting...");

  WiFi.mode(WIFI_STA);

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

}

// =====================================================
// 13. HTTP CONFIGURATION
// =====================================================

void beginHttp(
  HTTPClient& http,
  WiFiClient& plainClient,
  WiFiClientSecure& secureClient,
  const String& url
) {

  if (url.startsWith("https://")) {

    // Prototype only. Production should validate CA certificate.
    secureClient.setInsecure();

    http.begin(secureClient, url);

  }

  else {

    http.begin(plainClient, url);

  }

  http.setTimeout(5000);

  http.addHeader("x-device-id", DEVICE_ID);

  http.addHeader("x-device-token", DEVICE_TOKEN);

}

// =====================================================
// 14. COMMAND EXECUTION
// =====================================================

void executeCommandObject(JsonObjectConst cmd) {

  if (cmd.isNull()) return;

  const char* idRaw = cmd["id"] | "";
  const char* typeRaw = cmd["type"] | "";

  String cmdId = String(idRaw);
  String cmdType = String(typeRaw);

  if (cmdId.length() == 0 || cmdType.length() == 0) {

    return;

  }

  // Prevent duplicate commands
  if (cmdId == lastExecutedCommandId) {

    return;

  }

  lastExecutedCommandId = cmdId;

  Serial.println("[CMD] " + cmdType);

  JsonObjectConst payload = cmd["payload"];

  // STOP COMMAND
  if (cmdType == "stop") {

    stopMotors();

    autoStep = AUTO_IDLE;

    if (payload["emergency"] | false) {

      currentMode = "manual";

    }

    return;

  }

  // MODE COMMAND
  if (cmdType == "mode") {

    String nextMode = payload["mode"] | "manual";

    if (nextMode == "auto" && binFullState) {

      currentMode = "manual";

      stopMotors();

      return;

    }

    currentMode = (nextMode == "auto") ? "auto" : "manual";

    autoStep = AUTO_IDLE;

    if (currentMode == "manual") {

      stopMotors();

    }

    return;

  }

  // MOVEMENT COMMANDS
  if (
    cmdType == "forward" ||
    cmdType == "backward" ||
    cmdType == "left" ||
    cmdType == "right"
  ) {

    if (currentMode != "manual") {

      return;

    }

    int speed = payload["speed"].isNull()
                ? -1
                : payload["speed"].as<int>();

    driveMotors(cmdType, speed);

    return;

  }

  // ARM COMMAND
  if (cmdType == "arm") {

    int b = payload["base"] | currentBase;
    int s = payload["shoulder"] | currentShoulder;
    int e = payload["elbow"] | currentElbow;
    int g = payload["gripper"] | currentGripper;

    writeArm(b, s, e, g);

    return;

  }

}

// =====================================================
// 15. SERVER POLLING
// =====================================================

void pollServer() {

  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;

  WiFiClient plainClient;

  WiFiClientSecure secureClient;

  String url = String(API_BASE_URL) + "/api/device/poll";

  beginHttp(http, plainClient, secureClient, url);

  int code = http.GET();

  if (code == 200) {

    String body = http.getString();

#if ARDUINOJSON_VERSION_MAJOR >= 7
    JsonDocument doc;
#else
    StaticJsonDocument<1024> doc;
#endif

    DeserializationError error = deserializeJson(doc, body);

    if (!error) {

      String serverMode = doc["mode"] | "manual";

      if (serverMode == "manual") {

        if (currentMode == "auto") {

          stopMotors();

          autoStep = AUTO_IDLE;

        }

        currentMode = "manual";

      }

      else if (serverMode == "auto" && !binFullState) {

        currentMode = "auto";

      }

      if (!doc["command"].isNull()) {

        executeCommandObject(
          doc["command"].as<JsonObjectConst>()
        );

      }

    }

    else {

      Serial.println("[POLL] JSON Error");

    }

  }

  else {

    Serial.println("[POLL] HTTP Error: " + String(code));

  }

  http.end();

}

// =====================================================
// 16. TELEMETRY TO SERVER
// =====================================================

void sendTelemetry() {

  if (WiFi.status() != WL_CONNECTED) return;

  lastDistanceCm = readUltrasonicCm();

  binFullState = readBinFull();

  if (binFullState && currentMode == "auto") {

    currentMode = "manual";

    autoStep = AUTO_IDLE;

    stopMotors();

  }

#if ARDUINOJSON_VERSION_MAJOR >= 7
  JsonDocument outDoc;
#else
  StaticJsonDocument<256> outDoc;
#endif

  if (lastDistanceCm >= 0) {

    outDoc["distanceCm"] = lastDistanceCm;

  }

  else {

    outDoc["distanceCm"] = nullptr;

  }

  outDoc["binFull"] = binFullState;

  String jsonBody;

  serializeJson(outDoc, jsonBody);

  HTTPClient http;

  WiFiClient plainClient;

  WiFiClientSecure secureClient;

  String url = String(API_BASE_URL) + "/api/device/telemetry";

  beginHttp(http, plainClient, secureClient, url);

  http.addHeader("Content-Type", "application/json");

  int code = http.POST(jsonBody);

  if (code == 200) {

    String body = http.getString();

#if ARDUINOJSON_VERSION_MAJOR >= 7
    JsonDocument respDoc;
#else
    StaticJsonDocument<512> respDoc;
#endif

    if (!deserializeJson(respDoc, body)) {

      if (respDoc["forcedStop"] | false) {

        Serial.println("[SAFE] Forced stop");

        currentMode = "manual";

        autoStep = AUTO_IDLE;

        stopMotors();

      }

      if (!respDoc["command"].isNull()) {

        executeCommandObject(
          respDoc["command"].as<JsonObjectConst>()
        );

      }

    }

  }

  else {

    Serial.println("[TEL] HTTP Error: " + String(code));

  }

  http.end();

}

// =====================================================
// 17. AUTOMATIC DEMO MODE
// =====================================================

void runAutoDemoStep() {

  if (currentMode != "auto") return;

  if (binFullState) {

    currentMode = "manual";

    autoStep = AUTO_IDLE;

    stopMotors();

    return;

  }

  unsigned long now = millis();

  switch (autoStep) {

    case AUTO_IDLE: {

      float distance = readUltrasonicCm();

      if (distance > 0 &&
          distance <= AUTO_PICKUP_DISTANCE_CM) {

        Serial.println("[AUTO] Object detected");

        stopMotors();

        writeArm(90, 130, 145, 145);

        autoStep = AUTO_APPROACH_POSE;

        autoStepStartedMs = now;

      }

      else {

        driveMotors("forward");

      }

      break;

    }

    case AUTO_APPROACH_POSE:

      if (now - autoStepStartedMs >= 900) {

        writeArm(90, 130, 145, 25);

        autoStep = AUTO_CLOSE_CLAW;

        autoStepStartedMs = now;

      }

      break;

    case AUTO_CLOSE_CLAW:

      if (now - autoStepStartedMs >= 700) {

        writeArm(90, 45, 25, 25);

        autoStep = AUTO_LIFT_TO_BIN;

        autoStepStartedMs = now;

      }

      break;

    case AUTO_LIFT_TO_BIN:

      if (now - autoStepStartedMs >= 1000) {

        writeArm(90, 45, 25, 145);

        autoStep = AUTO_DROP_CLAW;

        autoStepStartedMs = now;

      }

      break;

    case AUTO_DROP_CLAW:

      if (now - autoStepStartedMs >= 700) {

        writeArm(90, 90, 90, 45);

        autoStep = AUTO_RETURN_HOME;

        autoStepStartedMs = now;

      }

      break;

    case AUTO_RETURN_HOME:

      if (now - autoStepStartedMs >= 800) {

        autoStep = AUTO_IDLE;

      }

      break;

  }

}

// =====================================================
// 18. SETUP
// =====================================================

void setup() {

  Serial.begin(115200);

  delay(200);

  Serial.println();

  Serial.println("================================");

  Serial.println(" SMART E-WASTE COLLECTOR");

  Serial.println(" ESP8266 FIRMWARE v1.2");

  Serial.println("================================");

  // PWM INITIALIZATION
  analogWriteRange(1023);

  analogWriteFreq(1000);

  // MOTOR PINS
  pinMode(L298N_LEFT_ENA, OUTPUT);

  pinMode(L298N_LEFT_IN1, OUTPUT);

  pinMode(L298N_LEFT_IN2, OUTPUT);

  pinMode(L298N_RIGHT_ENB, OUTPUT);

  pinMode(L298N_RIGHT_IN3, OUTPUT);

  pinMode(L298N_RIGHT_IN4, OUTPUT);

  stopMotors();

  // SENSOR PINS
  pinMode(ULTRASONIC_TRIG_PIN, OUTPUT);

  pinMode(ULTRASONIC_ECHO_PIN, INPUT);

  pinMode(IR_BIN_SENSOR_PIN, INPUT);

  // SERVO INITIALIZATION
  servoBase.attach(SERVO_BASE_PIN, 500, 2400);

  servoShoulder.attach(SERVO_SHOULDER_PIN, 500, 2400);

  servoElbow.attach(SERVO_ELBOW_PIN, 500, 2400);

  servoGripper.attach(SERVO_GRIPPER_PIN, 500, 2400);

  writeArm(90, 90, 90, 45);

  // WIFI
  ensureWiFi();

}

// =====================================================
// 19. MAIN LOOP
// =====================================================

void loop() {

  ensureWiFi();

  // CHECK BIN SENSOR
  bool currentBin = readBinFull();

  if (currentBin && !binFullState) {

    binFullState = true;

    if (currentMode == "auto") {

      currentMode = "manual";

      autoStep = AUTO_IDLE;

      stopMotors();

    }

    sendTelemetry();

    lastTelemetryMs = millis();

  }

  // MOTOR SAFETY TIMEOUT
  if (
    currentMode == "manual" &&
    activeDriveState != "stop"
  ) {

    if (
      millis() - lastDriveRefreshMs >
      DRIVE_COMMAND_TIMEOUT_MS
    ) {

      Serial.println("[SAFE] Motor timeout");

      stopMotors();

    }

  }

  unsigned long now = millis();

  // SERVER POLLING
  if (now - lastPollMs >= POLL_INTERVAL_MS) {

    lastPollMs = now;

    pollServer();

  }

  // TELEMETRY
  if (now - lastTelemetryMs >= TELEMETRY_INTERVAL_MS) {

    lastTelemetryMs = now;

    sendTelemetry();

  }

  // AUTOMATIC MODE
  runAutoDemoStep();

  delay(20);

}
