import { BadRequest, findLimits, type FindQuery, type FindResult } from "@aqt/turnstash-api";
import { and, asc, eq, lt, ne, sql } from "drizzle-orm";
import { Effect } from "effect";

import { Db, inReadSnapshot } from "./db/client.ts";
import {
  commitLinks,
  commits,
  conversationMachines,
  conversations,
  machines,
  messages,
  t3Runs,
  t3Threads,
} from "./db/schema.ts";
import { dateWindow } from "./filters.ts";
import { isSearchedOutput, showsError } from "./searched-output.ts";
import {
  boundary,
  cut,
  fitted,
  lastReply,
  messageRows,
  type Passage,
  passagesOf,
} from "./transcript.ts";

const defaultSessions = 5;
const staleAfterMs = 3 * 86_400_000;
const maxWords = 24;
// Commands repeat paths and file names, and BM25 favours them for being short. An error in successful output is
// often only quoted in code or a log. Prose and failures say what happened.
const faintWeight = 0.7;
// People say which project they mean, while its sessions seldom name it.
const projectWeight = 1.3;
const excerptChars = 700;
const shownLinks = 3;

// A question is mostly these. They match everywhere and would bury the words that tell sessions apart.
const fillers = new Set(
  `a about after again all already also always am an and any anything are around as at away back be because been
  before being between both but by came can come could did didn do does doesn doing don done each even ever every few
  find for from gave get gets getting give go goes going gone good got had has hasn have haven having he her here him
  his how i if in instead into is isn it its itself just keep kept last least let like ll look looked made make makes
  many may maybe me mean might more most much must my need never no not now of off ok on once one only or other our
  out over own please problem put re really right s said same saw say see seen she should since so some something
  still such sure t take than that the their them then there these they thing things this those though through time
  to too tried try two under until up us use used using ve very want wants was wasn way we well went were what when
  where which while who why will with without won would yes yet you your
  aber alle als am auch auf aus bei bin bis bitte da damit dann das dass dein dem den der des die dies diese dieser
  doch dort du durch ein eine einem einen einer eines er es etwas für ganz gab gibt haben hat hatte hatten hier ich
  ihr im ist ja jetzt kam kann kein keine können mal man mehr mein mich mir mit nach nicht noch nur ob oder ohne
  schon sehr sein sich sie sind über um und uns unser unsere unserem unseren unter vom von vor war waren warum weil
  wenn wer werden wie wieder wir wird wo woher wurde zu zum zur`.split(/\s+/),
);

