import { setBackend } from 'google-logging-utils';

export function keepGoogleSdkDebugLoggingOff(): void {
  setBackend(null);
}
