import { config } from './config.js';

let cachedToken;
let expiresAt = 0;
  grantedScopes = new Set(String(payload.scope || '').split(/\s+/).filter(Boolean));

async function accessToken() {
  if (cachedToken && Date.now() < expiresAt - 120_000) return cachedToken;

  const response = await fetch(config.DENTALLY_API_BASE + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: config.DENTALLY_CLIENT_ID,
      client_secret: config.DENTALLY_CLIENT_SECRET,
      audience: config.DENTALLY_AUDIENCE
    }),
    signal: AbortSignal.timeout(10_000)
  });

  if (!response.ok) throw new Error('Dentally authentication failed with HTTP ' + response.status);
  const payload = await response.json();
  if (!payload.access_token || !payload.expires_in) throw new Error('Dentally authentication response was incomplete');

  cachedToken = payload.access_token;
  expiresAt = Date.now() + Number(payload.expires_in) * 1000;
  grantedScopes = new Set(String(payload.scope || '').split(/\s+/).filter(Boolean));
  return cachedToken;
}

export async function requireScope(scope) {
  await accessToken();
  if (!grantedScopes.has(scope)) {
    throw new Error('Dentally credentials do not include the required scope: ' + scope);
  }
}

export async function apiRequest(path, { method = 'GET', query = {}, body } = {}) {
  if (!path.startsWith('/') || path.includes('..')) throw new Error('Invalid Dentally API path');
  const bearer = await accessToken();
  const url = new URL(config.DENTALLY_API_BASE + path);

  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) value.forEach(item => url.searchParams.append(key, String(item)));
    else if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }

  const response = await fetch(url, {
    method,
    headers: {
      authorization: 'Bearer ' + bearer,
      'content-type': 'application/json',
      'Dentally-API-Version': config.DENTALLY_API_VERSION,
      'X-Practice-Id': config.DENTALLY_PRACTICE_ID
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000)
  });

  const raw = await response.text();
  let payload = null;
  try { payload = raw ? JSON.parse(raw) : null; }
  catch { payload = { detail: 'Dentally returned a non-JSON response' }; }

  if (!response.ok) {
    const error = new Error('Dentally API failed with HTTP ' + response.status);
    error.status = response.status;
    error.problem = payload;
    throw error;
  }
  return payload;
}

async function getAllPages(path, query = {}) {
  const rows = [];
  let cursor;
  for (let page = 0; page < 20; page += 1) {
    const result = await apiRequest(path, {
      query: { ...query, limit: 100, ...(cursor ? { cursor } : {}) }
    });
    rows.push(...(result?.data || []));
    cursor = result?.meta?.cursor || null;
    if (!cursor) return rows;
  }
  throw new Error('Dentally pagination exceeded the safe page limit');
}

const normaliseName = value => String(value || '').trim().toLocaleLowerCase('en-GB');

function e164Mobile(patient) {
  const values = (patient.phones || [])
    .filter(item => item.phone_type === 'mobile')
    .map(item => item.phone_number_normalized || '')
    .filter(value => /^\+[1-9]\d{7,14}$/.test(value));
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : null;
}

export async function findPatientForOtp({ firstName, lastName, dateOfBirth }) {
  await requireScope('patient:read');

  // Search by exact DOB only. Dentally OR-combines multiple search filters,
  // so first/last names are matched locally before returning a patient ID.
  const rows = await getAllPages('/patients/search', { date_of_birth: dateOfBirth });
  const matches = rows.filter(patient =>
    normaliseName(patient.first_name) === normaliseName(firstName) &&
    normaliseName(patient.last_name) === normaliseName(lastName) &&
    String(patient.date_of_birth || '').slice(0, 10) === dateOfBirth
  );

  if (matches.length !== 1) return null;
  const patient = matches[0];
  if (patient.is_active !== true || patient.is_appointment_booking_prevented === true) return null;

  // Dentally may omit contact fields unless the token has the relevant
  // visibility provision. Missing/ambiguous mobile numbers must fall back to staff.
  const mobile = e164Mobile(patient);
  if (!mobile) return null;
  return { id: patient.id, mobile };
}

export async function getPatientForVerification(patientId) {
  await requireScope('patient:read');
  const result = await apiRequest('/patients/' + patientId);
  const patient = result?.data;
  if (!patient || patient.is_active !== true || patient.is_appointment_booking_prevented === true) return null;
  return patient;
}

export async function listPractitioners() {
  await requireScope('practitioner:read');
  return getAllPages('/practitioners', { is_active: true });
}

export async function listAppointmentReasons() {
  await requireScope('appointment:read');
  return getAllPages('/appointment_reasons', { is_active: true });
}

export async function listCancellationReasons() {
  await requireScope('appointment:read');
  return getAllPages('/appointment_cancellation_reasons', { is_active: true });
}

function localDateInPracticeZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: config.PRACTICE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + '-' + values.month + '-' + values.day;
}

export async function getPractitionerAvailability({ practitionerId, dateFrom, dateTo }) {
  await requireScope('practitioner:availability:read');

  const from = new Date(dateFrom + 'T00:00:00Z');
  const to = new Date(dateTo + 'T00:00:00Z');
  const days = Math.floor((to - from) / 86_400_000) + 1;

  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || days < 1 || days > 7) {
    throw new Error('Availability range must be between one and seven days');
  }
  if (dateFrom < localDateInPracticeZone()) throw new Error('Availability dates cannot be in the past');

  return getAllPages('/practitioners/availabilities', {
    date_from: dateFrom,
    date_to: dateTo,
    'practitioner_ids[]': [practitionerId]
  });
}

export async function listPatientAppointments({ patientId, from, to }) {
  await requireScope('appointment:read');
  return getAllPages('/appointments', {
    patient_id: patientId,
    start_time_from: from,
    start_time_to: to
  });
}

export async function getAppointment(appointmentId) {
  await requireScope('appointment:read');
  const result = await apiRequest('/appointments/' + appointmentId);
  return result?.data || null;
}

export async function createAppointment(payload) {
  await requireScope('appointment:write');
  return apiRequest('/appointments', { method: 'POST', body: payload });
}

export async function updateAppointment(appointmentId, payload) {
  await requireScope('appointment:write');
  return apiRequest('/appointments/' + appointmentId, { method: 'PATCH', body: payload });
}

export async function cancelAppointment(appointmentId, cancellationReasonId) {
  await requireScope('appointment:write');
  return apiRequest('/appointments/' + appointmentId + '/cancel', {
    method: 'POST',
    body: { cancellation_reason_id: cancellationReasonId }
  });
}
