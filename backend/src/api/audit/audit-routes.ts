import { and, desc, eq, lt, lte, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { auditEvents, roles, users } from '../../db/schema';
import { requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';
import { requestResolver } from '../../permissions/grants';
import { zValidator } from '../../utils/validation';
import { AUDIT_ACTIONS, AUDIT_PAGE_SIZE } from './audit-log';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const ACCOUNTS_READ = 'server.users.read';

const pageSchema = z.object({
  before: z
    .string()
    .regex(/^\d{1,15}:[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  action: z.enum(AUDIT_ACTIONS as [string, ...string[]]).optional(),
  actor: z.string().regex(ID).optional(),
  until: z
    .string()
    .regex(/^\d{1,12}$/)
    .transform(Number)
    .optional(),
});

type PageQuery = z.infer<typeof pageSchema>;

function cursorOf(row: { occurredAt: number; id: string }): string {
  return `${row.occurredAt}:${row.id}`;
}

function olderThan(before: string | undefined) {
  const [at, id] = before ? before.split(':') : [];
  if (at === undefined || id === undefined) return undefined;
  return or(
    lt(auditEvents.occurredAt, Number(at)),
    and(eq(auditEvents.occurredAt, Number(at)), lt(auditEvents.id, id))
  );
}

function filtersOf(query: PageQuery) {
  return and(
    olderThan(query.before),
    query.action ? eq(auditEvents.action, query.action) : undefined,
    query.actor ? eq(auditEvents.actorUserId, query.actor) : undefined,
    query.until !== undefined ? lte(auditEvents.occurredAt, query.until) : undefined
  );
}

const roleName = sql`(select ${roles.name} from ${roles} where ${roles.id} = ${auditEvents.targetId})`;

function namesFor(seesAccounts: boolean) {
  if (!seesAccounts) {
    return {
      actorName: sql<string | null>`null`,
      targetName: sql<
        string | null
      >`case ${auditEvents.targetType} when 'role' then ${roleName} end`,
    };
  }
  return {
    actorName: sql<
      string | null
    >`(select ${users.displayName} from ${users} where ${users.id} = ${auditEvents.actorUserId})`,
    targetName: sql<string | null>`case ${auditEvents.targetType}
      when 'user' then (select ${users.displayName} from ${users} where ${users.id} = ${auditEvents.targetId})
      when 'role' then ${roleName}
      end`,
  };
}

export const auditRoutes = new Hono();

auditRoutes.use('*', requireAuth);

auditRoutes.get('/audit', authorize(serverResource), zValidator('query', pageSchema), async (c) => {
  const seesAccounts = requestResolver(c).can(ACCOUNTS_READ, { kind: 'server' }).allow;
  const { actorName, targetName } = namesFor(seesAccounts);
  const rows = await appContext()
    .asyncDb.select({
      id: auditEvents.id,
      occurredAt: auditEvents.occurredAt,
      actorUserId: auditEvents.actorUserId,
      actorKind: auditEvents.actorKind,
      action: auditEvents.action,
      targetType: auditEvents.targetType,
      targetId: auditEvents.targetId,
      details: auditEvents.details,
      actorName,
      targetName,
    })
    .from(auditEvents)
    .where(filtersOf(c.req.valid('query')))
    .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
    .limit(AUDIT_PAGE_SIZE + 1);
  const page = rows.slice(0, AUDIT_PAGE_SIZE);
  const last = page.at(-1);
  return c.json({
    success: true,
    data: {
      events: page.map((row) => ({
        id: row.id,
        occurredAt: row.occurredAt,
        actorUserId: row.actorUserId,
        actorKind: row.actorKind,
        actorName: row.actorName,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        targetName: row.targetName,
        details: row.details ? JSON.parse(row.details) : null,
      })),
      next: rows.length > AUDIT_PAGE_SIZE && last ? cursorOf(last) : null,
    },
  });
});
