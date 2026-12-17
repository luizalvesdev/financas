CREATE TABLE "contribution_goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"household_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"fixed_cents" integer NOT NULL,
	"variable_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contribution_goals_household_month" UNIQUE("household_id","starts_on"),
	CONSTRAINT "contribution_goals_non_negative" CHECK ("contribution_goals"."fixed_cents" >= 0 and "contribution_goals"."variable_cents" >= 0),
	CONSTRAINT "contribution_goals_starts_on_first_day" CHECK (extract(day from "contribution_goals"."starts_on") = 1)
);
--> statement-breakpoint
ALTER TABLE "contribution_goals" ADD CONSTRAINT "contribution_goals_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE cascade ON UPDATE no action;