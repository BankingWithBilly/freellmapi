# Banking With Billy Radio free-router writer

This optional GitHub Actions worker uses two temporary loopback gateways to
submit source-bound drafts to the existing BWB API. It does not write directly
to the database or activate live segments. The API validates drafts and adds
accepted work as queued (`isLive: false`); the broadcast worker remains the
only live-activation authority.

## Runtime and limits

- The public `BankingWithBilly/freellmapi` repository schedules a run every
  five minutes, GitHub's shortest supported schedule interval.
- When enabled, one standard public-repository runner stays up for about five
  hours, polling the existing writer-job API every 15 seconds and claiming up
  to 16 source assignments at a time. Each gateway handles one request at a
  time; the Kilo route keeps a 19-second minimum between request starts.
- Standard GitHub-hosted runners are currently free for public repositories.
  GitHub can delay or drop scheduled events during high load, so this is a
  supplemental writer, not a guarantee of instant starts or a zero-gap show.
- The worker only uses the keyless FreeLLMAPI Kilo route
  `upstage/solar-mini-4-5-free` and the anonymous OmniRoute AI Horde route
  `aihorde/koboldcpp/Apertus-v1.5-8B`. No paid model route or provider API
  credential is configured.

The workflow is deliberately inactive on the default branch until the
repository variable `RADIO_WRITER_PILOT_ENABLED` is set to `true`. The
`workflow_dispatch` smoke mode only tests the two gateways and never calls the
queue API. Manual `batch` mode requires the pilot variable and the dedicated
API token.

## Required setup before queue writing

After the worker API route and schema are deployed:

1. Add the Replit secret `GITHUB_RADIO_WRITER_TOKEN`.
2. Set the Replit variable `RADIO_WRITER_JOBS_ENABLED=true`.
3. Add the same dedicated random token as the GitHub Actions secret
   `BWB_RADIO_WRITER_TOKEN`.
4. Merge this pull request to `main`, then set the GitHub repository variable
   `RADIO_WRITER_PILOT_ENABLED=true`.

Do not reuse `GITHUB_WORKFLOW_TOKEN`. Keep the writer token in the two secret
stores; never paste or commit it. The optional GitHub variable
`BWB_RADIO_WRITER_API_BASE_URL` overrides the default published API origin
`https://banking-with-billy-ai.replit.app`.

If the Replit API flag or secret is absent, the API returns 503. The scheduled
writer preflights that endpoint before building gateways or claiming sources.
Disabling the GitHub repository variable stops future scheduled starts; an
already-running job ends at its bounded runtime.

## Safety and monitoring

The worker claims existing source leases in batches of at most 16. It sends
only the source-bound task returned by the API, preserves attempt and cooldown
records, uses the existing complete/release endpoints, and retries completion
with the same idempotency key. Every accepted story stays queued, not live.

Provider calls are serialized per gateway. The worker skips providers that the
API has placed on cooldown, honors `Retry-After`, falls back to the other
available free route, and releases a lease if both routes fail. The smoke test
uses a generic connectivity prompt; it creates no queue item.

GitHub Actions starts temporary containers from pinned FreeLLMAPI and
OmniRoute revisions. It creates temporary local gateway keys, stores gateway
state only on the runner, and removes containers and data when the job ends.
The existing BWB writer cascade, monitor, Discord intake, Andrew voice, and
live output workflows are unchanged.
