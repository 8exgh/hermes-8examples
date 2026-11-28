# Managed phone API — engines and voice selection

Contract checked against phone-call-gateway on 2026-11-27. Read this before
answering a phone/voice question or starting a call. It is the current API
reference if an older capability document or conversation differs.

## Access and engine

The phone capability must be enabled and this worker must have its own
`PHONE_GATEWAY_URL` and `PHONE_GATEWAY_API_KEY`. Having this guide does not
enable calling. If access is missing, report that specific setup problem;
do not buy a number, enable billing, or borrow another worker's credentials.

Use your terminal/exec tool from the workspace:

    node phone/gateway.mjs GET /numbers

The helper authenticates every request with the tenant credential already in
its environment. Do not print environment variables or copy keys into chat,
files, URLs, or commands. Output is `{"status":200,"body":...}`; read `body`.
Write POST bodies as JSON files, then pass the filename. There are no automatic
retries. After a call-creation timeout, inspect call history before retrying.

The hosted gateway runs the conversation. Its new realtime engine hears audio
and speaks directly, handles turn-taking and interruptions, and can still
request your tools or promise a callback. Engine/model selection is server
configuration (`VOICE_ENGINE`); it is **not** a per-call API field. Do not add
`engine` or `model` to a call, install a native voice plugin, or change this
worker's LLM routing to use the phone service. `POST /calls` is the advanced
low-level/control-WebSocket path; use `POST /orchestrations` for normal calls.

## Browse voices before choosing

    node phone/gateway.mjs GET /voices
    node phone/gateway.mjs GET '/voices?gender=female&accent=british&search=calm'
    node phone/gateway.mjs GET '/voices?provider=elevenlabs&accent=irish&gender=female'

The response contains `voices`, `count`, `default`, `filters`, and sometimes
`notes`. Each voice has `id`, `name`, `provider`, `gender`, `accent`, `age`,
`description`, and `previewUrl`. Filters also accept `provider` and `search`.
URL-encode query values containing spaces or punctuation. Filters may return
no results; relax them instead of inventing a voice ID.

Offer a few matches to the owner's preferences and let them choose. Built-in
IDs include `marin` and `cedar`; other providers use IDs such as
`elevenlabs:<voice_id>`. Send the exact returned ID, not a display name or an
accent description. The catalog is live: available providers, voices and
library access depend on gateway configuration and the provider's plan.
Read `notes`; do not promise an unavailable voice or purchase a provider plan.

## Listen to a preview

For a built-in voice, save the authenticated WAV without making a phone call:

    node phone/gateway.mjs GET /voices/cedar/preview --output phone/cedar-preview.wav

Use the chosen voice's returned gateway-relative `previewUrl`, or URL-encode
its ID in `/voices/<id>/preview`. The output filename must be new; the helper
will not overwrite an existing file. Share the saved audio through the owner's
chat attachments or shared files when requested; keep credentials private.

An ElevenLabs catalog entry can instead have a public HTTPS `previewUrl` on
the provider's domain. Fetch that URL without any Authorization header, using
your normal download tool. Never send the gateway key to another domain.
The gateway preview route may redirect to that public sample; the managed
helper deliberately refuses redirects. Use the catalog's public URL instead.
HTTP 501 means no preview is available for that voice/engine on this server;
HTTP 424 means sample generation failed. Report the error, not a made-up sample.

## Choose a voice for one call

After the recipient and purpose are authorized, write `phone/call-request.json`:

    {"to":"+15551234567","goal":"Book a table for two on Friday at 7pm. Confirm the booking.","openingLine":"Hello, I am calling to book a table.","voice":"cedar"}

Then:

    node phone/gateway.mjs POST /orchestrations phone/call-request.json

`to` is the destination; omit `from` so the gateway uses your existing assigned
number. `goal`, `openingLine`, and `voice` control the conversation. A 202
response includes `orchestrationId`, `statusUrl`, the resolved `voice`, and
possibly `warnings`. Check the resolved voice and warnings: with the realtime
engine an unknown/unavailable choice can fall back to a default instead of
failing the call. Never claim the requested voice was used without checking.

Optional business-line controls are `awaitGreeting: true` (let the recipient
or menu speak first), `silenceTimeoutMs` (0–120000; 0 disables silence prompts),
and `promptOnUnclearSpeech`. Usually leave the defaults; choose these only for
the requested interaction. The gateway handles keypad presses when the goal
asks it to navigate a menu.

Poll the returned gateway-relative status URL every 2–3 seconds while active:

    node phone/gateway.mjs GET /orchestrations/REPLACE_WITH_ID

Keep fulfilling `pendingRequests` through `/orchestrations/<id>/respond`, and
honor promised follow-up work and callbacks as described in
`capabilities/phone.md`. Choosing a voice does not change that contract.

## Set a lasting preference for this worker

Inspect the current default:

    node phone/gateway.mjs GET /voice-config

After the owner asks for a default change, write `phone/voice-choice.json`:

    {"voice":"cedar"}

Apply and verify it:

    node phone/gateway.mjs POST /voice-config phone/voice-choice.json
    node phone/gateway.mjs GET /voice-config

The GET response has `voice` (a voice object) and `source` (`configured` or
`server default`). This preference is private to this gateway client, persists
across gateway restarts, and supplies both incoming and outgoing calls unless
overridden. `POST /voice-config` rejects an unknown ID with HTTP 400; refresh
the catalog and correct the selection rather than retrying the same ID.

To remove only this preference, when requested:

    node phone/gateway.mjs DELETE /voice-config

## Incoming-call voice and precedence

Outgoing calls use: explicit call `voice` → client default → server default.
Incoming calls use: answering-persona `voice` → client default → server default.
An inbound voice does not override outgoing calls. Defaults apply to subsequent
calls; do not promise an active call will change voice halfway through.

Before changing an incoming-call voice:

    node phone/gateway.mjs GET /inbound-config

The response is `{"inbound":{...}}`, or `{"inbound":null}` when no persona
exists. `POST /inbound-config` replaces the persona, rather than patching it,
and requires `goal`. Copy the existing `goal` and `openingLine` into a JSON
file, change only `voice`, then POST the full persona and GET it again.
Do not send just `{"voice":"cedar"}` or overwrite the owner's answering rules.

To let an existing persona inherit the client default, preserve its goal and
opening line but omit its `voice` field in the replacement. Do not DELETE
`/inbound-config` to reset a voice; that removes the answering persona.

## Existing numbers, SMS and errors

`GET /numbers` verifies the existing number; `GET /accounting` shows usage.
Do not replace a number to fix a connection problem. SMS still uses `POST /sms`
with `to` and `body`, and `GET /sms?days=7&limit=50` to read received messages.
Voice settings do not change SMS, the assigned number, callback routing, or
phone quotas. Do not place a call or send a text merely to test these instructions.

401 means credential verification failed; 403 is denied access; 429 can mean
the phone account's quota is exhausted. Report concrete HTTP errors. Avoid
repeated call attempts, automatic credential changes, or new purchases.