/** The words of a query that can tell sessions apart, or all of them when none can. */
export const wordsOf = (query: string): ReadonlyArray<string> => {
  const byKey = new Map(
    query
      // A Mac writes the umlaut of a file name as two characters.
      .normalize("NFC")
      // A backslash separates the folders of a Windows path.
      .split(/[\s\\]+/)
      .map((word) => word.replace(/"/g, "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
      .filter((word) => word !== "")
      .map((word) => [word.toLowerCase(), word]),
  );
  const telling = [...byKey].filter(([key]) => !fillers.has(key));
  return (telling.length > 0 ? telling : [...byKey]).slice(0, maxWords).map(([, word]) => word);
};

const containing = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

const machineIdOf = Effect.fn("Find.machine")(function* (wanted: string) {
  const db = yield* Db;
  const known = yield* db
    .select({ id: machines.id, name: machines.name })
    .from(machines)
    .orderBy(asc(machines.name));
  const found = known.find(
    ({ id, name }) => id === wanted || name.toLowerCase() === wanted.toLowerCase(),
  );
  if (found !== undefined) return found.id;
  return yield* new BadRequest({
    message: `No machine is named ${wanted}. Use one of: ${known.map(({ name }) => name).join(", ")}.`,
  });
});

interface Match {
  readonly sessionId: string;
  readonly messageId: string;
}

// The best message decides a session's place. BM25 already counts how many different words it holds and how rare
// they are. Counting the words of the whole session as well moved long sessions up, which mention everything.
const bestMatches = Effect.fn("Find.matches")(function* (
  words: ReadonlyArray<string>,
  query: FindQuery,
  machineId: string | undefined,
  limit: number,
) {
  const db = yield* Db;
  const text = words.map((word) => `"${word}"`).join(" ");
  const matching = (field: "text" | "output") =>
    sql`paradedb.parse_with_field(${field}, ${text}, lenient => true)`;
  const since = dateWindow({ from: query.since }).from;
  const project = query.project === undefined ? undefined : containing(query.project);
  const wanted = and(
    // A session nobody asked anything in is an approval review or a subagent that its parent reports on.
    sql`exists (select from messages m where m.conversation_id = f.id and m.role = 'user' and m.text <> '')`,
    since === null ? undefined : sql`f.ended_at >= ${since.toISOString()}::timestamptz`,
    project === undefined
      ? undefined
      : sql`(f.project_path ilike ${project} or f.project_key ilike ${project})`,
    machineId === undefined
      ? undefined
      : sql`exists (select from conversation_machines cm where cm.conversation_id = f.id and cm.machine_id = ${machineId}::uuid)`,
    query.asking === undefined
      ? undefined
      : sql`f.family not in (select family from families where conversation_key = any(string_to_array(${query.asking}, ' ')))`,
  );
  // One hit per family: a session, its subagents, and its forks, which Claude Code starts with a copy of the
  // original's messages and so with the same first timestamp. Elsewhere an equal start is a coincidence.
  return yield* db.execute<Match>(
    sql`
    with originals as (
      select *, case when provider = 'claude'
        then first_value(id) over (partition by provider, started_at order by id) else id end as original
      from conversations
    ), families as (
      select c.*, coalesce(top.original, parent.original, c.original) as family
      from originals c
      left join originals parent on parent.id = c.parent_id
      left join originals top on top.id = parent.parent_id
    ), hits as (
      select conversation_id, id as message_id, false as tool, false as failed, paradedb.score(id) as score
      from messages where id @@@ ${matching("text")}
      union all
      select t.conversation_id, m.id, true, t.status = 'error', paradedb.score(t.id)
      from tool_executions t
      join messages m on m.conversation_id = t.conversation_id and m.message_key = t.message_key
      where ${isSearchedOutput(sql`t`)} and t.id @@@ ${matching("output")}
    ), matched as (
      select f.id, f.family, f.message_count, f.ended_at, hits.message_id, hits.tool, hits.failed, hits.score,
        max(hits.score) over (partition by f.family) as best,
        string_to_array(lower(replace(f.project_path, '\\', '/')), '/')
          && string_to_array(${words.join(" ").toLowerCase()}, ' ') as names_project
      from hits join families f on f.id = hits.conversation_id
      where ${wanted}
    ), weighed as (
      select matched.*, case
        when failed or not tool and jsonb_path_exists(m.parts, '$[*] ? (@.type == "text")') then score
        else score * ${faintWeight}::float8
      end as weight
      from matched join messages m on m.id = matched.message_id
      -- A lower score loses to the family's best one at any weight.
      where score >= best * ${faintWeight}::float8
    ), sessions as (
      select distinct on (family) id, message_id, ended_at,
        weight * case when names_project then ${projectWeight}::float8 else 1 end as weight
      from weighed order by family, weighed.weight desc, message_count desc, tool, message_id
    )
    select id as "sessionId", message_id as "messageId"
    from sessions order by weight desc, ended_at desc, id limit ${limit}`,
    "objects",
  );
});

/** The part of the passages that holds the most different words, starting a little before the first of them. */
export const excerptOf = (passages: ReadonlyArray<Passage>, words: ReadonlyArray<string>) => {
  // The index matches other forms of a word, so look for its stem.
  const wanted = words.map((word) =>
    word.toLowerCase().replace(/(?<=.{4})(?:e?s|e?d|ing|er)$/, ""),
  );
  let best = { count: 0, source: passages[0]?.source ?? "reply", start: 0, text: "" };
  for (const { source, text } of passages) {
    const lower = text.toLowerCase();
    const found = wanted
      .flatMap((word) => {
        const places: Array<{ readonly word: string; readonly at: number }> = [];
        let at = lower.indexOf(word);
        while (at !== -1 && places.length < 50) {
          places.push({ word, at });
          at = lower.indexOf(word, at + word.length);
        }
        return places;
      })
      .toSorted((a, b) => a.at - b.at);
    for (const [index, { at }] of found.entries()) {
      const near = new Set<string>();
      for (let next = index; (found[next]?.at ?? Infinity) < at + excerptChars / 2; next++)
        near.add(found[next]?.word ?? "");
      if (near.size > best.count) best = { count: near.size, source, start: at, text };
    }
  }
  if (best.count === 0) best = { ...best, text: passages[0]?.text ?? "" };
  return {
    source: best.source,
    // A shorter excerpt also has less before the match, so that it still shows the match.
    excerpt: (chars: number) => {
      const start = boundary(best.text, Math.max(0, best.start - Math.floor(chars / 6)));
      return `${start === 0 ? "" : "…"}${cut(best.text.slice(start), chars)}`;
    },
  };
};

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

const requestOf = Effect.fn("Find.request")(function* (id: string) {
  const db = yield* Db;
  const [first] = yield* (
    db
      .select({ text: sql<string>`left(${messages.text}, 2000)` })
      .from(messages)
      .where(and(eq(messages.conversationId, id), eq(messages.role, "user"), ne(messages.text, "")))
      // Slash commands and reminders come in tags, ahead of what the user wrote.
      .orderBy(sql`${messages.text} ~ '^\\s*<'`, asc(messages.seq))
      .limit(1)
  );
  return flat((first?.text ?? "").replace(/^\[T3 Code: [^\]]*\]/, ""));
});

const describe = Effect.fn("Find.describe")(function* (match: Match, words: ReadonlyArray<string>) {
  const db = yield* Db;
  const { sessionId: id, messageId } = match;
  const [session] = yield* db.select().from(conversations).where(eq(conversations.id, id));
  const [row] = yield* messageRows(eq(messages.id, messageId), [], 1);
  if (session === undefined || row === undefined) return [];
  const [passages = []] = yield* passagesOf(id, [row]);
  // Output without an error is not searched, so it cannot be why this message matched.
  const { source, excerpt } = excerptOf(
    passages.filter(
      (passage) => passage.source !== "output" || row.role === "tool" || showsError(passage.text),
    ),
    words,
  );
  const reply = yield* lastReply(id);
  const [ending = []] = reply === undefined ? [] : yield* passagesOf(id, [reply]);
  const outcome = ending.flatMap((passage) => (passage.source === "reply" ? [passage.text] : []));
  const seenOn = yield* db
    .select({ name: machines.name })
    .from(conversationMachines)
    .innerJoin(machines, eq(machines.id, conversationMachines.machineId))
    .where(eq(conversationMachines.conversationId, id));
  const linked = yield* db
    .select({ sha: commits.sha, subject: commits.subject })
    .from(commitLinks)
    .innerJoin(commits, and(eq(commits.repo, commitLinks.repo), eq(commits.sha, commitLinks.sha)))
    .where(eq(commitLinks.conversationId, id))
    .orderBy(sql`${commits.authoredAt} desc`)
    .limit(shownLinks);
  const threads = yield* db
    .select({ pullRequests: t3Threads.pullRequests })
    .from(t3Runs)
    .innerJoin(
      t3Threads,
      and(eq(t3Threads.machineId, t3Runs.machineId), eq(t3Threads.id, t3Runs.threadId)),
    )
    .where(eq(t3Runs.nativeSessionId, session.conversationKey));
  return [
    {
      session: id,
      position: row.seq,
      parent: session.parentId,
      provider: session.provider,
      project: session.projectPath,
      machines: seenOn.map(({ name }) => name),
      date: session.startedAt.toISOString(),
      request: yield* requestOf(id),
      source,
      excerpt,
      outcome: outcome.length === 0 ? null : flat(outcome.join("\n")),
      commits: linked.map(({ sha, subject }) => `${sha.slice(0, 8)} ${cut(subject, 80)}`),
      pullRequests: [...new Set(threads.flatMap((thread) => thread.pullRequests))],
    },
  ];
});

export const find = Effect.fn("Find.run")(function* (query: FindQuery) {
  const db = yield* Db;
  const machineId = query.machine === undefined ? undefined : yield* machineIdOf(query.machine);
  const words = wordsOf(query.query);
  const limit = Math.min(query.limit ?? defaultSessions, findLimits.sessions);
  const matches = words.length === 0 ? [] : yield* bestMatches(words, query, machineId, limit);
  const hits = (yield* Effect.forEach(matches, (match) => describe(match, words))).flat();
  // More hits need the room for what they say.
  const links = hits.length > defaultSessions ? 1 : shownLinks;
  const staleMachines = yield* db
    .select({ name: machines.name, lastSeenAt: machines.lastSeenAt })
    .from(machines)
    .where(lt(machines.lastSeenAt, sql`now() - make_interval(secs => ${staleAfterMs / 1000})`));
  return fitted(excerptChars, findLimits.bytes, (chars): FindResult => ({
    hits: hits.map((hit) => ({
      ...hit,
      project: hit.project === null ? null : cut(hit.project, 100),
      request: cut(hit.request, chars * 0.35),
      excerpt: hit.excerpt(chars),
      outcome: hit.outcome === null ? null : cut(hit.outcome, chars * 0.7),
      commits: hit.commits.slice(0, links),
      pullRequests: hit.pullRequests.slice(0, links),
    })),
    staleMachines: staleMachines.flatMap(({ name, lastSeenAt }) =>
      lastSeenAt === null ? [] : [{ name, lastSeenAt: lastSeenAt.toISOString() }],
    ),
  }));
}, inReadSnapshot);
