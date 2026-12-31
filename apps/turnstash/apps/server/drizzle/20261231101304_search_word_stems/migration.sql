-- Someone who asks about a crash also means the session that says "it crashed".
DROP INDEX messages_bm25;--> statement-breakpoint
CREATE INDEX messages_bm25 ON messages USING bm25 (id, (text::pdb.source_code('stemmer=english')));--> statement-breakpoint
-- The condition is the one in src/searched-output.ts, which now also knows `--- FAIL: TestName` and `Access is denied`.
DROP INDEX tool_executions_bm25;--> statement-breakpoint
CREATE INDEX tool_executions_bm25 ON tool_executions USING bm25 (id, (output::pdb.source_code('stemmer=english'))) WHERE status = 'error' OR (output ~* '(error|exception|fatal|fail|failed|panic)(\]| [a-z]+\d+|\[\w+\])?: |traceback|no such file|command not found|denied|connection refused' AND output !~ '(^|\n)(1\. )?session [0-9a-f]{8}-|\{"session":"[0-9a-f]{8}-');
