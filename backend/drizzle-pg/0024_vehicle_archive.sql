ALTER TABLE "vehicles" ADD COLUMN "archived_at" bigint;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "sold_at" bigint;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "sale_price" bigint;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "archive_note" text;