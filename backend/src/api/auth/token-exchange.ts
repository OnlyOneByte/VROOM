import type { Context } from 'hono';
import { logger } from '../../utils/logger';
import { withoutIdleTimeout, withTimeout } from '../../utils/timeout';
import type { getProvider } from './providers/registry';
import { IDP_TIMEOUT_MS, NoVerifiedEmailError, type OAuthFlow } from './providers/types';

async function exchangeAuthTokens(
  providerConfig: ReturnType<typeof getProvider> & object,
  code: string,
  codeVerifier: string | undefined,
  flow: OAuthFlow
) {
  const cv = providerConfig.supportsPKCE ? codeVerifier : undefined;
  const tokens = await withTimeout(
    providerConfig.validateAuthorizationCode(code, cv, flow),
    IDP_TIMEOUT_MS,
    'Sign-in token exchange'
  );
  const userInfo = await providerConfig.fetchUserInfo(tokens.accessToken);
  return userInfo;
}

export async function exchangeAuthTokensOrRedirect(
  c: Context,
  providerConfig: ReturnType<typeof getProvider> & object,
  code: string,
  codeVerifier: string | undefined,
  authProviderId: string,
  errorPrefix: string,
  flow: OAuthFlow
): Promise<
  { userInfo: Awaited<ReturnType<typeof providerConfig.fetchUserInfo>> } | { redirect: string }
> {
  try {
    const userInfo = await withoutIdleTimeout(c, () =>
      exchangeAuthTokens(providerConfig, code, codeVerifier, flow)
    );
    return { userInfo };
  } catch (err) {
    logger.error(`${errorPrefix} token exchange or user info fetch failed`, {
      error: err instanceof Error ? err.message : String(err),
      provider: authProviderId,
    });
    return { redirect: err instanceof NoVerifiedEmailError ? 'no_email' : 'provider_unavailable' };
  }
}
