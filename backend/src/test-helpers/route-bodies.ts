import type { Hono } from 'hono';
import { sessionHandleOf, storedSessionId } from '../api/auth/session-id';
import { sweepSessionOf, sweepTripCarOf } from './sweep-records';

export interface SweepCall {
  path?: string;
  body?: unknown;
  form?: () => FormData;
  headers?: Record<string, string>;
}

const DATE = '2024-06-01T00:00:00.000Z';
const POINT = { latE6: 47_606_200, lngE6: -122_332_100 };
export const SWEEP_UPLOAD_ID = '00000000-0000-4000-8000-000000000000';
export const SWEEP_JOB_ID = '00000000-0000-4000-8000-000000000001';
const FROM = 1_704_067_200;
const TO = 1_735_689_600;
const span = `start=${FROM}&end=${TO}`;
const range = `startDate=${FROM}&endDate=${TO}`;

export async function sendSweepCall(
  app: Hono,
  cookie: string,
  method: string,
  path: string,
  call: SweepCall
): Promise<Response> {
  const headers: Record<string, string> = {
    'Sec-Fetch-Site': 'same-origin',
    Cookie: cookie,
    ...call.headers,
  };
  if (call.form) return app.request(path, { method, headers, body: call.form() });
  if (call.body === undefined) return app.request(path, { method, headers });
  headers['Content-Type'] = 'application/json';
  return app.request(path, { method, headers, body: JSON.stringify(call.body) });
}

function upload(field: string, name: string, type: string, extra: Record<string, string> = {}) {
  return () => {
    const form = new FormData();
    form.set(field, new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], name, { type }));
    for (const [key, value] of Object.entries(extra)) form.set(key, value);
    return form;
  };
}

