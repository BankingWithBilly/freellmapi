import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

export const MAX_ASSIGNMENTS = 16;
export const DEFAULT_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

export const FREE_RADIO_MODELS = Object.freeze({
  freellmapi: "upstage/solar-mini-4-5-free",
  omniroute: "aihorde/koboldcpp/Apertus-v1.5-8B",
});

const PROVIDERS = Object.freeze({
  freellmapi: "github-freellmapi",
  omniroute: "github-omniroute",
});

const API_COOLDOWN_MS = 60_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export function normalizeApiBase(value) {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("The Radio writer API must use HTTPS.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("The Radio writer API URL must not contain credentials or query parameters.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/api$/i, "");
  return url.toString().replace(/\/+$/, "");
}

export function extractText(body) {
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map(part => typeof part?.text === "string" ? part.text : "")
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

export function parseDraft(text) {
  if (typeof text !== "string") return null;
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    if (typeof parsed?.headline !== "string" || typeof parsed?.script !== "string") return null;
    const headline = parsed.headline.trim().slice(0, 240);
    const script = parsed.script.trim().slice(0, 16_000);
    return headline && script ? { headline, script } : null;
  } catch {
    return null;
  }
}

export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null;
  const seconds = Number(value);
  const parsed = Number.isFinite(seconds)
    ? now + Math.max(0, seconds) * 1000
    : Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(Math.min(parsed, now + MAX_RETRY_AFTER_MS)).toISOString();
}

function isLoopbackGatewayUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function createFreeGateways(env = process.env) {
  const freeApiKey = env.FREEAPI_UNIFIED_API_KEY?.trim();
  const omniRouteKey = env.OMNIROUTE_SELF_HOSTED_API_KEY?.trim();
  if (!freeApiKey || !omniRouteKey) {
    throw new Error("Both temporary local gateway API keys must be present.");
  }

  return [
    {
      name: PROVIDERS.freellmapi,
      url: "http://127.0.0.1:3001/v1/chat/completions",
      model: FREE_RADIO_MODELS.freellmapi,
      apiKey: freeApiKey,
      minIntervalMs: 19_000,
    },
    {
      name: PROVIDERS.omniroute,
      url: "http://127.0.0.1:20129/v1/chat/completions",
      model: FREE_RADIO_MODELS.omniroute,
      apiKey: omniRouteKey,
      minIntervalMs: 0,
    },
  ];
}

function uuidAttempt(provider, outcome, startedAt, now, details = {}) {
  return {
    externalAttemptId: randomUUID(),
    provider,
    outcome,
    durationMs: Math.max(0, now() - startedAt),
    ...details,
  };
}

function cooldownUntil(status, provider, now) {
  const value = status?.cooldowns?.[provider];
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > now ? parsed : null;
}

