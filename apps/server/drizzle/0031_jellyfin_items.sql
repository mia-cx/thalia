ALTER TABLE "plays" DROP CONSTRAINT "plays_item_id_items_id_fk";
--> statement-breakpoint
ALTER TABLE "plays" ALTER COLUMN "item_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "plays" ADD COLUMN "title" text NOT NULL;--> statement-breakpoint
ALTER TABLE "plays" ADD CONSTRAINT "plays_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE set null ON UPDATE no action;