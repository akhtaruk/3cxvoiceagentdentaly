import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config } from './config.js';
import {
  requestPatientVerification,
  confirmPatientVerification,
  practitionersForVoice,
  appointmentReasonsForVoice,
  findSlotsForVoice,
  patientAppointmentsForVoice,
  prepareBooking,
  confirmBooking,
  cancellationReasonsForVoice,
  prepareCancellation,
  confirmCancellation,
  prepareReschedule,
  confirmReschedule
} from './workflows.js';

const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '64kb' }));
app.use(rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false
}));

function matchesBearer(value) {
  const actual = crypto.createHash('sha256').update(String(value || '')).digest();
  const expected = crypto.createHash('sha256').update(config.MCP_BEARER_TOKEN).digest();
  return crypto.timingSafeEqual(actual, expected);
}

function authenticate(req, res, next) {
  const match = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (!match || !matchesBearer(match[1])) return res.status(401).json({ error: 'unauthorised' });
  next();
}

const validPracticeDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, 'Date must be a valid calendar date in YYYY-MM-DD format');

function asTool(fn) {
  return async args => {
    try {
      const result = await fn(args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      // Never return raw Dentally error bodies, access tokens, or patient details.
      console.error('Dentally MCP tool failed', {
        message: String(error?.message || 'unknown error').slice(0, 140),
        status: error?.status || null
      });
      return {
        isError: true,
        content: [{
          type: 'text',
          text: 'The practice system could not complete this request. Do not claim success. Offer to transfer the caller to reception.'
        }]
      };
    }
  };
}

function makeServer() {
  const server = new McpServer(
    { name: 'dentally-ai-receptionist', version: '0.1.0' },
    { capabilities: { tools: {} } }
  );

  server.registerTool('dentally_request_patient_verification', {
    description: 'Start identity verification for an existing patient. An OTP is sent only to the unique mobile number already stored on the matching Dentally record. Always ask for first name, last name and date of birth. Do not use caller ID as proof of identity.',
    inputSchema: {
      firstName: z.string().min(1).max(80),
      lastName: z.string().min(1).max(80),
      dateOfBirth: validPracticeDate,
    }
  }, asTool(requestPatientVerification));

  server.registerTool('dentally_confirm_patient_verification', {
    description: 'Confirm the one-time code sent to the patient mobile stored in Dentally. Only after success use the returned patient_reference for appointment information or changes.',
    inputSchema: {
      challengeId: z.string().uuid(),
      code: z.string().regex(/^\d{6}$/)
    }
  }, asTool(confirmPatientVerification));

  server.registerTool('dentally_list_practitioners', {
    description: 'List active practitioners for this dental practice.',
    inputSchema: {}
  }, asTool(practitionersForVoice));

  server.registerTool('dentally_list_appointment_reasons', {
    description: 'List active appointment reasons configured by the practice. Never invent an appointment reason or ID.',
    inputSchema: {}
  }, asTool(appointmentReasonsForVoice));

  server.registerTool('dentally_find_appointment_slots', {
    description: 'Find appointment start times inside Dentally practitioner availability windows. Dates are practice-local calendar dates, inclusive, with a maximum seven-day range. Appointment duration comes from the practice-approved reason-duration map.',
    inputSchema: {
      practitionerId: z.string().uuid(),
      reasonId: z.string().uuid(),
      dateFrom: validPracticeDate,
      dateTo: validPracticeDate
    }
  }, asTool(findSlotsForVoice));

  server.registerTool('dentally_list_patient_appointments', {
    description: 'List appointments for a patient who has completed OTP verification. Only use an unexpired patient_reference returned by Dentally verification.',
    inputSchema: {
      patientReference: z.string().uuid(),
      from: z.string().datetime({ offset: true }),
      to: z.string().datetime({ offset: true })
    }
  }, asTool(patientAppointmentsForVoice));

  server.registerTool('dentally_prepare_booking', {
    description: 'Prepare but do not book an appointment. Requires a verified patient reference and active Dentally practitioner/reason IDs. Rechecks current Dentally availability. Returns a short-lived one-use confirmation token.',
    inputSchema: {
      patientReference: z.string().uuid(),
      practitionerId: z.string().uuid(),
      reasonId: z.string().uuid(),
      startTime: z.string().datetime({ offset: true }),
      roomId: z.string().uuid().optional()
    }
  }, asTool(prepareBooking));

  server.registerTool('dentally_confirm_booking', {
    description: 'Create the prepared appointment only after the caller clearly confirms the exact date, local time, practitioner and appointment type. Never call before verbal agreement.',
    inputSchema: { confirmationToken: z.string().uuid() }
  }, asTool(confirmBooking));

  server.registerTool('dentally_list_cancellation_reasons', {
    description: 'List cancellation reasons configured in Dentally.',
    inputSchema: {}
  }, asTool(cancellationReasonsForVoice));

  server.registerTool('dentally_prepare_cancellation', {
    description: 'Prepare cancellation of a verified patient appointment. Only Pending or Confirmed appointments are eligible. Does not cancel until a separate confirmation tool is called.',
    inputSchema: {
      patientReference: z.string().uuid(),
      appointmentId: z.string().uuid(),
      cancellationReasonId: z.string().uuid()
    }
  }, asTool(prepareCancellation));

  server.registerTool('dentally_confirm_cancellation', {
    description: 'Cancel the prepared appointment only after the caller explicitly agrees to the date, time and cancellation.',
    inputSchema: { confirmationToken: z.string().uuid() }
  }, asTool(confirmCancellation));

  server.registerTool('dentally_prepare_reschedule', {
    description: 'Prepare rescheduling of a verified patient appointment to a time checked against fresh Dentally availability. Does not update the appointment yet.',
    inputSchema: {
      patientReference: z.string().uuid(),
      appointmentId: z.string().uuid(),
      newStartTime: z.string().datetime({ offset: true })
    }
  }, asTool(prepareReschedule));

  server.registerTool('dentally_confirm_reschedule', {
    description: 'Update the prepared appointment only after the caller explicitly agrees to the old and new date/time.',
    inputSchema: { confirmationToken: z.string().uuid() }
  }, asTool(confirmReschedule));

  return server;
}

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.all('/mcp', authenticate, async (req, res) => {
  const server = makeServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  res.on('close', () => { void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('MCP transport failed', { message: String(error?.message || 'unknown').slice(0, 120) });
    if (!res.headersSent) res.status(500).json({ error: 'mcp_request_failed' });
  }
});

app.listen(config.PORT, config.HOST, () => {
  console.log('Dentally AI receptionist MCP service listening on ' + config.HOST + ':' + config.PORT);
});
