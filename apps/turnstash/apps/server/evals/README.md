# Evals

Two checks for `find` and `read`, both over the same made-up sessions in [archive.ts](archive.ts). Run them before and after a change to ranking, search text, or what the tools say about themselves.

Both need the test database (`mise run turnstash:db`), empty it, and write `results.json` and `summary.md` to `--out`. `runs/` is ignored by Git. Run them from `apps/turnstash/apps/server`.

## Search

Does `find` put the right session near the top? No model runs, it takes about five seconds and gives the same result every time.

```sh
bun run eval:find --out evals/runs/before
bun run eval:find --out evals/runs/after --baseline evals/runs/before/results.json
```

It prints the rank per case, how often the session comes first or in the top 5, and MRR, the mean of 1/rank. `--case <ids>` runs only some cases. `find.test.ts` runs every case in CI, and one that is not `open` fails the build when it breaks.

### Your own sessions

```sh
TURNSTASH_SERVER=https://turnstash.example.com TURNSTASH_READ_TOKEN=... \
  bun run eval:find --private ~/find-cases.json --out ~/find-runs/before
```

The file holds `[{ "id": "...", "query": "...", "session": "<id that find or the dashboard shows>" }]`, and optionally `within`, `project`, `machine`, `since` and `limit`. This needs no database. Never commit the file or its results.

## Playtest

Does a model look when it should, stop in time, and answer correctly? It gets the real `turnstash mcp` with its current text, against a server that holds the made-up sessions.

```sh
bun run eval:playtest --out evals/runs/check --case never-happened --samples 1
bun run eval:playtest --out evals/runs/after --baseline evals/runs/before/results.json
```

It needs [Pi](https://pi.dev), signed in to the providers of the models. `--model` takes Pi's names, separated by commas, and defaults to DeepSeek V4.1 Flash and GPT-6.2 Sol. A run with 3 samples takes about two minutes and costs about $0.03 for DeepSeek and $0.20 for Sol. Answers vary, so use `--samples 8` before you believe a small difference. A case passes when more than half of its samples do.

The model gets no shell, no files, no instructions, skills or extensions of yours, and an empty folder. [pi-extension.ts](playtest/pi-extension.ts) stops Pi before it sends a request that offers any tool besides `find` and `read`.

## Cases

They are data, in [find/cases.ts](find/cases.ts) and [playtest/cases.ts](playtest/cases.ts).

- `bad` reproduces a real mistake and must fail on the code or text it was written against. `guard` protects what works. `control` is ordinary work that needs no lookup. `open` is a miss we live with for now.
- Say in `from` where it came from. No real names, paths or transcripts: this repository is public.
- Tune on the cases without `heldOut` and use the others to check. Keep a change only if it helps the first and does not hurt the second. Dropping something without a loss is a win too.
- Every session is in one archive, so add one or two that share words with the question but do not answer it.
