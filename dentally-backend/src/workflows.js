import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { config, writesEnabled } from './config.js';
import {
  findPatientForOtp,
  getPatientForVerification,
  listPractitioners,
  listAppointmentReasons,
  listCancellationReasons,
  getPractitionerAvailability,
  listPatientAppointments,
  getAppointment,
  createAppointment,
  updateAppointment,
  cancelAppointment
} from './dentally.js';

const pendingOtp = new Map();
const verifiedPatients = new Map();
const pendingActions = new Map();
const otpRate = new Map();

const OTP_TTL_MS = 5 * 60_000;
const PATIENT_TTL_MS = 10 * 60_000;
const ACTION_TTL_MS = config.BOOKING_DRAFT_TTL_SECONDS * 1000;

function purgeExpired() {
  const now = Date.now();
  for (const [key, value] of pendingOtp) if (value.expiresAt <= now) pendingOtp.delete(key);
  for (const [key, value] of verifiedPatients) if (value.expiresAt <= now) verifiedPatients.delete(key);
  for (const [key, value] of pendingActions) if (value.expiresAt <= now) pendingActions.delete(key);
  for (const [key, value] of otpRate) if (value.resetAt <= now) otpRate.delete(key);
}

function hmac(value) {
  return createHmac('sha256', config.MCP_BEARER_TOKEN).update(String(value)).digest();
}

function hashOtp(challengeId, code) {
  return hmac(challengeId + ':' + code);
}

function safeEqual(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function verifiedPatient(reference) {
  purgeExpired();
  const value = verifiedPatients.get(reference);
  if (!value || value.expiresAt <= Date.now()) {
    throw new Error('Patient verification has expired. Ask the patient to verify again.');
  }
  return value;
}

function parseDurationMap() {
  let value;
  try { value = JSON.parse(process.env.APPOINTMENT_REASON_DURATIONS_JSON || '{}'); }
  catch { throw new Error('Appointment duration configuration is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Appointment duration map must be a JSON object');
  return value;
}

function appointmentDuration(reasonId) {
  const duration = Number(parseDurationMap()[reasonId]);
  if (!Number.isInteger(duration) || duration < 5 || duration > 120) {
    throw new Error('There is no approved duration configured for this appointment type. Transfer to reception.');
  }
  return duration;
}

function localDateOfIso(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Appointment time must be an ISO date-time');
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: config.PRACTICE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return fields.year + '-' + fields.month + '-' + fields.day;
}

function toUtc(value) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error('Invalid date/time');
  return parsed.toISOString();
}

function localLabel(value) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: config.PRACTICE_TIME_ZONE,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(value));
}

function checkSlotFits(startTime, durationMinutes, windows, practitionerId) {
  const start = new Date(startTime).getTime();
  if (!Number.isFinite(start) || start <= Date.now()) throw new Error('The selected appointment time must be in the future');
  const end = start + durationMinutes * 60_000;

  const found = windows.some(window => {
    if (window.practitioner_id !== practitionerId) return false;
    const windowStart = new Date(window.start_time).getTime();
    const windowEnd = new Date(window.finish_time).getTime();
    return Number.isFinite(windowStart) && Number.isFinite(windowEnd) && start >= windowStart && end <= windowEnd;
  });
  if (!found) throw new Error('That time is no longer available in Dentally. Retrieve availability again.');
}

async function activePractitionerAndReason(practitionerId, reasonId) {
  const [practitioners, reasons] = await Promise.all([listPractitioners(), listAppointmentReasons()]);
  const practitioner = practitioners.find(item => item.id === practitionerId && item.is_active === true);
  const reason = reasons.find(item => item.id === reasonId && item.is_active === true);
  if (!practitioner) throw new Error('The selected practitioner is not active at this practice');
  if (!reason) throw new Error('The selected appointment reason is not active at this practice');
  return { practitioner, reason };
}

async function sendVerificationSms(to, code) {
  if (!config.TELNYX_API_KEY || !config.TELNYX_FROM_NUMBER) {
    throw new Error('SMS verification is not configured');
  }

  const response = await fetch('https://api.telnyx.com/v2/messages', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + config.TELNYX_API_KEY,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      from: config.TELNYX_FROM_NUMBER,
      to,
      text: 'Your dental practice verification code is ' + code + '. It expires in five minutes. Do not share this code.'
    }),
    signal: AbortSignal.timeout(10_000)
  });

  if (!response.ok) throw new Error('SMS provider rejected the verification message');
}

