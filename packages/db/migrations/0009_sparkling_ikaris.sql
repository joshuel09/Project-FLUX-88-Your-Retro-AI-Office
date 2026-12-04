DROP INDEX "approval_grants_request_idx";--> statement-breakpoint
ALTER TABLE "approval_grants" ADD COLUMN "batch_message_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "delivery_provider_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_grants_batch_message_idx" ON "approval_grants" USING btree ("approval_request_id","batch_message_id") WHERE "approval_grants"."batch_message_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_grants_request_idx" ON "approval_grants" USING btree ("approval_request_id") WHERE "approval_grants"."batch_message_id" is null;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION flux88_guard_approval_grant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request approval_requests%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'approval grants cannot be deleted'; END IF;
  SELECT * INTO request FROM approval_requests WHERE id = NEW.approval_request_id;
  IF request.status IS DISTINCT FROM 'approved' OR request.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'grant requires a live approved request';
  END IF;
  IF TG_OP = 'INSERT' AND (NEW.consumed_at IS NOT NULL OR NEW.consumed_by_run_id IS NOT NULL) THEN
    RAISE EXCEPTION 'new grant must be unconsumed';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW.id, NEW.approval_request_id, NEW.batch_message_id, NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id, OLD.approval_request_id, OLD.batch_message_id, OLD.created_at)
      OR OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL THEN
      RAISE EXCEPTION 'invalid grant consumption';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