function enqueueByProvider(tails, provider, callback) {
  const previous = tails.get(provider) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(callback);
  const settled = current.then(() => undefined, () => undefined);
  tails.set(provider, settled);
  return current.finally(() => {
    if (tails.get(provider) === settled) tails.delete(provider);
  });
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function createRadioWriterWorker({
  apiBase,
  apiToken,
  gateways,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxAssignments = MAX_ASSIGNMENTS,
} = {}) {
  const normalizedApiBase = apiBase ? normalizeApiBase(apiBase) : null;
  const gatewayList = gateways ?? createFreeGateways();
  if (!gatewayList.length || gatewayList.some(gateway => !isLoopbackGatewayUrl(gateway.url))) {
    throw new Error("Writer gateways must use loopback-only HTTP endpoints.");
  }
  const providerTails = new Map();
  const nextAllowedAt = new Map();
  const localCooldowns = new Map();

  function requireApiConfig() {
    if (!normalizedApiBase || !apiToken?.trim()) {
      throw new Error("The Radio writer API URL and token are required for queue writing.");
    }
  }

  function apiUrl(path) {
    return `${normalizedApiBase}/api/broadcast/radio-writer-jobs/${path}`;
  }

  async function requestJson(url, options = {}, timeoutMs = requestTimeoutMs) {
    const headers = {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    };
    const response = await fetchImpl(url, {
      ...options,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { response, body: await readJson(response) };
  }

  function apiHeaders(extra = {}) {
    return { Authorization: `Bearer ${apiToken}`, ...extra };
  }

  function makeCooldownAttempt(gateway, until) {
    return uuidAttempt(
      gateway.name,
      "cooldown_skipped",
      now(),
      now,
      {
        model: gateway.model,
        cooldownUntil: new Date(until).toISOString(),
        rejectionCode: "provider_cooldown",
      },
    );
  }

  async function callGateway(gateway, task, status) {
    return enqueueByProvider(providerTails, gateway.name, async () => {
      const startedAt = now();
      const serverCooldown = cooldownUntil(status, gateway.name, startedAt) ?? 0;
      const localCooldown = localCooldowns.get(gateway.name) ?? 0;
      const coolingUntil = Math.max(serverCooldown, localCooldown);
      if (coolingUntil > now()) {
        return {
          draft: null,
          attempt: makeCooldownAttempt(gateway, coolingUntil),
        };
      }

      const pacingWait = Math.max(0, (nextAllowedAt.get(gateway.name) ?? 0) - now());
      if (pacingWait > 0) await sleep(pacingWait);
      nextAllowedAt.set(gateway.name, now() + Math.max(0, gateway.minIntervalMs ?? 0));

      let response;
      let body;
      try {
        ({ response, body } = await requestJson(gateway.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${gateway.apiKey}`,
          },
          body: JSON.stringify({
            model: gateway.model,
            messages: [
              { role: "system", content: task.system },
              { role: "user", content: task.user },
            ],
            temperature: 0.45,
            max_tokens: 900,
            stream: false,
          }),
        }));
      } catch (error) {
        const timeout = error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");
        return {
          draft: null,
          attempt: uuidAttempt(
            gateway.name,
            timeout ? "timeout" : "transport_error",
            startedAt,
            now,
            { model: gateway.model, rejectionCode: timeout ? "provider_timeout" : "transport_error" },
          ),
        };
      }

      if (response.status === 429) {
        const parsed = parseRetryAfter(response.headers.get("retry-after"), now());
        const until = parsed ? Date.parse(parsed) : now() + API_COOLDOWN_MS;
        localCooldowns.set(gateway.name, until);
        return {
          draft: null,
          attempt: uuidAttempt(
            gateway.name,
            "rate_limited",
            startedAt,
            now,
            {
              model: typeof body?.model === "string" ? body.model : gateway.model,
              httpStatus: 429,
              cooldownUntil: new Date(until).toISOString(),
              rejectionCode: "http_429",
            },
          ),
        };
      }

      if (!response.ok) {
        return {
          draft: null,
          attempt: uuidAttempt(
            gateway.name,
            "http_error",
            startedAt,
            now,
            {
              model: typeof body?.model === "string" ? body.model : gateway.model,
              httpStatus: response.status,
              rejectionCode: `http_${response.status}`,
            },
          ),
        };
      }

      const draft = parseDraft(extractText(body));
      if (!draft) {
        return {
          draft: null,
          attempt: uuidAttempt(
            gateway.name,
            "no_content",
            startedAt,
            now,
            {
              model: typeof body?.model === "string" ? body.model : gateway.model,
              httpStatus: response.status,
              rejectionCode: "missing_or_invalid_json_draft",
            },
          ),
        };
      }

      return {
        draft,
        attempt: uuidAttempt(
          gateway.name,
          "draft_accepted",
          startedAt,
          now,
          {
            model: typeof body?.model === "string" ? body.model : gateway.model,
            httpStatus: response.status,
          },
        ),
      };
    });
  }

  async function releaseLease(lease, attempts, reason) {
    try {
      const { response } = await requestJson(apiUrl("release"), {
        method: "POST",
        headers: apiHeaders({ "X-Radio-Lease-Token": lease.leaseToken }),
        body: JSON.stringify({ leaseId: lease.leaseId, reason, attempts }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async function completeLease(lease, chosen, attempts) {
    const body = {
      leaseId: lease.leaseId,
      idempotencyKey: randomUUID(),
      acceptedAttemptId: chosen.attempt.externalAttemptId,
      headline: chosen.draft.headline,
      script: chosen.draft.script,
      attempts,
    };
    const headers = apiHeaders({ "X-Radio-Lease-Token": lease.leaseToken });

    for (let retry = 0; retry < 2; retry += 1) {
      try {
        const { response, body: responseBody } = await requestJson(apiUrl("complete"), {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        if (response.ok) {
          return {
            accepted: true,
            duplicate: responseBody?.duplicate === true,
            segmentId: responseBody?.segmentId,
          };
        }
        if (response.status === 422) return { accepted: false, rejected: true };
        if (response.status === 409 || response.status === 404) {
          return { accepted: false, expired: true };
        }
        if (response.status < 500) return { accepted: false, terminal: true };
      } catch {
        // Reusing the same idempotency key makes an uncertain retry safe.
      }
    }
    return { accepted: false, terminal: false };
  }

  async function processLease(lease, leaseIndex, status) {
    const attempts = [];
    const available = [];
    for (const gateway of gatewayList) {
      const until = Math.max(
        cooldownUntil(status, gateway.name, now()) ?? 0,
        localCooldowns.get(gateway.name) ?? 0,
      );
      if (until > now()) attempts.push(makeCooldownAttempt(gateway, until));
      else available.push(gateway);
    }

    if (available.length === 0) {
      const released = await releaseLease(lease, attempts, "all_free_gateways_cooling_down");
      return { accepted: false, rejected: false, released };
    }

    const primary = available[leaseIndex % available.length];
    const routeOrder = [primary, ...available.filter(gateway => gateway.name !== primary.name)];
    let chosen = null;
    for (const gateway of routeOrder) {
      const result = await callGateway(gateway, lease.task, status);
      attempts.push(result.attempt);
      if (result.draft) {
        chosen = { draft: result.draft, attempt: result.attempt };
        break;
      }
    }

    if (!chosen) {
      const released = await releaseLease(lease, attempts, "all_free_gateways_failed");
      return { accepted: false, rejected: false, released };
    }

    const completion = await completeLease(lease, chosen, attempts);
    if (completion.accepted) return { accepted: true, rejected: false, released: false };
    if (completion.rejected) return { accepted: false, rejected: true, released: false };
    if (completion.expired) return { accepted: false, rejected: false, released: false };
    const released = await releaseLease(lease, attempts, "completion_failed_or_unknown");
    return { accepted: false, rejected: false, released };
  }

  async function runOnce() {
    requireApiConfig();
    const statusResult = await requestJson(apiUrl("status"), {
      headers: apiHeaders(),
    });
    if (!statusResult.response.ok) {
      throw new Error(`Radio writer status returned HTTP ${statusResult.response.status}.`);
    }
    const status = statusResult.body ?? {};
    const availableNow = gatewayList.some(gateway =>
      (cooldownUntil(status, gateway.name, now()) ?? 0) <= now() &&
      (localCooldowns.get(gateway.name) ?? 0) <= now());
    if (!availableNow) {
      return {
        claimed: 0,
        accepted: 0,
        rejected: 0,
        released: 0,
        waitingForCooldown: true,
      };
    }

    const claimResult = await requestJson(apiUrl("claim"), {
      method: "POST",
      headers: apiHeaders(),
      body: JSON.stringify({ count: Math.min(MAX_ASSIGNMENTS, maxAssignments) }),
    });
    if (!claimResult.response.ok) {
      throw new Error(`Radio writer claim returned HTTP ${claimResult.response.status}.`);
    }
    const leases = Array.isArray(claimResult.body?.leases) ? claimResult.body.leases : [];
    const results = await Promise.all(leases.map((lease, index) => processLease(lease, index, status)));
    return {
      claimed: leases.length,
      accepted: results.filter(result => result.accepted).length,
      rejected: results.filter(result => result.rejected).length,
      released: results.filter(result => result.released).length,
      waitingForCooldown: false,
    };
  }

  async function runSmoke() {
    const task = {
      system: "Return only a JSON object with string fields headline and script.",
      user: 'Return exactly this JSON: {"headline":"Gateway check","script":"The free gateway test succeeded."}',
    };
    const results = await Promise.all(gatewayList.map(async gateway => {
      const result = await callGateway(gateway, task, { cooldowns: {} });
      return {
        provider: gateway.name,
        model: gateway.model,
        ok: Boolean(result.draft),
        outcome: result.attempt.outcome,
        httpStatus: result.attempt.httpStatus ?? null,
        responseCharacters: result.draft?.script.length ?? 0,
      };
    }));
    return { providers: results };
  }

  async function runContinuous({
    durationMs,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    reserveMs = 13 * 60_000,
    shouldStop = () => false,
    onBatch = () => {},
  }) {
    const deadline = now() + durationMs;
    const total = { claimed: 0, accepted: 0, rejected: 0, released: 0 };
    while (!shouldStop() && now() + reserveMs < deadline) {
      const batch = await runOnce();
      total.claimed += batch.claimed;
      total.accepted += batch.accepted;
      total.rejected += batch.rejected;
      total.released += batch.released;
      onBatch(batch);
      if (batch.claimed === 0) {
        await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now() - reserveMs)));
      }
    }
    return total;
  }

  return { runOnce, runSmoke, runContinuous };
}

async function main() {
  const mode = process.env.RADIO_WRITER_MODE ?? "smoke";
  const gateways = createFreeGateways();
  const worker = createRadioWriterWorker({
    apiBase: process.env.BWB_RADIO_WRITER_API_BASE_URL,
    apiToken: process.env.BWB_RADIO_WRITER_TOKEN,
    gateways,
  });

  if (mode === "smoke") {
    const result = await worker.runSmoke();
    console.log(JSON.stringify({ mode, ...result }));
    if (result.providers.some(provider => !provider.ok)) process.exitCode = 1;
    return;
  }

  if (mode === "batch") {
    const result = await worker.runOnce();
    console.log(JSON.stringify({ mode, ...result }));
    return;
  }

  if (mode !== "continuous") throw new Error("RADIO_WRITER_MODE must be smoke, batch, or continuous.");
  const minutes = Number(process.env.RADIO_WRITER_RUNTIME_MINUTES ?? "335");
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 345) {
    throw new Error("RADIO_WRITER_RUNTIME_MINUTES must be between 1 and 345.");
  }
  let stopping = false;
  process.once("SIGINT", () => { stopping = true; });
  process.once("SIGTERM", () => { stopping = true; });
  const result = await worker.runContinuous({
    durationMs: minutes * 60_000,
    shouldStop: () => stopping,
    onBatch: batch => {
      if (batch.claimed > 0 || batch.waitingForCooldown) {
        console.log(JSON.stringify({ mode, ...batch }));
      }
    },
  });
  console.log(JSON.stringify({ mode, finished: true, ...result }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({
      error: error instanceof Error ? error.message : "Radio writer job failed.",
    }));
    process.exitCode = 1;
  });
}
