import { AppError, PayloadTooLargeError, ValidationError } from '../../errors';
import { extractErrorMessage } from '../../utils/error-handling';
import { logger } from '../../utils/logger';
import { healthCodeOf } from './provider-status';

const SERVER_PROVIDER_FAILED =
  "The server's AI provider isn't working right now. Try again later, or add your own AI provider in Settings.";

export function aiFailure(
  error: unknown,
  unreachableMessage: string,
  fromServer = false
): AppError {
  if (error instanceof ValidationError || error instanceof PayloadTooLargeError) return error;
  const message = error instanceof Error ? error.message : '';
  const code = healthCodeOf(error);
  if (fromServer && ['auth', 'permission', 'config'].includes(code ?? '')) {
    return new AppError(SERVER_PROVIDER_FAILED, 502);
  }
  if (/HTTP 429\b/.test(message)) {
    return new AppError(
      'The AI provider is limiting requests right now. Try again in a few minutes.',
      503
    );
  }
  switch (code) {
    case 'auth':
    case 'permission':
      return new AppError(
        "The AI provider didn't accept its key. Check it in Settings, then try again.",
        502
      );
    case 'busy':
      return new AppError('The AI provider is busy right now. Try again in a few minutes.', 503);
    case 'config':
      return new AppError(
        "The AI provider didn't accept the request. Check the key and model name in Settings.",
        502
      );
    default:
      return new AppError(unreachableMessage, 502);
  }
}

export async function loadAiProvider<T>(load: () => Promise<T>, fromServer = false): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.warn('AI provider could not be loaded', { error: extractErrorMessage(error) });
    throw new AppError(
      fromServer
        ? SERVER_PROVIDER_FAILED
        : "The saved AI key can't be read. Enter it again in Settings.",
      502
    );
  }
}
