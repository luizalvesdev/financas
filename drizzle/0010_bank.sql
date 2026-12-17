ALTER TYPE "public"."expense_source" RENAME VALUE 'notificacao' TO 'banco';--> statement-breakpoint
CREATE TABLE "bank_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"name" text NOT NULL,
	"account_id" uuid,
	"item_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"client_secret" text NOT NULL,
	"starts_on" date NOT NULL,
	"bank_read_at" timestamp with time zone,
	"synced_at" timestamp with time zone,
	"attempted_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_connections_member_item" UNIQUE("member_id","item_id")
);--> statement-breakpoint
ALTER TABLE "captures" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
ALTER TABLE "captures" ADD COLUMN "amount_cents" integer;--> statement-breakpoint
ALTER TABLE "captures" ADD COLUMN "purchased_on" date;--> statement-breakpoint
ALTER TABLE "bank_connections" ADD CONSTRAINT "bank_connections_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_connections" ADD CONSTRAINT "bank_connections_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_connections" ADD CONSTRAINT "bank_connections_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_connections_household_idx" ON "bank_connections" USING btree ("household_id");--> statement-breakpoint
ALTER TABLE "captures" ADD CONSTRAINT "captures_connection_id_bank_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."bank_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "captures" DROP COLUMN "device_key_id";--> statement-breakpoint
DROP TABLE "device_keys";
