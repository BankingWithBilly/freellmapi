import { randomBytes } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";

const freeRoot = process.env.FREELLMAPI_DIR;
const omniRoot = process.env.OMNIROUTE_DIR;
if (!freeRoot || !omniRoot) throw new Error("Gateway checkout paths are required.");

const freeModel = "upstage/solar-mini-4-5-free";
const omniModel = "aihorde/koboldcpp/Apertus-v1.5-8B";
const omniLocalApiKey = randomBytes(32).toString("hex");

const freeConfig = {
  keys: [],
  models: [{
    platform: "kilo",
    modelId: freeModel,
    displayName: "Radio free fallback: Solar Mini",
    fallbackEnabled: false,
  }],
  fallback: [],
  routing: { strategy: "balanced" },
};

const freeConfigPath = path.join(freeRoot, "radio-writer-config.json");
await writeFile(freeConfigPath, JSON.stringify(freeConfig), { mode: 0o600 });
await chmod(freeConfigPath, 0o600);

const freeEnv = [
  "HOST_BIND=127.0.0.1",
  "PORT=3001",
  `FREEAPI_ENCRYPTION_KEY=${randomBytes(32).toString("hex")}`,
  "MODEL_PROBE_ENABLED=0",
  "",
].join("\n");
await writeFile(path.join(freeRoot, ".env"), freeEnv, { mode: 0o600 });

const freeComposeOverride = [
  "services:",
  "  freellmapi:",
  "    environment:",
  "      FREEAPI_CONFIG_PATH: /tmp/radio-writer-config.json",
  "      ENCRYPTION_KEY: ${FREEAPI_ENCRYPTION_KEY}",
  "      MODEL_PROBE_ENABLED: \"0\"",
  "    volumes:",
  "      - ./radio-writer-config.json:/tmp/radio-writer-config.json:ro",
  "",
].join("\n");
await writeFile(path.join(freeRoot, "radio-writer.compose.yml"), freeComposeOverride, { mode: 0o600 });

const omniEnv = [
  "APP_BIND_HOST=127.0.0.1",
  "DASHBOARD_PORT=20128",
  "API_PORT=20129",
  "LIVE_WS_PORT=20132",
  "PORT=20128",
  "REQUIRE_API_KEY=true",
  "OMNIROUTE_PROVIDER_ENV_KEYS=true",
  `OMNIROUTE_SELF_HOSTED_API_KEY=${omniLocalApiKey}`,
  "AI_HORDE_API_KEY=0000000000",
  "",
].join("\n");
await writeFile(path.join(omniRoot, ".env"), omniEnv, { mode: 0o600 });

console.log(`::add-mask::${omniLocalApiKey}`);
console.log("Prepared loopback-only gateways with only keyless free routes.");
