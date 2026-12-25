import { randomUUID } from "node:crypto";

const required = [
  "BWB_RADIO_WRITER_API_BASE_URL",
  "BWB_RADIO_WRITER_TOKEN",
  "RADIO_FREELLMAPI_MODEL",
  "RADIO_OMNIROUTE_MODEL",
  "FREEAPI_UNIFIED_API_KEY",
  "OMNIROUTE_SELF_HOSTED_API_KEY",
];
for (const name of required) {
  if (!process.env[name]?.trim()) throw new Error(`Missing required setting: ${name}`);
}

const baseUrl = process.env.BWB_RADIO_WRITER_API_BASE_URL.trim()
  .replace(/\/+$/, "")
  .replace(/\/api$/i, "");
const apiBase = `${baseUrl}/api/broadcast/radio-writer-jobs`;
const bwbToken = process.env.BWB_RADIO_WRITER_TOKEN;
const MAX_ASSIGNMENTS = 16;
const REQUEST_TIMEOUT_MS = 90_000;

function writerApi(path) {
  return `${apiBase}/${path}`;
}

async function fetchJson(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { response, body };
}

function apiHeaders(extra = {}) {
  return { Authorization: `Bearer ${bwbToken}`, ...extra };
}

function attempt(provider, outcome, startedAt, details = {}) {
  return {
    externalAttemptId: randomUUID(),
    provider,
    outcome,
    durationMs: Math.max(0, Date.now() - startedAt),
    ...details,
  };
}

function retryAfterDate(response) {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  const parsed = Number.isFinite(seconds)
    ? Date.now() + Math.max(0, seconds) * 1000
    : Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(Math.min(parsed, Date.now() + 24 * 60 * 60 * 1000)).toISOString();
}

function extractText(body) {
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content.map(part => typeof part?.text === "string" ? part.text : "")
      .filter(Boolean).join("\n").trim();
  }
  return "";
}

function parseDraft(text) {
  const unfenced = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1));
    if (typeof parsed?.headline !== "string" || typeof parsed?.script !== "string") return null;
    const headline = parsed.headline.trim().slice(0, 240);
    const script = parsed.script.trim().slice(0, 16_000);
    return headline && script ? { headline, script } : null;
  } catch {
    return null;
  }
}

function cooldownFor(status, provider) {
  const until = status?.cooldowns?.[provider];
  if (typeof until !== "string") return null;
  const parsed = Date.parse(until);
  return Number.isFinite(parsed) && parsed > Date.now() ? until : null;
}

async function callGateway(lease, gateway) {
  const startedAt = Date.now();
  const headers = { "Content-Type": "application/json" };
  const apiKey = gateway.name === "github-freellmapi"
    ? process.env.FREEAPI_UNIFIED_API_KEY
    : process.env.OMNIROUTE_SELF_HOSTED_API_KEY;
  headers.Authorization = `Bearer ${apiKey}`;
  let response;
  let body;
  try {
    ({ response, body } = await fetchJson(gateway.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: gateway.model,
        messages: [
          { role: "system", content: lease.task.system },
          { role: "user", content: lease.task.user },
        ],
        temperature: 0.45,
        max_tokens: 900,
        stream: false,
      }),
    }));
  } catch (error) {
    const outcome = error?.name === "TimeoutError" || error?.name === "AbortError"
      ? "timeout"
      : "transport_error";
    return {
      result: null,
      attempt: attempt(gateway.name, outcome, startedAt, {
        model: gateway.model,
        rejectionCode: outcome,
      }),
    };
  }

  if (response.status === 429) {
    const cooldownUntil = retryAfterDate(response);
    return {
      result: null,
      attempt: attempt(gateway.name, "rate_limited", startedAt, {
        model: gateway.model,
        httpStatus: 429,
        cooldownUntil,
        rejectionCode: "http_429",
      }),
    };
  }
  if (!response.ok) {
    return {
      result: null,
      attempt: attempt(gateway.name, "http_error", startedAt, {
        model: gateway.model,
        httpStatus: response.status,
        rejectionCode: `http_${response.status}`,
      }),
    };
  }

  const draft = parseDraft(extractText(body));
  if (!draft) {
    return {
      result: null,
      attempt: attempt(gateway.name, "no_content", startedAt, {
        model: body?.model || gateway.model,
        httpStatus: response.status,
        rejectionCode: "missing_or_invalid_json_draft",
      }),
    };
  }

  return {
    result: draft,
    attempt: attempt(gateway.name, "draft_accepted", startedAt, {
      model: typeof body?.model === "string" ? body.model : gateway.model,
      httpStatus: response.status,
    }),
  };
}

