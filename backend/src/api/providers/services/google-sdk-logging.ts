import { setBackend } from 'google-logging-utils';

export function keepOAuthTokensOutOfGoogleSdkLogs(): void {
  setBackend(null);
}
