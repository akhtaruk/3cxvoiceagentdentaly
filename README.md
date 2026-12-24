# 3CX + Dentally AI Receptionist

A single-practice, human-first overflow AI receptionist integrating 3CX V20 self-hosted with Dentally NexGen APIs.

## Scope
- Human reception rings first. 3CX sends unanswered/busy calls to the AI route point.
- External Node.js 20+ application using the 3CX Programmable Extensions / Call Control API.
- OpenAI Realtime for bidirectional voice.
- A server-side integration API for Dentally NexGen OAuth and patient/appointment workflows.
- Patient data is never exposed to the model beyond fields needed for an approved task.

## Current status
This repository is the project home and initial specification. Deployable code is being added in subsequent commits. Do not place production secrets, patient data, recordings, or transcripts in this repository.

## Official references
- 3CX Programmable Extensions: https://www.3cx.com/docs/programmable-extensions/
- 3CX Call Control API: https://www.3cx.com/docs/call-control-api/
- 3CX example implementation: https://github.com/3cx/agentic-call-control
- Dentally NexGen API: https://docs.api.dentally.com/docs/apis/nexgen
- Dentally authentication: https://docs.api.dentally.com/docs/pages/authentication
- Dentally appointments: https://docs.api.dentally.com/docs/apis/nexgen/appointments/create-appointment

## Confirmed platform constraints
3CX's current guide specifies V20 Update 10, AI Edition for at least 8 simultaneous calls, Call Control API access, and Node.js 20+. Confirm PBX build/licence before implementation.
Dentally NexGen uses the UK sandbox endpoint at https://api.sandbox.dentally.co/v2/oauth/token, with client_credentials grant. Requests use Dentally-API-Version: 2026-01-01 and X-Practice-Id. Use the correct sandbox/production API host and matching audience. Verify the exact granted scopes from the token and API onboarding.

## Architecture
Patient -> 3CX human queue/ring group -> overflow route point -> external AI voice app -> internal backend -> Dentally NexGen API.
Fallback: AI unavailable, call-control disconnect, provider error, or no confident understanding => transfer to human reception / configured clinical escalation.

## Safety requirements
- Never diagnose or recommend treatment.
- Use practice-approved emergency script; escalate urgent symptoms to staff and life-threatening emergencies to 999.
- Do not reveal or change records until identity and authority checks pass.
- Offer only verified slots. Listing existing appointments is not equivalent to computing free slots.
- Confirm date/time with caller before booking.
- Say booking succeeded only after Dentally confirms it.
- No automatic cancellation without explicit patient confirmation.
- Do not store raw audio/transcripts by default.
- Complete DPIA, lawful-basis assessment, supplier DPAs, retention and transparency wording before go-live.
