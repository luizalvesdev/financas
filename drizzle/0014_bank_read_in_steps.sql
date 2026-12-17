ALTER TYPE "public"."capture_status" ADD VALUE 'recebido';--> statement-breakpoint
ALTER TABLE "bank_connections" ADD COLUMN "reading" jsonb;--> statement-breakpoint
ALTER TABLE "captures" ADD COLUMN "claimed_at" timestamp with time zone;