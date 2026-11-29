DROP INDEX "rn_reminder_due_idx";--> statement-breakpoint
DROP INDEX "rn_reminder_odo_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "rn_reminder_user_due_idx" ON "reminder_notifications" USING btree ("reminder_id","user_id","due_date");--> statement-breakpoint
CREATE UNIQUE INDEX "rn_reminder_user_odo_idx" ON "reminder_notifications" USING btree ("reminder_id","user_id","due_odometer") WHERE "reminder_notifications"."due_odometer" IS NOT NULL;