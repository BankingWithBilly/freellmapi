import test from "node:test";
import assert from "node:assert/strict";
import {
  createFreeGateways,
  createRadioWriterWorker,
  FREE_RADIO_MODELS,
  normalizeApiBase,
  parseDraft,
} from "./radio-writer-job.mjs";

const gatewayOne = {
  name: "github-freellmapi",
  url: "http://127.0.0.1:3001/v1/chat/completions",
  model: FREE_RADIO_MODELS.freellmapi,
  apiKey: "local-free-key",
  minIntervalMs: 0,
};
const gatewayTwo = {
  name: "github-omniroute",
  url: "http://127.0.0.1:20129/v1/chat/completions",
  model: FREE_RADIO_MODELS.omniroute,
  apiKey: "local-omni-key",
  minIntervalMs: 0,
};

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function lease(id = "lease-1") {
  return {
    leaseId: id,
    leaseToken: `lease-token-${id}`,
    task: { system: "Write a source-bound update.", user: "Write the assigned post." },
  };
}

function setupWorker(fetchImpl, overrides = {}) {
  return createRadioWriterWorker({
    apiBase: "https://radio.example.test",
    apiToken: "test-api-token",
    gateways: [gatewayOne, gatewayTwo],
    fetchImpl,
    sleep: async () => {},
    now: () => 1_800_000_000_000,
    ...overrides,
  });
}

test("restricts production defaults to the two approved free models", () => {
  const gateways = createFreeGateways({
    FREEAPI_UNIFIED_API_KEY: "ephemeral-free-local-key",
    OMNIROUTE_SELF_HOSTED_API_KEY: "ephemeral-omni-local-key",
  });
  assert.deepEqual(gateways.map(gateway => gateway.model), [
    "upstage/solar-mini-4-5-free",
    "aihorde/koboldcpp/Apertus-v1.5-8B",
  ]);
  assert.ok(gateways.every(gateway => gateway.url.startsWith("http://127.0.0.1:")));
  assert.throws(() => createFreeGateways({}), /temporary local gateway API keys/);
});

test("normalizes the API root and rejects non-HTTPS external URLs", () => {
  assert.equal(normalizeApiBase("https://radio.example.test/api/"), "https://radio.example.test");
  assert.throws(() => normalizeApiBase("http://radio.example.test"), /HTTPS/);
});

test("parses bounded JSON drafts and rejects missing fields", () => {
  assert.deepEqual(
    parseDraft('prefix ```json\n{"headline":"  Market update  ","script":"  New facts.  "}\n```'),
    { headline: "Market update", script: "New facts." },
  );
  assert.equal(parseDraft('{"headline":"Missing script"}'), null);
});

test("claims at most 16, then completes through the queue API", async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    seen.push({ target, init });
    if (target.endsWith("/status")) return jsonResponse({ cooldowns: {} });
    if (target.endsWith("/claim")) {
      assert.equal(JSON.parse(init.body).count, 16);
      return jsonResponse({ leases: [lease()] });
    }
    if (target.startsWith(gatewayOne.url)) {
      return jsonResponse({
        model: gatewayOne.model,
        choices: [{ message: { content: '{"headline":"Assigned update","script":"Source-backed details."}' } }],
      });
    }
    if (target.endsWith("/complete")) return jsonResponse({ segmentId: "segment-1" }, 201);
    throw new Error(`Unexpected request: ${target}`);
  };

  const result = await setupWorker(fetchImpl, { maxAssignments: 99 }).runOnce();
  assert.deepEqual(result, {
    claimed: 1,
    accepted: 1,
    rejected: 0,
    released: 0,
    waitingForCooldown: false,
  });
  const claimCall = seen.find(call => call.target.endsWith("/claim"));
  assert.equal(claimCall.init.headers.Authorization, "Bearer test-api-token");
  const completion = JSON.parse(seen.find(call => call.target.endsWith("/complete")).init.body);
  assert.equal(completion.headline, "Assigned update");
  assert.equal(completion.script, "Source-backed details.");
  assert.equal(completion.leaseId, "lease-1");
  assert.ok(completion.idempotencyKey);
});

