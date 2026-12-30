-- Successful output was the largest part of the search indexes and pushed the right session down.
DROP INDEX tool_executions_bm25;--> statement-breakpoint
CREATE INDEX tool_executions_bm25 ON tool_executions USING bm25 (id, (output::pdb.source_code)) WHERE status = 'error';--> statement-breakpoint
-- Only Codex sessions hold enough system prompts and approval reviews to rebuild their search text for.
INSERT INTO dirty_conversations (provider, conversation_key)
SELECT provider, conversation_key FROM conversations WHERE provider = 'codex'
ON CONFLICT DO NOTHING;
