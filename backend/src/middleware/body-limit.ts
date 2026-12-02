import type { Context, Next } from 'hono';
import { createErrorResponse, PayloadTooLargeError } from '../errors';
import { keepRequestBunCreated } from '../utils/socket-request';

interface BodyLimitConfig {
  maxSize: number;
  message?: string | ((receivedBytes: number | null) => string);
  code?: string;
}

function toMB(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(2);
}

function tooLarge(c: Context, config: BodyLimitConfig, receivedBytes: number | null) {
  const message =
    typeof config.message === 'function'
      ? config.message(receivedBytes)
      : (config.message ??
        `Request body exceeds maximum size of ${toMB(config.maxSize)}MB` +
          (receivedBytes === null ? '' : ` (received: ${toMB(receivedBytes)}MB)`));
  return c.json(createErrorResponse(config.code ?? 'PAYLOAD_TOO_LARGE', message), 413);
}

function countedBody(
  body: ReadableStream<Uint8Array>,
  maxSize: number,
  onOverflow: () => void
): ReadableStream<Uint8Array> {
  let received = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxSize) {
          onOverflow();
          controller.error(new PayloadTooLargeError('Request body too large'));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

export function bodyLimit(config: BodyLimitConfig) {
  return async (c: Context, next: Next) => {
    const raw = c.req.raw;
    const contentLength = raw.headers.get('content-length');
    const declaredLength = contentLength && !raw.headers.has('transfer-encoding');
    if (declaredLength) {
      const size = Number.parseInt(contentLength, 10);
      if (size > config.maxSize) return tooLarge(c, config, size);
      return next();
    }
    if (!raw.body) return next();

    keepRequestBunCreated(c);
    let overflowed = false;
    const streamedBodyIsCountedUntilRead = countedBody(raw.body, config.maxSize, () => {
      overflowed = true;
    });
    c.req.raw = new Request(raw, {
      body: streamedBodyIsCountedUntilRead,
      duplex: 'half',
    } as RequestInit);
    await next();
    if (overflowed) c.res = tooLarge(c, config, null);
  };
}
