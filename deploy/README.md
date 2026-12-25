# Deployment guide — 3CX V20 + Dentally

This project uses two processes on the separate VPS:
1. The official 3CX Agentic Call Control OpenAI Realtime application (the voice/telephony process).
2. This repository's Dentally MCP backend (the private integration process).

Both may run on the same VPS. The backend binds to loopback port 8080 and is not exposed publicly.

## Requirements

- 3CX V20 Update 10 and the licensing/API access specified by 3CX's current Programmable Extensions guide. The guide currently states an AI Edition licence for 8 or more simultaneous calls, System Owner access to create an API Service Principal, and Call Control API access.
- Node.js 20 or later.
- Access to the 3CX Agentic Call Control repository and Yarn 4.
- OpenAI Realtime API key and quota.
- Dentally NexGen API practice credentials (start with the UK sandbox).
- Telnyx SMS API key and a sender number capable of sending transactional verification SMS.
- A 3CX internal extension/Service Principal number for the AI agent and the human reception destination extension/queue.

Official guides:
- https://www.3cx.com/docs/programmable-extensions/
- https://github.com/3cx/agentic-call-control
- https://docs.api.dentally.com/docs/pages/authentication

## 1. Create the 3CX Service Principal

In the 3CX Web Client, Admin > Integrations > API:
- Add a Service Principal and choose an internal Client ID (the internal number callers will dial when the queue overflows).
- Enable Call Control API access.
- Grant access only to the extensions and call-control actions required by this receptionist.
- Generate its API key and store it as the `appSecret` in the local 3CX config.
- Use the exact client ID and PBX HTTPS FQDN in the config.

The 3CX guide currently requires V20 Update 10 and an AI Edition licence for 8 or more simultaneous calls for the external Programmable Extensions examples. Confirm the PBX update and licence in the customer's 3CX portal before installation.

## 2. Install the Dentally MCP backend

Copy this repository to the VPS, then:

```bash
cd dentally-backend
npm install
cp .env.example .env
```

Edit `.env` locally. Use the UK sandbox values first:
- `DENTALLY_API_BASE=https://api.sandbox.dentally.co/v2`
- `DENTALLY_AUDIENCE=https://api.sandbox.dentally.co`
- `DENTALLY_API_VERSION=2026-01-01`
- `DENTALLY_PRACTICE_ID` = the practice UUID issued by Dentally.
- Store the Dentally client ID and secret in the VPS environment only.
- The Dentally app must have patient:read, practitioner:read, practitioner:availability:read, appointment:read and appointment:write scopes as required by the operations enabled.
- Confirm that `patient:read` returns the `phones` values needed for OTP. Dentally documentation says phone-field visibility depends on token permissions. If the mobile field is not returned, ask Dentally to provision the required contact visibility; the backend will not bypass this.
- Enter Telnyx API key and sender number for OTP SMS.
- Generate a long random `MCP_BEARER_TOKEN` and copy the same value into the 3CX agent's `customMcpServers` configuration. Generate a different long random `OTP_HMAC_SECRET` for signing one-time verification challenges.
- Set `ALLOW_WRITES=false` initially.

The UK production API base is `https://api.dentally.co/v2` and the production audience is `https://api.dentally.co`. Do not switch to production until sandbox validation and practice sign-off are complete.

### Appointment durations

Populate `APPOINTMENT_REASON_DURATIONS_JSON` with real active Dentally appointment reason UUIDs and practice-approved durations in minutes. Example format only:

```json
{"DENTALLY_REASON_UUID_1":20,"DENTALLY_REASON_UUID_2":40}
```

Do not copy the example IDs. A reason without an approved duration is not bookable by the AI; the caller is transferred to reception.

### Run backend locally

```bash
npm run check
npm start
```

Check health locally:

```bash
curl http://127.0.0.1:8080/health
```

The service's `/mcp` endpoint requires the configured bearer token. Do not open port 8080 to the internet. Run a single instance because short-lived OTP and confirmation state is held in memory. A restart clears pending verifications and tokens. For high availability or multiple workers, migrate that state to a shared Redis store first.