export async function requestPatientVerification(input) {
  purgeExpired();

  const challengeId = randomUUID();
  const entry = {
    patientId: null,
    otpHash: hmac(challengeId + ':invalid'),
    attempts: 0,
    expiresAt: Date.now() + OTP_TTL_MS
  };

  try {
    const patient = await findPatientForOtp(input);
    if (patient) {
      const phoneKey = createHash('sha256').update(patient.mobile).digest('hex');
      const recent = otpRate.get(phoneKey);
      if (!recent || recent.resetAt <= Date.now()) {
        otpRate.set(phoneKey, { count: 1, resetAt: Date.now() + 60 * 60_000 });
      } else if (recent.count < 3) {
        recent.count += 1;
      } else {
        throw new Error('SMS rate limit reached');
      }

      const code = String(randomInt(100000, 1_000_000));
      await sendVerificationSms(patient.mobile, code);
      entry.patientId = patient.id;
      entry.otpHash = hashOtp(challengeId, code);
    }
  } catch {
    // Deliberately return the same challenge response to avoid revealing whether
    // a patient record exists or whether the SMS gateway accepted a message.
  }

  pendingOtp.set(challengeId, entry);
  return {
    status: 'verification_requested',
    challenge_id: challengeId,
    instruction: 'Tell the caller: If the details match our records, a one-time code has been sent to the mobile number held by the practice. Ask them to read the code back. If no code arrives, transfer to reception.'
  };
}

export async function confirmPatientVerification({ challengeId, code }) {
  purgeExpired();
  const challenge = pendingOtp.get(challengeId);
  if (!challenge || challenge.expiresAt <= Date.now()) throw new Error('Verification failed or expired. Transfer to reception.');

  challenge.attempts += 1;
  if (challenge.attempts > 5) {
    pendingOtp.delete(challengeId);
    throw new Error('Verification failed or expired. Transfer to reception.');
  }

  const submitted = hashOtp(challengeId, String(code));
  if (!challenge.patientId || !safeEqual(submitted, challenge.otpHash)) {
    if (challenge.attempts >= 5) pendingOtp.delete(challengeId);
    throw new Error('Verification failed. Do not disclose patient information; transfer to reception if another attempt fails.');
  }

  pendingOtp.delete(challengeId);
  const patient = await getPatientForVerification(challenge.patientId);
  if (!patient) throw new Error('The patient record cannot be verified for automated actions. Transfer to reception.');

  const reference = randomUUID();
  verifiedPatients.set(reference, {
    patientId: patient.id,
    expiresAt: Date.now() + PATIENT_TTL_MS
  });
  return {
    status: 'verified',
    patient_reference: reference,
    expires_in_seconds: PATIENT_TTL_MS / 1000
  };
}

export async function practitionersForVoice() {
  const rows = await listPractitioners();
  return rows.filter(item => item.is_active === true).map(item => ({
    id: item.id,
    name: item.name || 'Practitioner',
    site_id: item.site_id || null,
    role: item.role || null
  }));
}

export async function appointmentReasonsForVoice() {
  const rows = await listAppointmentReasons();
  return rows.filter(item => item.is_active === true).map(item => ({ id: item.id, name: item.name }));
}

export async function findSlotsForVoice({ practitionerId, reasonId, dateFrom, dateTo }) {
  const { practitioner, reason } = await activePractitionerAndReason(practitionerId, reasonId);
  const duration = appointmentDuration(reasonId);
  const windows = await getPractitionerAvailability({ practitionerId, dateFrom, dateTo });
  const step = config.AVAILABILITY_SLOT_INCREMENT_MINUTES;
  const candidates = new Map();

  for (const window of windows) {
    if (window.practitioner_id !== practitionerId) continue;
    const start = new Date(window.start_time).getTime();
    const finish = new Date(window.finish_time).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(finish)) continue;

    for (let time = start; time + duration * 60_000 <= finish; time += step * 60_000) {
      const iso = new Date(time).toISOString();
      candidates.set(iso, {
        start_time: iso,
        local_time: localLabel(iso),
        duration_minutes: duration
      });
      if (candidates.size >= config.MAX_OFFERED_SLOTS) break;
    }
    if (candidates.size >= config.MAX_OFFERED_SLOTS) break;
  }

  return {
    practitioner: practitioner.name || 'Practitioner',
    appointment_type: reason.name,
    time_zone: config.PRACTICE_TIME_ZONE,
    slots: [...candidates.values()].sort((a, b) => a.start_time.localeCompare(b.start_time))
  };
}

