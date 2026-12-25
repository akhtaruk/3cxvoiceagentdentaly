# 3CX V20 + Dentally AI Receptionist

Single-practice, human-first AI receptionist for a self-hosted 3CX V20 PBX, using Dentally NexGen API and a separate Node.js backend.

## Project status

- GitHub project and initial implementation committed.
- Dentally MCP backend implemented with OAuth, OTP identity verification, availability, appointment lookup, booking, cancellation and rescheduling workflows.
- 3CX deployment examples and overflow receptionist profile included under `deploy/`.
- **Not yet deployed or connected to live 3CX, Dentally or Telnyx accounts.**
- **Live appointment writes remain disabled by default.**
- The Dentally sandbox API must be exercised using the practice-issued credentials and actual record schemas before enabling any write operations.

## Intended call flow

1. The practice's normal reception queue/ring group rings human reception first.
2. If the queue is busy, unanswered or unavailable, the 3CX overflow destination is the AI Service Principal extension.
3. The external 3CX voice application answers and uses the local Dentally MCP server.
4. Existing patients can verify by matching their details and receiving a one-time SMS to their unique mobile number in Dentally.
5. The agent checks Dentally availability and offers practice-configured appointment slots.
6. Booking, cancellation and rescheduling require a separate short-lived confirmation token after the caller explicitly confirms the details.
7. Any uncertain identity, missing mobile, new-patient request, clinical question, API error or unconfigured appointment type is transferred to human reception.

## Repository layout

- `dentally-backend/` — authenticated MCP service and Dentally NexGen API client.
- `deploy/` — 3CX configuration template, receptionist profile, service unit and deployment guide.

## Official documentation

- [3CX Programmable Extensions](https://www.3cx.com/docs/programmable-extensions/)
- [3CX Agentic Call Control example](https://github.com/3cx/agentic-call-control)
- [Dentally NexGen API reference](https://docs.api.dentally.com/docs/apis/nexgen)
- [Dentally authentication](https://docs.api.dentally.com/docs/pages/authentication)
- [Dentally patient search](https://docs.api.dentally.com/docs/apis/nexgen/patients/search-patients)
- [Dentally practitioner availability](https://docs.api.dentally.com/docs/apis/nexgen/practitioners/list-practitioner-availabilities)
- [Dentally appointments](https://docs.api.dentally.com/docs/apis/nexgen/appointments)

## Security and deployment notes

- Never commit production credentials, practice IDs, API keys, patient data, recordings or transcripts.
- The backend binds to `127.0.0.1` by default and should remain private to the voice application on the same VPS.
- Use a long random bearer token between the voice app and MCP backend.
- The backend currently keeps OTP challenges, verified patient handles and pending confirmations in process memory. Run one backend instance only; a restart invalidates these short-lived handles. Add shared Redis-backed state before clustering or running multiple instances.
- Complete the practice's DPIA, controller/processor assessment, privacy notices, supplier DPAs, retention policy and patient communications before handling real callers.
- Do not use this system for diagnosis, treatment recommendations or unsupervised clinical triage.

See [deploy/README.md](deploy/README.md) for installation and configuration.
