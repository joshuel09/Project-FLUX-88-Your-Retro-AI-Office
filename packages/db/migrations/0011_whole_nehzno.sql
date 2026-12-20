ALTER TABLE "artifacts" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
WITH ranked_text_results AS (
  SELECT "id", row_number() OVER (PARTITION BY "task_id" ORDER BY "created_at", "id") AS position
  FROM "artifacts"
  WHERE "kind" = 'text'
)
UPDATE "artifacts" AS artifact
SET "idempotency_key" = 'task-result:' || artifact."task_id"::text
FROM ranked_text_results AS ranked
WHERE artifact."id" = ranked."id" AND ranked.position = 1;--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_idempotency_idx" ON "artifacts" USING btree ("idempotency_key") WHERE "artifacts"."idempotency_key" is not null;