export async function patientAppointmentsForVoice({ patientReference, from, to }) {
  const patient = verifiedPatient(patientReference);
  const start = new Date(from);
  const finish = new Date(to);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(finish.getTime()) ||
      finish <= start || finish - start > 90 * 86_400_000) {
    throw new Error('Appointment lookup range must be valid and no longer than 90 days');
  }

  const rows = await listPatientAppointments({
    patientId: patient.patientId,
    from: toUtc(from),
    to: toUtc(to)
  });

  return rows.map(item => ({
    appointment_id: item.id,
    start_time: item.start_time,
    finish_time: item.finish_time,
    duration_minutes: item.duration_minutes,
    state: item.state,
    practitioner: item.practitioner?.name || null,
    reason: item.reason?.name || null
  }));
}

async function issueAction(kind, detail) {
  purgeExpired();
  const token = randomUUID();
  pendingActions.set(token, { kind, detail, expiresAt: Date.now() + ACTION_TTL_MS });
  return token;
}

async function consumeAction(token, kind) {
  purgeExpired();
  const value = pendingActions.get(token);
  if (!value || value.kind !== kind) throw new Error('Confirmation expired. Prepare the action again.');
  pendingActions.delete(token);
  return value.detail;
}

export async function prepareBooking({ patientReference, practitionerId, reasonId, startTime, roomId }) {
  if (!writesEnabled) throw new Error('Appointment writes are disabled pending sandbox approval');
  const patient = verifiedPatient(patientReference);
  const duration = appointmentDuration(reasonId);
  const { practitioner, reason } = await activePractitionerAndReason(practitionerId, reasonId);
  const date = localDateOfIso(startTime);
  const windows = await getPractitionerAvailability({ practitionerId, dateFrom: date, dateTo: date });
  checkSlotFits(startTime, duration, windows, practitionerId);

  const detail = {
    patientId: patient.patientId,
    practitionerId,
    reasonId,
    startTime: toUtc(startTime),
    duration,
    roomId: roomId || null,
    practitionerName: practitioner.name || 'Practitioner',
    reasonName: reason.name
  };

  const token = await issueAction('booking', detail);
  return {
    status: 'awaiting_patient_confirmation',
    confirmation_token: token,
    appointment: {
      practitioner: detail.practitionerName,
      reason: detail.reasonName,
      start_time: detail.startTime,
      local_time: localLabel(detail.startTime),
      duration_minutes: duration
    },
    instruction: 'Read the appointment date, local time, practitioner and appointment type to the caller. Only call confirm_booking after the caller clearly agrees.'
  };
}

export async function confirmBooking({ confirmationToken }) {
  if (!writesEnabled) throw new Error('Appointment writes are disabled');
  const detail = await consumeAction(confirmationToken, 'booking');
  const date = localDateOfIso(detail.startTime);
  const windows = await getPractitionerAvailability({
    practitionerId: detail.practitionerId,
    dateFrom: date,
    dateTo: date
  });
  checkSlotFits(detail.startTime, detail.duration, windows, detail.practitionerId);

  const payload = {
    patient_id: detail.patientId,
    practitioner_id: detail.practitionerId,
    reason_id: detail.reasonId,
    start_time: detail.startTime,
    duration_minutes: detail.duration
  };
  if (detail.roomId) payload.room_id = detail.roomId;

  const result = await createAppointment(payload);
  if (!result?.data?.id) throw new Error('Dentally did not confirm the booking. Do not tell the caller it succeeded.');
  return {
    status: 'booked',
    appointment_id: result.data.id,
    start_time: result.data.start_time,
    finish_time: result.data.finish_time,
    duration_minutes: result.data.duration_minutes,
    state: result.data.state
  };
}

export async function cancellationReasonsForVoice() {
  const rows = await listCancellationReasons();
  return rows.map(item => ({ id: item.id, name: item.name }));
}

