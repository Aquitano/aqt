# Evals

Two checks for `find` and `read`, both over the same made-up sessions in [archive.ts](archive.ts). Run them from `apps/turnstash/apps/server`. Both need the test database (`mise run turnstash:db`) and empty it.

A run writes `results.json` and `summary.md` to `--out`. Git ignores `runs/`. The scores we keep are in [scores.json](scores.json), one line per run, which `--record` adds. A run compares itself with the last recorded one of the same model, or with `--baseline <results.json>`, on the cases both have.

## When you change ranking or the tools

1. `bun run eval:find --out evals/runs/before`, and the same for `eval:playtest` if you change what a tool says or returns.
2. Make one change at a time and compare: `--out evals/runs/after --baseline evals/runs/before/results.json`.
3. Tune on the cases without `heldOut` and use the others to check. Keep a change only if it helps the first and does not hurt the second. Dropping something without a loss is a win too.
4. Check a change to ranking on [your own sessions](#your-own-sessions) as well. Commit, then run both with `--record` and commit `scores.json`.

## When a new model comes out

1. `bun run eval:playtest --out evals/runs/new --model <provider/model:thinking> --samples 8`. `pi --list-models` lists the names.
2. Read `failures.md` in that folder. It has the question, the calls and the answer of every failed sample.
3. Add `--record` to keep the score. If every model passes every case, add harder ones.

## Search

Does `find` put the right session near the top? No model runs, it takes about five seconds, and the same code gives the same file every time.

```sh
bun run eval:find --out evals/runs/check
```

It prints the rank per case, how often the session comes first or in the top 5, and MRR, the mean of 1/rank. `--case <ids>` runs only some cases. `find.test.ts` runs every case in CI, and one that is not `open` fails the build when it breaks. `open` is a miss we live with for now.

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
```

It needs [Pi](https://pi.dev), signed in to the providers of the models. `--model` takes any of Pi's models, separated by commas, and defaults to DeepSeek V4.1 Flash and GPT-6.2 Sol. A name without a thinking level gets `:medium`. A run with 3 samples takes about two minutes and costs about $0.05 for DeepSeek and $0.20 for Sol. Answers vary: with `--samples 8`, two runs of DeepSeek on the same code were 8 of 152 answers apart, so do not believe less than that. A case passes when more than half of its samples do.

The model gets a fixed system prompt, the two tools and an empty folder: no shell, no files, and no instructions, skills, extensions or MCP servers of yours. [pi-extension.ts](playtest/pi-extension.ts) stops Pi before it sends a request that offers any other tool, and that ends the run. The server listens on this machine only and wants a token that each run makes up.

## Cases

They are data, in [find/cases.ts](find/cases.ts) and [playtest/cases.ts](playtest/cases.ts).

- Say in `from` where it came from. No real names, paths or transcripts: this repository is public.
- Every session is in one archive, so add one or two that share words with the question but do not answer it.
- An answer needs `right` and `wrong` examples. `grade.test.ts` checks in CI that the grader tells them apart.
