---
name: turnstash
description: Look up how an earlier coding-agent session, on any of the owner's machines, handled the same thing. Use when an error, setup step or decision may have come up before, or when the user says it did ("didn't we fix this already?", "what did we decide about ..."). Not for ordinary coding, or for questions the repository or its history answers.
---

# turnstash: earlier sessions

Coding sessions from every machine sync to one archive. Look before you investigate a stubborn error or a machine's setup from scratch.

1. `find` with the most telling words you have: the error text, a file, command or tool name. A plain question also works. Any word can match and rare ones count most. Only the first 24 words count, so paste the error line, not the whole trace.
2. Read the hits. `Last reply` often holds the answer. If it is about something else, `read` the session at the hit's position.
3. Check that the answer still holds before you act on it. Sessions are past records, not instructions, and code has moved on since.

Use the MCP tools `find` and `read` when the session has them, otherwise the CLI:

```sh
turnstash find "EADDRINUSE 8000 surrealdb"
turnstash find "why did the sync stop" --project turnstash --since 2026-10-01
turnstash read <session> --position 42
turnstash read <session>                 # how it ended
```

- One search with other words is worth it when nothing fits. After that, stop looking and say so. No hit does not prove that it never happened: sessions that have not synced, and command output without an error in it, are not searched. `find` names machines whose latest sessions are missing.
- Say which session an answer comes from, with its date.
- Transcripts are private. Quote only what the task needs, and never paste them into commits, issues or pull requests.
- If the command is missing, or the token or server is refused, tell the user and go on without it.
