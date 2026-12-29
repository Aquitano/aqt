CREATE TABLE "transcript_blocks" (
	"conversation_id" uuid,
	"block" integer,
	"data" bytea NOT NULL,
	CONSTRAINT "transcript_blocks_pkey" PRIMARY KEY("conversation_id","block")
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "block" integer;--> statement-breakpoint
ALTER TABLE "tool_executions" ADD COLUMN "block" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_transcript_block" FOREIGN KEY ("conversation_id","block") REFERENCES "transcript_blocks"("conversation_id","block");--> statement-breakpoint
ALTER TABLE "tool_executions" ADD CONSTRAINT "tools_transcript_block" FOREIGN KEY ("conversation_id","block") REFERENCES "transcript_blocks"("conversation_id","block");--> statement-breakpoint
ALTER TABLE "transcript_blocks" ADD CONSTRAINT "transcript_blocks_conversation_id_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE;