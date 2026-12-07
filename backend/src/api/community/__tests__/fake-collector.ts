import { createHash, createPublicKey, verify } from 'node:crypto';
import type { CollectorRequest } from '../collector';
import { leadingZeroBits } from '../collector-protocol';

const INPUT_RE =
  /^sig1=\("@method" "@authority" "@path" "content-digest"\);created=(\d{1,12});keyid="([A-Za-z0-9_-]{43})";alg="ed25519"$/;
const SIGNATURE_RE = /^sig1=:([A-Za-z0-9+/]{86}==):$/;
const POW_BITS = 8;

export interface ReceivedCall {
  method: string;
  origin: string;
  path: string;
  keyId: string | null;
  owner: string | null;
  body: unknown;
}

const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

export class FakeCollector {
  readonly calls: ReceivedCall[] = [];
  readonly keys = new Map<string, number>();
  readonly submissions = new Map<string, unknown>();
  submitAnswer: number | null = null;
  submitError = 'scripted';
  deleteAnswer: number | null = null;
  powBits = POW_BITS;
  statsBody: string | null = null;
  statsEtag = '"stats-1"';

  constructor(readonly origin = 'https://stats.example.org') {}

  private verified(url: URL, init: CollectorRequest, body: Uint8Array): string | Response {
    const input = INPUT_RE.exec(init.headers['signature-input'] ?? '');
    const signature = SIGNATURE_RE.exec(init.headers.signature ?? '');
    const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
    if (!input || !signature || init.headers['content-digest'] !== digest) {
      return reply(401, { error: 'signature_malformed' });
    }
    const [, created = '0', keyId = ''] = input;
    const params = (init.headers['signature-input'] ?? '').slice('sig1='.length);
    const base = [
      `"@method": ${init.method}`,
      `"@authority": ${url.host}`,
      `"@path": ${url.pathname}`,
      `"content-digest": ${digest}`,
      `"@signature-params": ${params}`,
    ].join('\n');
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: keyId }, format: 'jwk' });
    if (!verify(null, Buffer.from(base), key, Buffer.from(signature[1] ?? '', 'base64'))) {
      return reply(401, { error: 'signature_bad_signature' });
    }
    const last = this.keys.get(keyId);
    if (last !== undefined && Number(created) <= last) return reply(409, { error: 'replayed' });
    if (last !== undefined) this.keys.set(keyId, Number(created));
    return keyId;
  }

  readonly transport = async (raw: string, init: CollectorRequest): Promise<Response> => {
    const url = new URL(raw);
    const body = init.body ?? new Uint8Array();
    const text = new TextDecoder().decode(body);
    const call: ReceivedCall = {
      method: init.method,
      origin: url.origin,
      path: url.pathname,
      keyId: null,
      owner: init.owner,
      body: text ? JSON.parse(text) : null,
    };
    this.calls.push(call);
    if (init.method === 'GET') return this.read(url, init);
    const signed = this.verified(url, init, body);
    if (signed instanceof Response) return signed;
    call.keyId = signed;
    return this.write(url, signed, call.body, init);
  };

  private read(url: URL, init: CollectorRequest): Response {
    if (url.pathname === '/v1/challenge') {
      return reply(200, {
        challenge: `${this.powBits}.9999999999.${'a'.repeat(22)}.${'b'.repeat(43)}`,
      });
    }
    if (url.pathname === '/v1/stats.json' && this.statsBody) {
      if (init.headers['if-none-match'] === this.statsEtag)
        return new Response(null, { status: 304 });
      return new Response(this.statsBody, { status: 200, headers: { etag: this.statsEtag } });
    }
    return reply(404, { error: 'not_found' });
  }

  private write(url: URL, keyId: string, payload: unknown, init: CollectorRequest): Response {
    const created = Number(INPUT_RE.exec(init.headers['signature-input'] ?? '')?.[1]);
    if (url.pathname === '/v1/register') {
      if (this.keys.has(keyId)) return reply(409, { error: 'already_registered' });
      const { challenge, nonce } = payload as { challenge: string; nonce: string };
      const digest = createHash('sha256').update(`${challenge}.${keyId}.${nonce}`).digest();
      if (leadingZeroBits(digest) < this.powBits) return reply(403, { error: 'pow_unsolved' });
      this.keys.set(keyId, created);
      return reply(201, { keyId });
    }
    if (!this.keys.has(keyId)) return reply(404, { error: 'unknown_key' });
    if (url.pathname === '/v1/submission') {
      if (this.submitAnswer) return reply(this.submitAnswer, { error: this.submitError });
      this.submissions.set(keyId, payload);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/v1/instance' && init.method === 'DELETE') {
      if (this.deleteAnswer) return reply(this.deleteAnswer, { error: 'scripted' });
      this.keys.delete(keyId);
      this.submissions.delete(keyId);
      return new Response(null, { status: 204 });
    }
    return reply(404, { error: 'not_found' });
  }

  callsTo(path: string): ReceivedCall[] {
    return this.calls.filter((call) => call.path === path);
  }
}
