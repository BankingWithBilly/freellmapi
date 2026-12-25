# Banking With Billy Radio writer pilot

This workflow runs two temporary local gateways on GitHub-hosted runners and
submits source-bound drafts to the published BWB API. It writes no segments
directly to a database. The API validates each draft and inserts accepted work
as queued (`isLive: false`); the existing broadcast process remains the only
live-activation authority.

The workflow is intentionally inactive until it is merged to `main` and the
repository variable `RADIO_WRITER_PILOT_ENABLED` is set to `true`. Scheduled
runs start every 15 minutes, but GitHub may delay them. This is supplemental
queue writing, not an always-on service or a guarantee against every gap.
Each run claims no more than 16 assignments and only one workflow run may be
active at a time.

When both gateways are out of cooldown, assignments alternate between them, so a 16-story batch gives each gateway eight primary assignments. If a primary route fails, that assignment falls back to the other available gateway. If one gateway is cooling down, the available gateway receives the batch.

## Replit API setup

After the API code and schema are published and the database schema is applied:

1. Add the Replit secret `GITHUB_RADIO_WRITER_TOKEN`.
2. Set the non-secret Replit variable `RADIO_WRITER_JOBS_ENABLED=true`.
3. Set the GitHub Actions secret `BWB_RADIO_WRITER_TOKEN` to the same random
   value. Keep it out of source control and chat.
4. Set GitHub repository variable `BWB_RADIO_WRITER_API_BASE_URL` to the
   published API origin, without a trailing `/api`. The currently verified
   deployment origin is `https://banking-with-billy-ai.replit.app`.

Keep `RADIO_WRITER_JOBS_ENABLED` unset until the new database table exists.
Without both the variable and token, the API returns 503 and existing BWB
writers do not use the new lease table.

## GitHub variables and secrets

Set these repository variables:

- `BWB_RADIO_WRITER_API_BASE_URL`
- `RADIO_FREELLMAPI_MODEL`: one exact model ID from the FreeLLMAPI config
- `RADIO_OMNIROUTE_MODEL`: one exact `provider/model` route
- `RADIO_WRITER_PILOT_ENABLED`: leave unset or `false` until owner activation

Set these GitHub Actions secrets:

- `BWB_RADIO_WRITER_TOKEN`
- `FREEAPI_CONFIG_JSON`: JSON config with the selected model and its platform;
  do not include a license, enabled fallback routes, or paid credentials.
- `OMNIROUTE_SELF_HOSTED_API_KEY`: a random local gateway key.
- `OMNIROUTE_PROVIDER_KEYS_JSON`: a JSON object such as
  `{"GROQ_API_KEY":"..."}`. The setup script passes only the key matching the
  provider prefix in `RADIO_OMNIROUTE_MODEL`; it ignores all other entries.

The gateway setup keeps FreeLLMAPI to the exact selected model and its platform
key, disables its model fallback, rejects license activation, and turns off its
background model probes. OmniRoute receives only the provider key matching its
explicit `provider/model` selection. Both gateway ports bind to loopback, and
their temporary containers and data are removed after each run.

Only choose routes and credentials that are currently free and permitted for
this public show. A gateway catalog or repo claim does not establish free
quota, current availability, or terms. Replit secrets do not transfer to
GitHub automatically; configure only the approved provider credentials in
GitHub Actions Secrets. No provider calls or secret transfers are performed by
this disabled branch.

## Activation checks

Before setting `RADIO_WRITER_PILOT_ENABLED=true`, verify the published API
schema, test one development claim/completion and a failure/release, confirm
both gateway routes are free for the selected models, and review the monitor
records. Andrew's voice, existing writers, and live scheduling are not changed.
