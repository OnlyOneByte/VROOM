import { createHash } from 'node:crypto';
import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { CommunityCollectorState } from '../../db/schema';
import { markJobRun, markJobStarted, markJobStopped } from '../../utils/job-status';
import { logger } from '../../utils/logger';
import { fetchOutbound, privateEndpointPolicy } from '../../utils/outbound-url';
import { communityCollectorTarget } from '../admin/server-features';
import {
  buildSubmission,
  COLLECTOR_URL_LABEL,
  collectorOrigin,
  type GlobalStats,
  parseStatsFile,
} from './collector-payload';
import {
  type CollectorKey,
  exportCollectorKey,
  generateCollectorKey,
  importCollectorKey,
  nextCreated,
  signRequest,
  solveChallenge,
} from './collector-protocol';

export interface CollectorRequest {
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  signal: AbortSignal;
}

export type CollectorTransport = (url: string, init: CollectorRequest) => Promise<Response>;

export type CollectorStatus =
  | 'registered'
  | 'shared'
  | 'nothing_to_share'
  | 'rate_limited'
  | 'refused'
  | 'new_key'
  | 'unreachable';

const settings = CONFIG.communityStats.collector;
const MAX_CHALLENGE_LENGTH = 200;
const ETAG_RE = /^(W\/)?"[\x21\x23-\x7e]{1,200}"$/;

const outboundTransport: CollectorTransport = async (url, init) => {
  const policy = await privateEndpointPolicy();
  collectorOrigin(new URL(url).origin, policy);
  return fetchOutbound(url, init, COLLECTOR_URL_LABEL, policy);
};

let transport: CollectorTransport = outboundTransport;
let cachedStats: { etag: string; stats: GlobalStats } | null = null;

export function useCollectorTransportForTests(next: CollectorTransport | null): void {
  transport = next ?? outboundTransport;
}

let queue: Promise<unknown> = Promise.resolve();

function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work, work);
  queue = next.catch(() => {});
  return next;
}

export async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function errorCode(response: Response): Promise<string | null> {
  const text = await readCapped(response, 4096);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    return typeof parsed.error === 'string' ? parsed.error : null;
  } catch {
    return null;
  }
}

interface Session {
  state: CommunityCollectorState;
  key: CollectorKey;
}

class CollectorStateChangedError extends Error {}

function sessionFor(state: CommunityCollectorState): Session {
  return { state, key: importCollectorKey(state.keyId, state.privateKey) };
}

interface SendOptions {
  payload?: unknown;
  signed?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

async function send(
  session: Session,
  method: string,
  path: string,
  options: SendOptions = {}
): Promise<Response> {
  const { payload, signed = true } = options;
  const origin = session.state.url;
  const body =
    payload === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(payload));
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': `VROOM/${CONFIG.version}`,
    ...options.headers,
  };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  if (signed) {
    const created = nextCreated(session.state.lastCreated, Date.now());
    const saved = await repos().communityCollector.update(session.key.keyId, {
      lastCreated: created,
    });
    if (!saved) throw new CollectorStateChangedError('The collector key changed');
    session.state.lastCreated = created;
    const authority = new URL(origin).host;
    Object.assign(headers, signRequest({ method, authority, path }, body, session.key, created));
  }
  return transport(`${origin}${path}`, {
    method,
    headers,
    body: method === 'GET' ? undefined : body,
    signal: AbortSignal.timeout(options.timeoutMs ?? settings.requestTimeoutMs),
  });
}

async function record(
  session: Session,
  status: CollectorStatus,
  change: Partial<CommunityCollectorState>
): Promise<CollectorStatus> {
  Object.assign(session.state, change, { lastUploadStatus: status });
  await repos().communityCollector.update(session.key.keyId, {
    ...change,
    lastUploadStatus: status,
  });
  if (status !== 'shared' && status !== 'registered') {
    logger.info('Community collector check finished', { status });
  }
  return status;
}

