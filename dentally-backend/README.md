# Dentally MCP backend

Private, single-practice Node.js service that exposes Dentally NexGen operations to the external 3CX Realtime voice application via Streamable HTTP MCP.

## Tools

- Patient verification request and confirmation via OTP SMS sent to the unique mobile held by Dentally.
- List active practitioners and appointment reasons.
- Find slots inside Dentally practitioner availability windows using a practice-approved reason-duration map.
- List a verified patient's appointments.
- Prepare/confirm booking, cancellation and rescheduling with short-lived one-use tokens.

## Run

```bash
npm install
cp .env.example .env
# set practice credentials, Telnyx sender, bearer secret and timezone
npm run check
npm start
```

The service listens on `127.0.0.1:8080`; `/health` is unauthenticated on loopback and `/mcp` requires Bearer authentication. Keep the port closed to the public internet.

## Important

- Write operations are disabled unless `ALLOW_WRITES=true`.
- Do not enable writes until sandbox testing, practice approval and the reason-duration map are complete.
- Patient verification and pending-action state are in-memory and invalidated on restart. Run a single process only.
- No diagnosis or treatment advice is supported. Errors should trigger transfer to reception.
- This is a development implementation, not a certified clinical system or production deployment.