export async function prepareCancellation({ patientReference, appointmentId, cancellationReasonId }) {
  if (!writesEnabled) throw new Error('Appointment writes are disabled pending sandbox approval');
  const patient = verifiedPatient(patientReference);
  const appointment = await getAppointment(appointmentId);
  if (!appointment || appointment.patient?.id !== patient.patientId) throw new Error('Appointment was not found for this verified patient');
  if (!['Pending', 'Confirmed'].includes(appointment.state)) throw new Error('This appointment must be handled by reception staff');

  const reasons = await listCancellationReasons();
  const reason = reasons.find(item => item.id === cancellationReasonId && item.is_active === true);
  if (!reason) throw new Error('Cancellation reason could not be verified');

  const token = await issueAction('cancellation', {
    appointmentId,
    patientId: patient.patientId,
    cancellationReasonId,
    startTime: appointment.start_time,
    reasonName: reason.name
  });

  return {
    status: 'awaiting_patient_confirmation',
    confirmation_token: token,
    appointment_time: appointment.start_time,
    cancellation_reason: reason.name,
    instruction: 'Read the appointment date/time and cancellation reason to the caller. Only confirm after clear agreement.'
  };
}

export async function confirmCancellation({ confirmationToken }) {
  if (!writesEnabled) throw new Error('Appointment writes are disabled');
  const detail = await consumeAction(confirmationToken, 'cancellation');
  const appointment = await getAppointment(detail.appointmentId);
  if (!appointment || appointment.patient?.id !== detail.patientId ||
      !['Pending', 'Confirmed'].includes(appointment.state)) {
    throw new Error('Appointment changed and can no longer be cancelled automatically');
  }

  await cancelAppointment(detail.appointmentId, detail.cancellationReasonId);
  return { status: 'cancelled', appointment_id: detail.appointmentId, start_time: detail.startTime };
}

export async function prepareReschedule({ patientReference, appointmentId, newStartTime }) {
  if (!writesEnabled) throw new Error('Appointment writes are disabled pending sandbox approval');
  const patient = verifiedPatient(patientReference);
  const appointment = await getAppointment(appointmentId);
  if (!appointment || appointment.patient?.id !== patient.patientId) throw new Error('Appointment was not found for this verified patient');
  if (!['Pending', 'Confirmed'].includes(appointment.state)) throw new Error('This appointment must be handled by reception staff');
  if (!appointment.practitioner?.id || !appointment.duration_minutes) throw new Error('Appointment details are incomplete');

  const date = localDateOfIso(newStartTime);
  const windows = await getPractitionerAvailability({
    practitionerId: appointment.practitioner.id,
    dateFrom: date,
    dateTo: date
  });
  checkSlotFits(newStartTime, appointment.duration_minutes, windows, appointment.practitioner.id);

  const token = await issueAction('reschedule', {
    appointmentId,
    patientId: patient.patientId,
    practitionerId: appointment.practitioner.id,
    newStartTime: toUtc(newStartTime),
    duration: appointment.duration_minutes,
    reasonId: appointment.reason?.id || null
  });

  return {
    status: 'awaiting_patient_confirmation',
    confirmation_token: token,
    old_start_time: appointment.start_time,
    new_start_time: toUtc(newStartTime),
    new_local_time: localLabel(newStartTime),
    duration_minutes: appointment.duration_minutes,
    instruction: 'Read the old and new appointment date/time back. Only confirm rescheduling after the caller clearly agrees.'
  };
}

export async function confirmReschedule({ confirmationToken }) {
  if (!writesEnabled) throw new Error('Appointment writes are disabled');
  const detail = await consumeAction(confirmationToken, 'reschedule');
  const appointment = await getAppointment(detail.appointmentId);
  if (!appointment || appointment.patient?.id !== detail.patientId ||
      !['Pending', 'Confirmed'].includes(appointment.state)) {
    throw new Error('Appointment changed and can no longer be rescheduled automatically');
  }

  const date = localDateOfIso(detail.newStartTime);
  const windows = await getPractitionerAvailability({
    practitionerId: detail.practitionerId,
    dateFrom: date,
    dateTo: date
  });
  checkSlotFits(detail.newStartTime, detail.duration, windows, detail.practitionerId);

  const payload = {
    start_time: detail.newStartTime,
    duration_minutes: detail.duration
  };
  if (detail.reasonId) payload.reason_id = detail.reasonId;
  const result = await updateAppointment(detail.appointmentId, payload);
  if (!result?.data?.id) throw new Error('Dentally did not confirm the reschedule');
  return {
    status: 'rescheduled',
    appointment_id: result.data.id,
    start_time: result.data.start_time,
    finish_time: result.data.finish_time,
    state: result.data.state
  };
}
