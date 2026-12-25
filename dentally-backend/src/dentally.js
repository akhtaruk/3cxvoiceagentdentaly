import { config } from './config.js';

let token = null;
let tokenExpiresAt = 0;
let tokenScopes = new Set();

async function getToken() {
  if (token && Date.now() < tokenExpiresAt - 120_000) return token;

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

  if (!response.ok) throw new Error('Dentally OAuth failed: HTTP ' + response.status);
  const body = await response.json();
  if (!body.access_token || !body.expires_in) throw new Error('Dentally OAuth response is incomplete');

  token = body.access_token;
  tokenExpiresAt = Date.now() + Number(body.expires_in) * 1000;
  tokenScopes = new Set(String(body.scope || '').split(/\s+/).filter(Boolean));
  return token;
}

export async function requireScope(scope) {
  await getToken();
  if (!tokenScopes.has(scope)) {
    throw new Error('Dentally credential is missing required scope: ' + scope);
  }
}

export async function apiRequest(path, { method = 'GET', query = {}, body } = {}) {
  if (!path.startsWith('/') || path.includes('..')) throw new Error('Invalid Dentally API path');
  const bearer = await getToken();
  const url = new URL(config.DENTALLY_API_BASE + path);

  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) value.forEach(v => url.searchParams.append(key, String(v)));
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
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { detail: 'Non-JSON response' }; }

  if (!response.ok) {
    const error = new Error('Dentally API failed: HTTP ' + response.status);
    error.status = response.status;
    error.problem = data;
    throw error;
  }
  return data;
}

function normalise(value) {
  return String(value || '').trim().toLocaleLowerCase('en-GB');
}

function normalisePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

async function getAllPages(path, query = {}) {
  const records = [];
  let cursor;
  for (let page = 0; page < 20; page += 1) {
    const result = await apiRequest(path, { query: { ...query, limit: 100, cursor } });
    records.push(...(result?.data || []));
    cursor = result?.meta?.cursor;
    if (!cursor) return records;
  }
  throw new Error('Dentally result exceeded the safe pagination limit');
}

export async function searchPatient({ firstName, lastName, dateOfBirth, callerPhone }) {
  await requireScope('patient:read');

  // Dentally OR-combines patient search filters. Search by exact DOB only,
  // then apply exact first/last name and registered telephone matching here.
  const result = await getAllPages('/patients/search', { date_of_birth: dateOfBirth });
  const callerDigits = normalisePhone(callerPhone);
  if (callerDigits.length < 10) return { match_status: 'staff_assistance_required' };

  const matches = result.filter(p => {
    const nameMatches =
      normalise(p.first_name) === normalise(firstName) &&
      normalise(p.last_name) === normalise(lastName) &&
      String(p.date_of_birth || '').slice(0, 10) === dateOfBirth;
    const phoneMatches = Array.isArray(p.phones) && p.phones.some(phone => {
      const saved = normalisePhone(phone.phone_number_normalized || phone.phone_number);
      return saved.length >= 10 && saved === callerDigits;
    });
    return nameMatches && phoneMatches;
  });

  if (matches.length !== 1) {
    return { match_status: matches.length === 0 ? 'no_exact_match' : 'multiple_exact_matches' };
  }

  const patient = matches[0];
  if (patient.is_active !== true || patient.is_appointment_booking_prevented === true) {
    return { match_status: 'staff_assistance_required' };
  }

  return {
    match_status: 'exact_match',
    patient: {
      id: patient.id,
      display_name: [patient.first_name, patient.last_name].filter(Boolean).join(' ')
    }
  };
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

export async function getPractitionerAvailability({ practitionerId, dateFrom, dateTo }) {
  await requireScope('practitioner:availability:read');
  const from = new Date(dateFrom + 'T00:00:00Z');
  const to = new Date(dateTo + 'T00:00:00Z');
  const days = Math.floor((to - from) / 86_400_000) + 1;
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || days < 1 || days > 7) {
    throw new Error('Availability range must be between 1 and 7 calendar days');
  }
  if (dateFrom < new Date().toISOString().slice(0, 10)) {
    throw new Error('Availability dates must be today or in the future');
  }

  return getAllPages('/practitioners/availabilities', {
    date_from: dateFrom,
    date_to: dateTo,
    'practitioner_ids[]': [practitionerId]
  });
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