const later = (now: Date, ms: number) => new Date(now.getTime() + ms);

async function replaceKey(session: Session): Promise<CollectorStatus> {
  const fresh = generateCollectorKey();
  await repos().communityCollector.update(session.key.keyId, {
    keyId: fresh.keyId,
    privateKey: exportCollectorKey(fresh),
    lastCreated: 0,
    registeredAt: null,
    nextUploadAt: null,
    lastUploadStatus: 'new_key',
  });
  logger.info('Community collector check finished', { status: 'new_key' });
  return 'new_key';
}

async function readChallenge(response: Response): Promise<string | null> {
  const text = await readCapped(response, 4096);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { challenge?: unknown };
    const { challenge } = parsed;
    return typeof challenge === 'string' && challenge.length <= MAX_CHALLENGE_LENGTH
      ? challenge
      : null;
  } catch {
    return null;
  }
}

async function register(session: Session, now: Date): Promise<CollectorStatus> {
  const issued = await send(session, 'GET', '/v1/challenge', { signed: false });
  if (!issued.ok) {
    await discard(issued);
    return record(session, 'unreachable', { nextUploadAt: later(now, settings.retryAfterMs) });
  }
  const challenge = await readChallenge(issued);
  if (!challenge) {
    return record(session, 'refused', { nextUploadAt: later(now, settings.retryAfterMs) });
  }
  const nonce = await solveChallenge(
    challenge,
    session.key.keyId,
    AbortSignal.timeout(settings.registerTimeoutMs)
  );
  const response = await send(session, 'POST', '/v1/register', { payload: { challenge, nonce } });
  if (response.status === 201) {
    await discard(response);
    return record(session, 'registered', { registeredAt: now, nextUploadAt: now });
  }
  if (response.status === 409) {
    const code = await errorCode(response);
    if (code === 'already_registered') {
      return record(session, 'registered', { registeredAt: now, nextUploadAt: now });
    }
    return replaceKey(session);
  }
  await discard(response);
  const status: CollectorStatus = response.status === 429 ? 'rate_limited' : 'refused';
  return record(session, status, { nextUploadAt: later(now, settings.retryAfterMs) });
}

function nextWeek(now: Date): Date {
  const jitter = Math.floor(Math.random() * settings.uploadJitterMs);
  return later(now, settings.uploadIntervalMs + jitter);
}

async function upload(session: Session, now: Date): Promise<CollectorStatus> {
  const repository = repos().communityCollector;
  const [rows, owners] = await Promise.all([
    repository.publishedForUpload(),
    repository.optedInOwners(),
  ]);
  const submission = buildSubmission(rows, owners, CONFIG.version);
  if (!submission) {
    return record(session, 'nothing_to_share', { nextUploadAt: nextWeek(now) });
  }
  const response = await send(session, 'PUT', '/v1/submission', { payload: submission });
  await discard(response);
  if (response.status === 204) {
    return record(session, 'shared', { lastUploadAt: now, nextUploadAt: nextWeek(now) });
  }
  if (response.status === 404 || response.status === 409) return replaceKey(session);
  const status: CollectorStatus = response.status === 429 ? 'rate_limited' : 'refused';
  return record(session, status, { nextUploadAt: later(now, settings.retryAfterMs) });
}

function statsVersion(response: Response, body: string): string {
  const etag = response.headers.get('etag');
  if (etag && ETAG_RE.test(etag)) return etag;
  return `"sha256-${createHash('sha256').update(body).digest('base64url')}"`;
}

