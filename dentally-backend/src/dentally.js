import { config } from './config.js';

let token = null;
let tokenExpiresAt = 0;
let tokenScopes = new Set();

async function getToken() {
  if (token && Date.now() < tokenExpiresAt - 120_000) return token;

  const response = await fetch(`${config.DENTALLY_API_BASE}/oauth/token`, {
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

  if (!response.ok) throw new Error(`Dentally OAuth failed: HTTP ${response.status}`);
  const body = await response.json();
  if (!body.access_token || !body.expires_in) throw new Error('Dentally OAuth response is incomplete');

  token = body.access_token;
  tokenExpiresAt = Date.now() + Number(body.expires_in) * 1000;
  tokenScopes = new Set(String(body.scope || '').split(/\s+/).filter(Boolean));
  return token;
}

async function requireScope(scope) {
  await getToken();
  if (!tokenScopes.has(scope)) {
    throw new Error(`Dentally credential is missing required scope: ${scope}`);
  }
}

export async function apiRequest(path, { method = 'GET', query = {}, body } = {}) {
  if (!path.startsWith('/') || path.includes('..')) throw new Error('Invalid Dentally API path');
  const bearer = await getToken();
  const url = new URL(`${config.DENTALLY_API_BASE}${path}`);

  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) value.forEach(v => url.searchParams.append(key, String(v)));
    else if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }

  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${bearer}`,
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
    const error = new Error(`Dentally API failed: HTTP ${response.status}`);
    error.status = response.status;
    error.problem = data;
    throw error;
  }
  return data;
}

export async function searchPatient({ firstName, lastName, dateOfBirth }) {
  await requireScope('patient:read');
  // Dentally applies the supplied search filters as OR conditions. Therefore
  // enforce an exact name + date-of-birth match locally before returning an ID.
  const result = await apiRequest('/patients/search', {
    query: { first_name: firstName, last_name: lastName, date_of_birth: dateOfBirth, limit: 100 }
  });
  const normal = value => String(value || '').trim().toLocaleLowerCase('en-GB');
  const matches = (result?.data || []).filter(p =>
    normal(p.first_name) === normal(firstName) &&
    normal(p.last_name) === normal(lastName) &&
    String(p.date_of_birth || '').slice(0, 10) === dateOfBirth
  );

  if (matches.length !== 1) {
    return { match_status: matches.length === 0 ? 'no_exact_match' : 'multiple_exact_matches' };
  }
  const p = matches[0];
  return {
    match_status: 'exact_match',
    patient: { id: p.id, display_name: [p.first_name, p.last_name].filter(Boolean).join(' ') }
  };
}

export async function listPractitioners() {
  await requireScope('practitioner:read');
  return apiRequest('/practitioners', { query: { is_active: true, limit: 100 } });
}

export async function listAppointmentReasons() {
  await requireScope('appointment:read');
  return apiRequest('/appointment_reasons', { query: { is_active: true, limit: 100 } });
}

export async function listPatientAppointments({ patientId, from, to }) {
  await requireScope('appointment:read');
  return apiRequest('/appointments', {
    query: { patient_id: patientId, start_time_from: from, start_time_to: to, limit: 100 }
  });
}

export async function getPractitionerAvailability({ practitionerId, dateFrom, dateTo }) {
  await requireScope('practitioner:availability:read');
  const from = new Date(dateFrom + 'T00:00:00Z');
  const to = new Date(dateTo + 'T00:00:00Z');
  const days = Math.floor((to - from) / 86_400_000) + 1;
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || days < 1 || days > 7) {
    throw new Error('Availability range must be between 1 and 7 calendar days');
  }
  return apiRequest('/practitioners/availabilities', {
    query: { date_from: dateFrom, date_to: dateTo, 'practitioner_ids[]': [practitionerId], limit: 100 }
  });
}

export async function createAppointment(payload) {
  await requireScope('appointment:write');
  return apiRequest('/appointments', { method: 'POST', body: payload });
}

export async function updateAppointment(appointmentId, payload) {
  await requireScope('appointment:write');
  return apiRequest(`/appointments/${appointmentId}`, { method: 'PATCH', body: payload });
}

export async function cancelAppointment(appointmentId, cancellationReasonId) {
  await requireScope('appointment:write');
  return apiRequest(`/appointments/${appointmentId}/cancel`, {
    method: 'POST', body: { cancellation_reason_id: cancellationReasonId }
  });
}
