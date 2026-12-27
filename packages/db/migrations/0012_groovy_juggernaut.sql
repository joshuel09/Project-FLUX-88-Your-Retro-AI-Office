ALTER TABLE "artifacts" ADD COLUMN "memory_provenance" jsonb;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_memory_provenance_check" CHECK ("artifacts"."memory_provenance" IS NULL OR (
    "artifacts"."kind" = 'text'
    AND jsonb_typeof("artifacts"."memory_provenance") = 'object'
    AND "artifacts"."memory_provenance"->>'trustStatus' = 'untrusted'
    AND CASE
      WHEN jsonb_typeof("artifacts"."memory_provenance"->'sources') = 'array'
      THEN jsonb_array_length("artifacts"."memory_provenance"->'sources') BETWEEN 1 AND 5
      ELSE false
    END
  ));