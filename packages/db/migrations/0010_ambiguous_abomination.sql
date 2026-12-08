ALTER TABLE "artifacts" ADD COLUMN "source_feedback_id" uuid;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "source_url" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "source_provenance" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_source_feedback_id_external_feedback_id_fk" FOREIGN KEY ("source_feedback_id") REFERENCES "public"."external_feedback"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_feedback_kind_unique_idx" ON "artifacts" USING btree ("source_feedback_id","kind");--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_feedback_source_check" CHECK ((
    "artifacts"."kind" IN ('github_feedback_response_draft', 'github_feedback_follow_up_task_draft', 'github_feedback_patch_draft')
    AND "artifacts"."source_feedback_id" IS NOT NULL AND "artifacts"."source_url" IS NOT NULL AND "artifacts"."source_provenance" = 'untrusted'
  ) OR (
    "artifacts"."kind" NOT IN ('github_feedback_response_draft', 'github_feedback_follow_up_task_draft', 'github_feedback_patch_draft')
    AND "artifacts"."source_feedback_id" IS NULL AND "artifacts"."source_url" IS NULL AND "artifacts"."source_provenance" IS NULL
  ));
