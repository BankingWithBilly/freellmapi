import { randomBytes } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";

const freeRoot = process.env.FREELLMAPI_DIR;
const omniRoot = process.env.OMNIROUTE_DIR;
if (!freeRoot || !omniRoot) throw new Error("Gateway checkout paths are required");
const freeModel = process.env.RADIO_FREELLMAPI_MODEL?.trim();
const omniModel = process.env.RADIO_OMNIROUTE_MODEL?.trim();
if (!freeModel || freeModel.toLowerCase() === "auto") {
  throw new Error("RADIO_FREELLMAPI_MODEL must name one explicit model");
}
if (!omniModel || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:/-]*$/i.test(omniModel)) {
  throw new Error("RADIO_OMNIROUTE_MODEL must be an explicit provider/model route");
}

let freeConfig;
let omniKeys;
try {
  freeConfig = JSON.parse(process.env.FREEAPI_CONFIG_JSON ?? "");
  omniKeys = JSON.parse(process.env.OMNIROUTE_PROVIDER_KEYS_JSON ?? "{}");
} catch {
  throw new Error("Gateway configuration secrets must contain valid JSON");
}
if (!freeConfig || typeof freeConfig !== "object" || Array.isArray(freeConfig)) {
  throw new Error("FREEAPI_CONFIG_JSON must be a JSON object");
}
if (Object.hasOwn(freeConfig, "license")) {
  throw new Error("FreeLLMAPI license activation is not allowed for this writer");
}
if (!Array.isArray(freeConfig.models)) {
  throw new Error("FREEAPI_CONFIG_JSON must include an explicit models array");
}
const selectedModels = freeConfig.models.filter(model => model?.modelId === freeModel);
if (selectedModels.length !== 1 || selectedModels[0].enabled === false) {
  throw new Error("FREEAPI_CONFIG_JSON must define the selected model exactly once and enable it");
}
const selectedFreeModel = selectedModels[0];
if (typeof selectedFreeModel.platform !== "string" || !selectedFreeModel.platform) {
  throw new Error("The selected FreeLLMAPI model must include its platform");
}
if (selectedFreeModel.platform === "custom" || freeConfig.customProviders?.length) {
  throw new Error("Custom-provider routes are not enabled for this pilot");
}
if (freeConfig.fallback?.some(entry => entry?.enabled !== false)) {
  throw new Error("Remove enabled FreeLLMAPI fallback routes; the pilot uses one explicit free model");
}

const filteredFreeConfig = {
  ...freeConfig,
  models: [{ ...selectedFreeModel, fallbackEnabled: false }],
  keys: Array.isArray(freeConfig.keys)
    ? freeConfig.keys.filter(key => key?.platform === selectedFreeModel.platform)
    : [],
  fallback: [],
};
delete filteredFreeConfig.license;
delete filteredFreeConfig.admin;
delete filteredFreeConfig.customProviders;

if (!omniKeys || typeof omniKeys !== "object" || Array.isArray(omniKeys)) {
  throw new Error("OMNIROUTE_PROVIDER_KEYS_JSON must be a JSON object");
}
const omniProvider = omniModel.split("/", 1)[0].toUpperCase().replace(/[^A-Z0-9]/g, "_");
const omniProviderKeyName = `${omniProvider}_API_KEY`;
const providerKey = omniKeys[omniProviderKeyName];
if (providerKey !== undefined &&
    (typeof providerKey !== "string" || !providerKey.trim() || /[\r\n]/.test(providerKey))) {
  throw new Error("OmniRoute provider keys must be non-empty, single-line strings");
}

const freeConfigPath = path.join(freeRoot, "radio-writer-config.json");
await writeFile(freeConfigPath, JSON.stringify(filteredFreeConfig), { mode: 0o600 });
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

const quoteEnv = value => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const omniEnv = [
  "APP_BIND_HOST=127.0.0.1",
  "DASHBOARD_PORT=20128",
  "API_PORT=20129",
  "LIVE_WS_PORT=20132",
  "PORT=20128",
  "REQUIRE_API_KEY=true",
  "OMNIROUTE_PROVIDER_ENV_KEYS=true",
  `OMNIROUTE_SELF_HOSTED_API_KEY=${quoteEnv(process.env.OMNIROUTE_SELF_HOSTED_API_KEY ?? "")}`,
  ...(providerKey ? [`${omniProviderKeyName}=${quoteEnv(providerKey)}`] : []),
  "",
].join("\n");
if (!process.env.OMNIROUTE_SELF_HOSTED_API_KEY?.trim()) {
  throw new Error("OMNIROUTE_SELF_HOSTED_API_KEY is required");
}
await writeFile(path.join(omniRoot, ".env"), omniEnv, { mode: 0o600 });

console.log("Prepared loopback-only gateway configuration for the explicitly selected models.");