export function writeRouteCalls(vehicleId: string, memberId: string): Record<string, SweepCall> {
  const even = { method: 'even', vehicleIds: [vehicleId] };
  const coverage = { vehicleIds: [vehicleId] };
  return {
    'PATCH /api/v1/auth/me': { body: { displayName: 'Sweep' } },
    'POST /api/v1/vehicles': { body: { make: 'Kia', model: 'Rio', year: 2020 } },
    'POST /api/v1/vehicles/:vehicleId/photos': { form: upload('photo', 'car.jpg', 'image/jpeg') },
    'PUT /api/v1/vehicles/:vehicleId/drivers/rules': {
      body: { running: { kind: 'distance' }, ownership: { kind: 'payer' } },
    },
    'POST /api/v1/vehicles/:vehicleId/drivers': { body: { name: 'Sweep' } },
    'PATCH /api/v1/vehicles/:vehicleId/drivers/:driverId': { body: { name: 'Sweep' } },
    'POST /api/v1/vehicles/:vehicleId/drivers/backfill/preview': { body: { mode: 'logged' } },
    'POST /api/v1/vehicles/:vehicleId/drivers/backfill': { body: { mode: 'logged' } },
    'PUT /api/v1/vehicles/:vehicleId/car-share': { body: { enabled: true } },
    'POST /api/v1/financing/vehicles/:vehicleId/financing': {
      body: {
        financingType: 'loan',
        provider: 'Sweep Bank',
        originalAmount: 1000,
        termMonths: 12,
        startDate: DATE,
        paymentAmount: 100,
        paymentFrequency: 'monthly',
      },
    },
    'PATCH /api/v1/financing/:financingId/payment-amount': { body: { paymentAmount: 100 } },
    'POST /api/v1/expenses': {
      body: { vehicleId, category: 'maintenance', expenseAmount: 40, date: DATE, ...POINT },
    },
    'POST /api/v1/expenses/import': { body: { csv: 'date,amount\n2024-06-01,40\n' } },
    'POST /api/v1/expenses/import/detect': { body: { sample: 'Date,Odometer,Fill Amount,Price' } },
    'POST /api/v1/expenses/split': {
      body: { splitConfig: even, category: 'maintenance', date: DATE, totalAmount: 30 },
    },
    'PUT /api/v1/expenses/split/:id': { body: { splitConfig: even, totalAmount: 30 } },
    'POST /api/v1/insurance': {
      body: {
        company: 'Sweep Mutual',
        terms: [
          { startDate: DATE, endDate: '2025-06-01T00:00:00.000Z', vehicleCoverage: coverage },
        ],
      },
    },
    'POST /api/v1/insurance/:id/terms': {
      body: {
        startDate: '2025-06-01T00:00:00.000Z',
        endDate: '2026-06-01T00:00:00.000Z',
        vehicleCoverage: coverage,
      },
    },
    'PUT /api/v1/insurance/:id/terms/:termId/details': {
      body: {
        coverages: [
          { vehicleId: null, code: 'bi', limitPerPerson: 100000, limitPerAccident: 300000 },
          { vehicleId, code: 'collision', deductible: 500 },
        ],
        discounts: [{ label: 'Multi-car', amount: 40 }],
      },
    },
    'PUT /api/v1/insurance/:id/details': {
      body: { roadsidePhone: '1-800-555-0100', drivers: [{ name: 'Sweep' }] },
    },
    'POST /api/v1/insurance/:id/terms/:termId/premium-recalculation': {
      body: { timeZone: 'Etc/GMT-13', revision: 'sweep', storedPremium: 0, recalculatedPremium: 0 },
    },
    'POST /api/v1/insurance/:id/claims': {
      body: { claimDate: DATE, claimType: 'collision', payoutAmount: 100 },
    },
    'POST /api/v1/odometer/:vehicleId': { body: { odometer: 1000, recordedAt: DATE, ...POINT } },
    'POST /api/v1/photos/:entityType/:entityId': {
      path: `/api/v1/photos/vehicle/${vehicleId}`,
      form: upload('photo', 'car.jpg', 'image/jpeg'),
    },
    'POST /api/v1/providers': {
      body: {
        domain: 'storage',
        providerType: 'google-photos',
        displayName: 'Sweep photos',
        credentials: {},
      },
    },
    'POST /api/v1/receipts/parse': { form: upload('image', 'receipt.jpg', 'image/jpeg') },
    'POST /api/v1/assistant/chat': { body: { message: 'How much did I spend?' } },
    'POST /api/v1/sync': { body: { syncTypes: ['backup'] } },
    'POST /api/v1/sync/restore/from-provider': {
      headers: { 'Idempotency-Key': 'sweep-from-provider' },
      body: {
        sourceType: 'zip',
        providerId: 'sweep-provider',
        fileRef: 'backup.zip',
        mode: 'preview',
      },
    },
    'POST /api/v1/sync/restore/from-backup': {
      headers: { 'Idempotency-Key': 'sweep-from-backup' },
      form: upload('file', 'backup.zip', 'application/zip', { mode: 'preview' }),
    },
    'POST /api/v1/sync/restore/uploads': { body: { size: 4 } },
    'PUT /api/v1/sync/restore/uploads/:uploadId/parts/:part': {
      path: `/api/v1/sync/restore/uploads/${SWEEP_UPLOAD_ID}/parts/0`,
      body: 'zip',
    },
    'DELETE /api/v1/sync/restore/uploads/:uploadId': {
      path: `/api/v1/sync/restore/uploads/${SWEEP_UPLOAD_ID}`,
    },
    'POST /api/v1/sync/restore/uploads/:uploadId/restore': {
      path: `/api/v1/sync/restore/uploads/${SWEEP_UPLOAD_ID}/restore`,
      headers: { 'Idempotency-Key': 'sweep-from-upload' },
      body: { mode: 'preview' },
    },
    'POST /api/v1/reminders': {
      body: {
        name: 'Sweep',
        type: 'notification',
        frequency: 'monthly',
        startDate: DATE,
        vehicleIds: [vehicleId],
      },
    },
    'POST /api/v1/trips': {
      body: {
        vehicleId,
        startOdometer: 1100,
        endOdometer: 1100,
        purpose: 'business',
        tripDate: DATE,
        startLatE6: POINT.latE6,
        startLngE6: POINT.lngE6,
      },
    },
    'POST /api/v1/trips/active/:id/checkins': {
      path: `/api/v1/trips/active/${sweepTripCarOf(vehicleId)}/checkins`,
      body: {
        vehicleId: sweepTripCarOf(vehicleId),
        points: [
          { recordedAt: '2024-06-02T00:00:00.000Z', ...POINT, accuracyM: 12, kind: 'manual' },
          { recordedAt: '2024-06-02T00:10:00.000Z', ...POINT, kind: 'auto', clientId: 'sweep-c' },
        ],
      },
    },
    'POST /api/v1/trips/active/:id/end': {
      path: `/api/v1/trips/active/${sweepTripCarOf(vehicleId)}/end`,
      body: {
        vehicleId: sweepTripCarOf(vehicleId),
        endOdometer: 2050,
        tripDate: DATE,
        gpsDistanceM: 48_000,
        endLatE6: POINT.latE6,
        endLngE6: POINT.lngE6,
      },
    },
    'POST /api/v1/trips/active': {
      body: {
        vehicleId: sweepTripCarOf(vehicleId),
        startOdometer: 2050,
        purpose: 'business',
        startLatE6: POINT.latE6,
        startLngE6: POINT.lngE6,
        clientId: 'sweep-start',
      },
    },
    'DELETE /api/v1/location': { body: { labels: false } },
    'POST /api/v1/location/places': { body: { latE6: 47_606_200, lngE6: -122_332_100 } },
    'POST /api/v1/location/reverse': { body: { latE6: 47_606_200, lngE6: -122_332_100 } },
    'POST /api/v1/shares': { body: { vehicleId, email: 'sweep@x.test', level: 'viewer' } },
    'PUT /api/v1/shares/:id': { body: { level: 'viewer' } },
    'PUT /api/v1/shares/:id/financials': { body: { show: false } },
    'POST /api/v1/roles': { body: { scope: 'vehicle', name: 'Sweep' } },
    'PATCH /api/v1/roles/:id': { body: { name: 'Sweep' } },
    'PUT /api/v1/roles/:id/permissions': { body: { permissions: [] } },
    'POST /api/v1/role-assignments': {
      body: { userId: memberId, roleId: 'builtin_viewer', scopeId: vehicleId },
    },
    'DELETE /api/v1/role-assignments': {
      path: `/api/v1/role-assignments?userId=${memberId}&roleId=builtin_viewer&scopeId=${vehicleId}`,
    },
    'DELETE /api/v1/auth/accounts/:id': { path: `/api/v1/auth/accounts/${vehicleId}-auth` },
    'DELETE /api/v1/auth/sessions/:id': {
      path: `/api/v1/auth/sessions/${sessionHandleOf(storedSessionId(sweepSessionOf(vehicleId)))}`,
    },
    'GET /api/v1/photos/:entityType/:entityId': { path: `/api/v1/photos/vehicle/${vehicleId}` },
    'GET /api/v1/insurance/:id/premium-recalculations': {
      path: `/api/v1/insurance/${vehicleId}/premium-recalculations?timeZone=Etc/GMT-13`,
    },
    'GET /api/v1/sync/restore/jobs/:jobId': { path: `/api/v1/sync/restore/jobs/${SWEEP_JOB_ID}` },
    'GET /api/v1/photos/:entityType/:entityId/:photoId/thumbnail': {
      path: `/api/v1/photos/vehicle/${vehicleId}/${vehicleId}-2/thumbnail`,
    },
    'DELETE /api/v1/photos/:entityType/:entityId/:photoId': {
      path: `/api/v1/photos/vehicle/${vehicleId}/${vehicleId}-2`,
    },
    'POST /api/v1/shares/:id/accept': { path: `/api/v1/shares/${vehicleId}-accept/accept` },
    'POST /api/v1/shares/:id/decline': { path: `/api/v1/shares/${vehicleId}-decline/decline` },
    'POST /api/v1/transfers': { body: { vehicleId, toUserId: memberId } },
    'DELETE /api/v1/transfers/:id': { path: `/api/v1/transfers/${vehicleId}-transfer` },
    'POST /api/v1/transfers/:id/decline': {
      path: `/api/v1/transfers/${vehicleId}-offered/decline`,
    },
    'POST /api/v1/transfers/:id/accept': {
      path: `/api/v1/transfers/${vehicleId}-handover/accept`,
    },
    'DELETE /api/v1/overrides': {
      path: `/api/v1/overrides?userId=${memberId}&scope=vehicle&scopeId=${vehicleId}&permission=vehicle.read`,
    },
    'DELETE /api/v1/push/subscribe': {
      body: { endpoint: 'https://fcm.googleapis.com/fcm/send/sweep' },
    },
    'PUT /api/v1/overrides': {
      body: {
        userId: memberId,
        scope: 'vehicle',
        scopeId: vehicleId,
        permission: 'vehicle.read',
        effect: 'allow',
      },
    },
    'POST /api/v1/push/subscribe': {
      body: {
        endpoint: 'https://fcm.googleapis.com/fcm/send/sweep',
        keys: { p256dh: 'p256dh', auth: 'auth' },
      },
    },
    'GET /api/v1/auth/providers/connect/google': {
      path: '/api/v1/auth/providers/connect/google?returnTo=/settings&nonce=sweep-nonce',
    },
    'GET /api/v1/analytics/query': {
      path: `/api/v1/analytics/query?metric=cost&${span}&vehicleIds=${vehicleId}`,
    },
    'GET /api/v1/analytics/query/items': {
      path: `/api/v1/analytics/query/items?${span}&vehicleIds=${vehicleId}`,
    },
    'GET /api/v1/analytics/insights': {
      path: `/api/v1/analytics/insights?${span}&vehicleIds=${vehicleId}`,
    },
    'GET /api/v1/analytics/summary': {
      path: `/api/v1/analytics/summary?${range}&vehicleIds=${vehicleId}`,
    },
    'GET /api/v1/analytics/quick-stats': { path: `/api/v1/analytics/quick-stats?${range}` },
    'GET /api/v1/analytics/fuel-stats': { path: `/api/v1/analytics/fuel-stats?${range}` },
    'GET /api/v1/analytics/fuel-efficiency': {
      path: `/api/v1/analytics/fuel-efficiency?since=${FROM}`,
    },
    'GET /api/v1/analytics/cross-vehicle': {
      path: `/api/v1/analytics/cross-vehicle?${range}&vehicleIds=${vehicleId}`,
    },
    'GET /api/v1/analytics/fuel-advanced': { path: `/api/v1/analytics/fuel-advanced?${range}` },
    'GET /api/v1/analytics/vehicle-expenses': {
      path: `/api/v1/analytics/vehicle-expenses?${range}`,
    },
    'GET /api/v1/roles': { path: '/api/v1/roles?scope=vehicle' },
    'GET /api/v1/overrides': {
      path: `/api/v1/overrides?userId=${memberId}&scope=vehicle&scopeId=${vehicleId}`,
    },
    'PUT /api/v1/admin/server-settings': { body: { communityStats: 'off' } },
    'PUT /api/v1/admin/server-settings/private-network': { body: { entries: ['10.0.0.5'] } },
    'PUT /api/v1/admin/server-settings/ai': { body: { monthlyCap: 150 } },
    'POST /api/v1/calendar/feed': { body: {} },
    'PUT /api/v1/calendar/feed': { body: { options: {} } },
  };
}
