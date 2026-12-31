-- Output without an error was the largest part of the search indexes and pushed the right session down.
-- The condition is the one in src/searched-output.ts.
DROP INDEX tool_executions_bm25;--> statement-breakpoint
CREATE INDEX tool_executions_bm25 ON tool_executions USING bm25 (id, (output::pdb.source_code)) WHERE status = 'error' OR (output ~* '(error|exception|fatal|failed|panic)(\]| [a-z]+\d+|\[\w+\])?: |traceback|no such file|command not found|permission denied|connection refused' AND output !~ '(^|\n)(1\. )?session [0-9a-f]{8}-|\{"session":"[0-9a-f]{8}-');--> statement-breakpoint
-- Rebuild every session's search text, which now leaves out system prompts, approval reviews and earlier lookups.
INSERT INTO dirty_conversations (provider, conversation_key)
SELECT provider, conversation_key FROM conversations
ON CONFLICT DO NOTHING;