A sample systemd service is in `dentally-backend.service`. Update its user and absolute path before installing it.

## 3. Install the 3CX voice application

Use 3CX's official repository rather than copying or modifying PBX internals:

```bash
git clone https://github.com/3cx/agentic-call-control.git
cd agentic-call-control
corepack enable
yarn install
```

Copy `deploy/3cx-agent-config.yaml.example` from this project to the official repository's `examples/openai-realtime/config.yaml`. Replace the placeholders locally.

Copy `deploy/dentally-overflow.yaml` to the official repository's `examples/openai-realtime/agents/dentally-overflow.yaml`. Replace `HUMAN_RECEPTION_EXTENSION` with the correct internal reception queue/extension in the profile.

In config, keep:
- `agentProfile: dentally-overflow`
- `openaiInputTranscriptionModel: none` to disable caller transcript logging by the example app.
- `customMcpServers` pointing to `http://127.0.0.1:8080/mcp` with the same bearer token as the backend.

Start the official OpenAI Realtime example from the repository root:

```bash
yarn start:openai
```

The agent profile contains an allowlist of Dentally tools. The official 3CX app exposes only the tools listed under `mcpTools`.

## 4. Configure 3CX overflow

- Keep human reception as the first destination (queue or ring group).
- Set the queue/ring group's busy, no-answer or out-of-hours overflow destination according to the practice's actual answering policy.
- Set the overflow destination to the AI Service Principal extension/Client ID.
- Do not route all inbound calls directly to the AI extension.
- Configure a reliable fallback from the agent to the human reception extension.
- Test queue busy, no answer, out-of-hours, failed AI process and failed transfer scenarios.

## 5. Test in sandbox before enabling writes

Test every item using test patients and the practice's sandbox:
1. Dentally authentication and expected scopes.
2. Active practitioners, appointment reasons and cancellation reasons.
3. Availability windows over at least one complete week, including DST-sensitive dates.
4. OTP sent to the unique mobile stored in Dentally; wrong code, expired code, no mobile and duplicate matching patient all fail closed.
5. Appointment lookup after successful verification only.
6. Booking preparation with correct duration, then decline confirmation (no write).
7. Booking with explicit confirmation and verify the returned appointment in Dentally.
8. Cancellation preparation, decline and confirm paths.
9. Reschedule preparation, decline and confirm paths.
10. API timeout, 401/403, 422, SMS failure and AI app restart all route to reception without claiming success.
11. Verify no production patient information is in logs.

Only after the practice has approved sandbox results should the production host/credentials be installed and `ALLOW_WRITES=true` considered. Keep a practice-approved audit and retention design.

## 6. UK privacy and clinical safeguards

Before live calls:
- Complete a DPIA and document controller/processor roles and lawful basis.
- Confirm Dentally, OpenAI, Telnyx and VPS provider contractual terms, data processing agreements, retention settings and regional data handling.
- Update privacy notice and caller greeting to explain the AI receptionist and any processing.
- Keep raw audio/transcription logging disabled unless the practice has a justified, documented retention policy and appropriate notices/consent.
- The AI is an administrative receptionist, not a clinician. Clinical concerns must transfer to staff; do not diagnose or recommend treatment.
- Define practice-approved urgent dental and emergency escalation wording.
- Restrict VPS access, firewall rules, OS updates, encrypted backups, secrets rotation and application monitoring.

## Known current implementation limits

- The short-lived OTP, patient-reference and confirmation-token stores are in-memory. Run a single process only until shared state storage is added.
- No production API credentials, Telnyx sender ID, practice ID, duration mappings, AI key, 3CX Service Principal or reception extension are included.
- No live appointment writes have been executed or tested in a real Dentally tenant.
- The API contract has been checked against Dentally NexGen reference version 2026-01-01, but the exact practice permissions and phone contact visibility need confirmation with the practice's issued token.
