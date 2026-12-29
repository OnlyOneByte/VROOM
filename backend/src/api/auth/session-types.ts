import type { User } from '../../db/schema';

export interface AuthSession {
  id: string;
  userId: string;
  fresh: boolean;
  expiresAt: Date;
  lastSeenAt: number | null;
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
  pendingApprovalAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  disabled: boolean;
  demo: boolean;
}

export type SessionValidationResult =
  | { session: AuthSession; user: SessionUser }
  | { session: null; user: null };

export interface SessionValidator {
  validate(token: string): Promise<SessionValidationResult>;
  invalidate(token: string): Promise<void>;
}

export interface StoredSessionDetails {
  createdAt?: number | null;
  lastSeenAt?: number | null;
  device?: string | null;
  network?: string | null;
  signInMethod?: string | null;
}

export type AuthUser = Omit<
  User,
  'disabledAt' | 'timeZone' | 'deletionRequestedAt' | 'deletionDueAt'
>;