async function releaseLease(lease, attempts, reason) {
  try {
    const { response } = await fetchJson(writerApi("release"), {
      method: "POST",
      headers: apiHeaders({ "X-Radio-Lease-Token": lease.leaseToken }),
      body: JSON.stringify({
        leaseId: lease.leaseId,
        reason,
        attempts,
      }),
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
      const { response, body: responseBody } = await fetchJson(writerApi("complete"), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      if (response.ok) return { accepted: true, segmentId: responseBody?.segmentId };
      if (response.status === 422) return { accepted: false, rejected: true };
      if (response.status !== 500 && response.status !== 502 && response.status !== 503 && response.status !== 504) {
        return { accepted: false, terminal: true };
      }
    } catch {
      // Retry the exact same idempotent completion after an uncertain network result.
    }
  }
  return { accepted: false, terminal: false };
}

const gateways = [
  {
    name: "github-freellmapi",
    url: "http://127.0.0.1:3001/v1/chat/completions",
    model: process.env.RADIO_FREELLMAPI_MODEL.trim(),
  },
  {
    name: "github-omniroute",
    url: "http://127.0.0.1:20129/v1/chat/completions",
    model: process.env.RADIO_OMNIROUTE_MODEL.trim(),
  },
];

const statusResult = await fetchJson(writerApi("status"), { headers: apiHeaders() });
if (!statusResult.response.ok) throw new Error(`BWB status request failed: HTTP ${statusResult.response.status}`);
const status = statusResult.body;
const claimResult = await fetchJson(writerApi("claim"), {
  method: "POST",
  headers: apiHeaders(),
  body: JSON.stringify({ count: MAX_ASSIGNMENTS }),
});
if (!claimResult.response.ok) throw new Error(`BWB claim request failed: HTTP ${claimResult.response.status}`);
const leases = Array.isArray(claimResult.body?.leases) ? claimResult.body.leases : [];
let accepted = 0;
    let rejected = 0;
    let released = 0;
    let fallbackAttempts = 0;
    const primaryAssignments = Object.fromEntries(gateways.map(gateway => [gateway.name, 0]));

    await Promise.all(leases.map(async (lease, leaseIndex) => {
      const attempts = [];
      const available = [];
      for (const gateway of gateways) {
        const cooldownUntil = cooldownFor(status, gateway.name);
        if (cooldownUntil) {
          attempts.push(attempt(gateway.name, "cooldown_skipped", Date.now(), {
            model: gateway.model,
            cooldownUntil,
            rejectionCode: "stored_gateway_cooldown",
          }));
        } else {
          available.push(gateway);
        }
      }

      const primary = available.length > 1
        ? available[leaseIndex % available.length]
        : available[0];
      if (!primary) {
        if (await releaseLease(lease, attempts, "all_configured_gateways_cooling_down")) released += 1;
        return;
      }

      primaryAssignments[primary.name] += 1;
      const routeOrder = [primary, ...available.filter(gateway => gateway.name !== primary.name)];
      let chosen = null;
      for (const [routeIndex, gateway] of routeOrder.entries()) {
        if (routeIndex > 0) fallbackAttempts += 1;
        const result = await callGateway(lease, gateway);
        attempts.push(result.attempt);
        if (result.result) {
          chosen = { draft: result.result, attempt: result.attempt };
          break;
        }
      }

      if (!chosen) {
        if (await releaseLease(lease, attempts, "all_configured_gateways_failed")) released += 1;
        return;
      }

      const completion = await completeLease(lease, chosen, attempts);
      if (completion.accepted) {
        accepted += 1;
        return;
      }
      if (completion.rejected) {
        rejected += 1;
        return;
      }
      if (!completion.terminal && await releaseLease(lease, attempts, "completion_result_unknown")) {
        released += 1;
      }
    }));
    
console.log(JSON.stringify({
  claimed: leases.length,
  insertedQueuedNotLive: accepted,
  rejectedByBwbValidation: rejected,
  releasedBackToBwb: released,
  primaryAssignments,
  fallbackAttempts,
  maxConcurrentAssignments: MAX_ASSIGNMENTS,
}));
