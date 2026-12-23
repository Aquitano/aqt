-- Both type changes rewrite their table, which also returns the space that sealed records left in source_records.
-- Every request row used to be updated right after its insert, so clustering drops one dead row per request.
ALTER TABLE "source_records" ALTER COLUMN "content_hash" SET DATA TYPE bytea USING decode("content_hash", 'hex');--> statement-breakpoint
ALTER TABLE "valuations" RENAME COLUMN "breakdown" TO "cache_write_usd";--> statement-breakpoint
ALTER TABLE "valuations" ALTER COLUMN "cache_write_usd" SET DATA TYPE numeric(16,10) USING
	CASE WHEN jsonb_typeof("cache_write_usd") = 'object' THEN
		coalesce(("cache_write_usd" ->> 'cacheWriteUsd')::numeric, 0) + coalesce(("cache_write_usd" ->> 'cacheWrite1hUsd')::numeric, 0)
	END;--> statement-breakpoint
CLUSTER "model_requests" USING "model_requests_identity";
