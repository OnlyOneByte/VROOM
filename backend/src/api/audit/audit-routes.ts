import { and, desc, eq, lt, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { auditEvents } from '../../db/schema';
import { requireAuth } from '../../middleware';
import { authorize } from '../../permissions/authorize';
import { zValidator } from '../../utils/validation';
import { AUDIT_PAGE_SIZE } from './audit-log';

const pageSchema = z
  .object({
    before: z
      .string()
      .regex(/^\d{1,15}:[A-Za-z0-9_-]{1,64}$/)
      .optional(),
  })
  .strict();

function cursorOf(row: { occurredAt: number; id: string }): string {
  return `${row.occurredAt}:${row.id}`;
}

export const auditRoutes = new Hono();

auditRoutes.use('*', requireAuth);

auditRoutes.get(
  '/audit',
  authorize(() => ({ kind: 'server' })),
  zValidator('query', pageSchema),
  async (c) => {
    const { before } = c.req.valid('query');
    const [at, id] = before ? before.split(':') : [];
    const older =
      at !== undefined && id !== undefined
        ? or(
            lt(auditEvents.occurredAt, Number(at)),
            and(eq(auditEvents.occurredAt, Number(at)), lt(auditEvents.id, id))
          )
        : undefined;
    const rows = await appContext()
      .asyncDb.select()
      .from(auditEvents)
      .where(older)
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
          action: row.action,
          targetType: row.targetType,
          targetId: row.targetId,
          details: row.details ? JSON.parse(row.details) : null,
        })),
        next: rows.length > AUDIT_PAGE_SIZE && last ? cursorOf(last) : null,
      },
    });
  }
);
