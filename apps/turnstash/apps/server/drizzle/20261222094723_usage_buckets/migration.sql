CREATE TABLE "message_buckets" (
	"conversation_id" uuid,
	"bucket_start" timestamp with time zone,
	"messages" integer NOT NULL,
	CONSTRAINT "message_buckets_pkey" PRIMARY KEY("conversation_id","bucket_start")
);
--> statement-breakpoint
CREATE TABLE "usage_buckets" (
	"conversation_id" uuid NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"provider" text NOT NULL,
	"model_id" text NOT NULL,
	"route" text,
	"requests" integer NOT NULL,
	"unpriced" integer NOT NULL,
	"cost_usd" numeric NOT NULL,
	"input_tokens" bigint NOT NULL,
	"cache_read_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"reasoning_tokens" bigint NOT NULL,
	CONSTRAINT "usage_buckets_identity" UNIQUE NULLS NOT DISTINCT("conversation_id","bucket_start","provider","model_id","route")
);
--> statement-breakpoint
INSERT INTO "message_buckets" ("conversation_id", "bucket_start", "messages")
SELECT "conversation_id", date_bin('15 minutes', "created_at", 'epoch') AS "bucket", count(*)
FROM "messages"
GROUP BY "conversation_id", "bucket";--> statement-breakpoint
INSERT INTO "usage_buckets" ("conversation_id", "bucket_start", "provider", "model_id", "route", "requests", "unpriced", "cost_usd", "input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens")
SELECT r."conversation_id", date_bin('15 minutes', r."requested_at", 'epoch') AS "bucket", r."provider", r."model_id", r."route",
	count(*), count(*) FILTER (WHERE v."cost_usd" IS NULL), coalesce(sum(v."cost_usd"), 0),
	sum(r."input_tokens"), sum(r."cache_read_tokens"), sum(r."cache_write_tokens"::bigint + r."cache_write_1h_tokens"),
	sum(r."output_tokens"), sum(r."reasoning_tokens")
FROM "model_requests" r
LEFT JOIN "valuations" v ON v."request_id" = r."id" AND v."active"
GROUP BY r."conversation_id", "bucket", r."provider", r."model_id", r."route";--> statement-breakpoint
CREATE INDEX "message_buckets_start" ON "message_buckets" ("bucket_start");--> statement-breakpoint
CREATE INDEX "usage_buckets_start" ON "usage_buckets" ("bucket_start");--> statement-breakpoint
ALTER TABLE "message_buckets" ADD CONSTRAINT "message_buckets_conversation_id_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "usage_buckets" ADD CONSTRAINT "usage_buckets_conversation_id_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE;