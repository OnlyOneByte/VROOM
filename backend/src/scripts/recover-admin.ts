import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { recordAudit } from '../api/audit/audit-log';
import { DEMO_USER_ID } from '../api/auth/demo-account';
import { markAdminAssigned } from '../api/signup/store';
import type { AsyncAppDatabase } from '../db/async-sqlite';
import { permissionOverrides, roleAssignments, users } from '../db/schema';
import { assignServerRole, builtInRoleId } from '../permissions/grants';

export interface RecoveryReport {
  userId: string;
  email: string;
  enabled: boolean;
  approved: boolean;
  promoted: boolean;
  clearedDenials: number;
}

export class RecoveryError extends Error {}

export async function recoverAdmin(
  asyncDb: AsyncAppDatabase,
  email: string
): Promise<RecoveryReport> {
  const wanted = email.trim().toLowerCase();
  if (!wanted) throw new RecoveryError('Give the email of the account to recover: --email <email>');
  return asyncDb.transaction(async (tx) => {
    const matches = await tx
      .select({
        id: users.id,
        email: users.email,
        disabledAt: users.disabledAt,
        pendingApprovalAt: users.pendingApprovalAt,
      })
      .from(users)
      .where(and(eq(sql`lower(${users.email})`, wanted), ne(users.id, DEMO_USER_ID)));
    const [user] = matches;
    if (!user) throw new RecoveryError('No account on this server uses that email');
    if (matches.length > 1) throw new RecoveryError('More than one account uses that email');
    const [admin] = await tx
      .select({ id: roleAssignments.id })
      .from(roleAssignments)
      .where(
        and(
          eq(roleAssignments.userId, user.id),
          eq(roleAssignments.roleId, builtInRoleId('admin')),
          isNull(roleAssignments.scopeId)
        )
      )
      .limit(1);
    const denials = await tx
      .delete(permissionOverrides)
      .where(
        and(
          eq(permissionOverrides.userId, user.id),
          eq(permissionOverrides.scope, 'server'),
          eq(permissionOverrides.effect, 'deny')
        )
      )
      .returning({ id: permissionOverrides.id });
    const report: RecoveryReport = {
      userId: user.id,
      email: user.email,
      enabled: user.disabledAt !== null,
      approved: user.pendingApprovalAt !== null,
      promoted: admin === undefined,
      clearedDenials: denials.length,
    };
    if (report.enabled || report.approved) {
      await tx
        .update(users)
        .set({ disabledAt: null, pendingApprovalAt: null, updatedAt: new Date() })
        .where(eq(users.id, user.id));
    }
    if (report.promoted) await assignServerRole(tx, user.id, 'admin');
    await markAdminAssigned(tx);
    await recordAudit(tx, {
      action: 'admin.recovered',
      actorUserId: null,
      actorKind: 'recovery',
      targetType: 'user',
      targetId: user.id,
      details: {
        enabled: report.enabled,
        approved: report.approved,
        promoted: report.promoted,
        clearedDenials: report.clearedDenials,
      },
    });
    return report;
  });
}

export function describeRecovery(report: RecoveryReport): string {
  const changes = [
    report.enabled && 'turned the account back on',
    report.approved && 'approved the waiting account',
    report.promoted && 'made it an admin',
    report.clearedDenials > 0 &&
      `removed ${report.clearedDenials} server permission ${report.clearedDenials === 1 ? 'denial' : 'denials'}`,
  ].filter(Boolean);
  const done =
    changes.length > 0 ? changes.join(', ') : 'nothing to change, it was already an admin';
  return `Recovered ${report.email}: ${done}.`;
}

function emailArgument(args: string[]): string {
  const flag = args.indexOf('--email');
  const inline = args.find((arg) => arg.startsWith('--email='));
  return inline ? inline.slice('--email='.length) : flag >= 0 ? (args[flag + 1] ?? '') : '';
}

if (import.meta.main) {
  const { logger } = await import('../utils/logger');
  try {
    const email = emailArgument(process.argv.slice(2));
    await (await import('../db/connection')).runMigrations(undefined, { chooseFirstAdmin: false });
    const { appContext } = await import('../app-context');
    const report = await recoverAdmin(appContext().asyncDb, email);
    logger.warn('Admin recovery command ran on the host', { userId: report.userId });
    console.log(describeRecovery(report));
    process.exit(0);
  } catch (error) {
    if (!(error instanceof RecoveryError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
