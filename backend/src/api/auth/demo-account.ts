export const DEMO_USER_ID = 'demo-garage';
export const DEMO_USER_EMAIL = 'demo-garage@vroom.invalid';

export function isReservedAccount(email: string | null | undefined, ...userIds: unknown[]) {
  return email?.trim().toLowerCase() === DEMO_USER_EMAIL || userIds.includes(DEMO_USER_ID);
}
