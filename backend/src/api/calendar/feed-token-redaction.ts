const TOKEN_LIKE = /[A-Za-z0-9_%-]{40,}/g;

export function redactFeedTokens(text: string): string {
  return text.replace(TOKEN_LIKE, '[redacted]');
}