test("falls back after a provider 429 and records both attempts", async () => {
  const calls = [];
  let completion;
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/status")) return jsonResponse({ cooldowns: {} });
    if (target.endsWith("/claim")) return jsonResponse({ leases: [lease()] });
    if (target === gatewayOne.url) {
      calls.push("kilo");
      return jsonResponse({ error: "limited" }, 429, { "Retry-After": "60" });
    }
    if (target === gatewayTwo.url) {
      calls.push("horde");
      return jsonResponse({
        model: gatewayTwo.model,
        choices: [{ message: { content: '{"headline":"Backup","script":"Free fallback output."}' } }],
      });
    }
    if (target.endsWith("/complete")) {
      completion = JSON.parse(init.body);
      return jsonResponse({ segmentId: "segment-2" }, 201);
    }
    throw new Error(`Unexpected request: ${target}`);
  };

  const result = await setupWorker(fetchImpl).runOnce();
  assert.equal(result.accepted, 1);
  assert.deepEqual(calls, ["kilo", "horde"]);
  assert.deepEqual(completion.attempts.map(attempt => attempt.outcome), [
    "rate_limited",
    "draft_accepted",
  ]);
});

test("serializes concurrent work per provider while processing a batch", async () => {
  const active = new Map();
  const maximum = new Map();
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/status")) return jsonResponse({ cooldowns: {} });
    if (target.endsWith("/claim")) {
      return jsonResponse({ leases: [lease("a"), lease("b"), lease("c"), lease("d")] });
    }
    if (target === gatewayOne.url || target === gatewayTwo.url) {
      const provider = target === gatewayOne.url ? "kilo" : "horde";
      const count = (active.get(provider) ?? 0) + 1;
      active.set(provider, count);
      maximum.set(provider, Math.max(maximum.get(provider) ?? 0, count));
      await new Promise(resolve => setTimeout(resolve, 5));
      active.set(provider, active.get(provider) - 1);
      return jsonResponse({
        model: provider,
        choices: [{ message: { content: '{"headline":"Batch item","script":"Valid output."}' } }],
      });
    }
    if (target.endsWith("/complete")) return jsonResponse({ segmentId: "done" }, 201);
    throw new Error(`Unexpected request: ${target}`);
  };

  const result = await setupWorker(fetchImpl).runOnce();
  assert.equal(result.claimed, 4);
  assert.equal(result.accepted, 4);
  assert.equal(maximum.get("kilo"), 1);
  assert.equal(maximum.get("horde"), 1);
});

test("releases a claimed source after both free routes fail", async () => {
  let releaseBody;
  let completeCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/status")) return jsonResponse({ cooldowns: {} });
    if (target.endsWith("/claim")) return jsonResponse({ leases: [lease()] });
    if (target === gatewayOne.url || target === gatewayTwo.url) {
      return jsonResponse({ error: "unavailable" }, 503);
    }
    if (target.endsWith("/complete")) {
      completeCalls += 1;
      return jsonResponse({ error: "unexpected" }, 500);
    }
    if (target.endsWith("/release")) {
      releaseBody = JSON.parse(init.body);
      assert.equal(init.headers["X-Radio-Lease-Token"], "lease-token-lease-1");
      return jsonResponse({ released: true });
    }
    throw new Error(`Unexpected request: ${target}`);
  };

  const result = await setupWorker(fetchImpl).runOnce();
  assert.equal(result.claimed, 1);
  assert.equal(result.released, 1);
  assert.equal(completeCalls, 0);
  assert.equal(releaseBody.reason, "all_free_gateways_failed");
  assert.deepEqual(releaseBody.attempts.map(attempt => attempt.outcome), ["http_error", "http_error"]);
});

test("smoke mode probes only the local free gateways and never calls the queue API", async () => {
  const calls = [];
  const fetchImpl = async url => {
    const target = String(url);
    calls.push(target);
    return jsonResponse({
      choices: [{ message: { content: '{"headline":"Check","script":"Free route responded."}' } }],
    });
  };
  const worker = createRadioWriterWorker({
    gateways: [gatewayOne, gatewayTwo],
    fetchImpl,
    sleep: async () => {},
  });
  const result = await worker.runSmoke();
  assert.equal(result.providers.length, 2);
  assert.ok(result.providers.every(provider => provider.ok));
  assert.deepEqual(new Set(calls), new Set([gatewayOne.url, gatewayTwo.url]));
});

test("does not claim if the job status endpoint is unavailable", async () => {
  let claimCalled = false;
  const fetchImpl = async url => {
    if (String(url).endsWith("/status")) return jsonResponse({ error: "disabled" }, 503);
    if (String(url).endsWith("/claim")) claimCalled = true;
    return jsonResponse({});
  };
  await assert.rejects(setupWorker(fetchImpl).runOnce(), /status returned HTTP 503/);
  assert.equal(claimCalled, false);
});