async function refreshStats(session: Session, now: Date): Promise<void> {
  const fetchedAt = session.state.statsFetchedAt;
  if (fetchedAt && now.getTime() - fetchedAt.getTime() < settings.statsIntervalMs) return;
  const headers: Record<string, string> = session.state.statsEtag
    ? { 'if-none-match': session.state.statsEtag }
    : {};
  const response = await send(session, 'GET', '/v1/stats.json', { signed: false, headers });
  const repository = repos().communityCollector;
  if (response.status === 304) {
    await discard(response);
    await repository.update(session.key.keyId, { statsFetchedAt: now });
    return;
  }
  if (!response.ok) {
    await discard(response);
    return;
  }
  const body = await readCapped(response, settings.maxResponseBytes);
  const parsed = body === null ? null : parseStatsFile(body);
  if (body === null || !parsed) {
    logger.warn('The community collector sent a stats file this server cannot use');
    await repository.update(session.key.keyId, { statsFetchedAt: now });
    return;
  }
  await repository.update(session.key.keyId, {
    statsEtag: statsVersion(response, body),
    statsBody: body,
    statsFetchedAt: now,
  });
}

async function withdrawState(state: CommunityCollectorState): Promise<void> {
  if (state.registeredAt) {
    try {
      const response = await send(sessionFor(state), 'DELETE', '/v1/instance');
      await discard(response);
      logger.info('Left the community collector', { status: response.status });
    } catch (error) {
      logger.warn('Could not reach the community collector to leave it', {
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  await repos().communityCollector.forget();
  cachedStats = null;
}

async function openSession(target: string): Promise<Session> {
  const repository = repos().communityCollector;
  let state = await repository.state();
  if (state && state.url !== target) {
    await withdrawState(state);
    state = null;
  }
  if (!state) {
    const key = generateCollectorKey();
    state = await repository.start(target, key.keyId, exportCollectorKey(key));
  }
  return sessionFor(state);
}

export function syncWithCollector(now: Date = new Date()): Promise<CollectorStatus | null> {
  return exclusive(async () => {
    const target = communityCollectorTarget();
    if (!target) return null;
    const session = await openSession(target);
    let status: CollectorStatus | null = null;
    const due = !session.state.nextUploadAt || session.state.nextUploadAt <= now;
    if (due) {
      status = session.state.registeredAt
        ? await upload(session, now)
        : await register(session, now);
    }
    if (status === 'new_key') return status;
    await refreshStats(session, now);
    return status;
  });
}

export function reconcileCollector(): Promise<void> {
  return exclusive(async () => {
    const target = communityCollectorTarget();
    const state = await repos().communityCollector.state();
    if (state && state.url !== target) await withdrawState(state);
  });
}

export async function globalStats(): Promise<GlobalStats | null> {
  if (!communityCollectorTarget()) return null;
  const repository = repos().communityCollector;
  const etag = await repository.statsEtag();
  if (!etag) return null;
  if (cachedStats?.etag === etag) return cachedStats.stats;
  const row = await repository.statsBody();
  if (!row?.etag || !row.body) return null;
  const stats = parseStatsFile(row.body);
  if (!stats) return null;
  cachedStats = { etag: row.etag, stats };
  return stats;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
let started = false;

function checkSafely(): Promise<void> {
  return syncWithCollector().then(
    () => markJobRun('community_collector', true),
    (error: unknown) => {
      markJobRun('community_collector', false);
      logger.warn('Community collector check failed', {
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
  );
}

function scheduleNext(delayMs: number, run: number): void {
  if (run !== generation) return;
  timer = setTimeout(() => {
    timer = null;
    void checkSafely().finally(() => {
      const jitter = Math.floor(Math.random() * settings.checkIntervalMs * 0.1);
      scheduleNext(settings.checkIntervalMs + jitter, run);
    });
  }, delayMs);
}

export function communityCollectorJobScheduled(): boolean {
  return timer !== null;
}

export function startCommunityCollectorJob(): void {
  if (started || CONFIG.env === 'test' || !communityCollectorTarget()) return;
  started = true;
  const run = ++generation;
  markJobStarted('community_collector');
  scheduleNext(settings.firstCheckDelayMs, run);
}

export function stopCommunityCollectorJob(): void {
  generation++;
  started = false;
  if (timer) clearTimeout(timer);
  timer = null;
  markJobStopped('community_collector');
}
