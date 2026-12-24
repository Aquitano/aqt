import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const weekMs = 7 * dayMs;

const fixtures = join(import.meta.dir, "../packages/providers/test/fixtures");
const fixtureSession = "11111111-1111-4111-8111-111111111111";
const fixtureRollout = "00000000-0000-7000-0000-00000000bbbb";

interface Source {
  readonly fixture: string;
  /** The first and last fixture line of a turn, found by a string only that line holds. */
  readonly firstLine: string;
  readonly lastLine: string;
  /** Whether the fixture's first line opens every transcript, ahead of its turns. */
  readonly header: boolean;
  readonly requestsPerTurn: number;
  /** Fixture texts to replace, with the median length of what replaces them. */
  readonly texts: Readonly<Record<string, number>>;
  /** Fixture texts that name the session or its directory. */
  readonly names: (session: Session) => Readonly<Record<string, string>>;
  readonly edit: (line: string) => string;
}

const sources = {
  claude: {
    fixture: `claude/config/projects/example-slug/${fixtureSession}.jsonl`,
    firstLine: "Read src/index.ts and summarize it",
    lastLine: '"turn_duration"',
    header: false,
    // One message, then one that fell back to a second model and reports both attempts.
    requestsPerTurn: 3,
    texts: {
      "Read src/index.ts and summarize it": 220,
      "Read the entry point first.": 500,
      "Reading the entry point.": 400,
      "export const run = () => 0\\n": 2_000,
      "The loader lives in src/config.ts": 2_000,
    },
    names: ({ id, cwd }) => ({ [fixtureSession]: id, "/home/dev/project": cwd }),
    // Claude Code writes a tool's output twice, and the agent drops the second copy before it sends the record.
    edit: (line) =>
      line.replace('"numLines":1', '"content":"export const run = () => 0\\n","numLines":1'),
  },
  codex: {
    fixture: `codex/sessions/2026/09/20/rollout-2026-09-20T10-58-17-${fixtureRollout}.jsonl`,
    firstLine: '"turn_context"',
    lastLine: '"task_complete"',
    header: true,
    requestsPerTurn: 1,
    texts: {
      "SYSTEM PROMPT": 12_000,
      "list the failing tests": 220,
      "check the suite first": 300,
      "2 tests failed": 2_000,
      "two tests fail in packages/core": 400,
    },
    // Naming the parent thread after the session itself makes the fixture's subagent a session of its own.
    names: ({ id, cwd }) => ({
      [fixtureRollout]: id,
      "00000000-0000-7000-0000-00000000aaaa": id,
      "/home/user/project": cwd,
    }),
    edit: (line) => line,
  },
} as const satisfies Record<string, Source>;

type Provider = keyof typeof sources;

export interface Session {
  readonly provider: Provider;
  readonly id: string;
  readonly path: string;
  readonly cwd: string;
  /** Turns written so far, which number the ids of the next ones. */
  turns: number;
}

const timestamp = String.raw`\d{4}-\d{2}-\d{2}T[\d:.]+Z`;
// `"ordinal":4`, a weekly limit's reading and reset time, and ids such as `msg_0000000000000000000001`.
const counters = String.raw`"ordinal":\d+|"used_percent":[\d.]+|"resets_at":\d+|[a-z]+_0{6,}\w*|0{8}-0000-[47]000-[08]000-\w{12}`;

// A template holds each fixture line as alternating plain text and tokens to replace.
type Template = ReadonlyArray<ReadonlyArray<string>>;

const templatesOf = async (provider: Provider) => {
  const source: Source = sources[provider];
  const lines = (await Bun.file(join(fixtures, source.fixture)).text()).trimEnd().split("\n");
  const from = lines.findIndex((line) => line.includes(source.firstLine));
  const to = lines.findIndex((line) => line.includes(source.lastLine));
  const header = source.header ? lines.slice(0, 1) : [];
  const turn = lines.slice(from, to + 1).map(source.edit);
  const names = source.names({ provider, id: "", path: "", cwd: "", turns: 0 });
  const literals = [...Object.keys(source.texts), ...Object.keys(names)];
  const missing = literals.filter(
    (text) => ![...header, ...turn].some((line) => line.includes(text)),
  );
  if (from < 0 || to < from || missing.length > 0)
    throw new Error(`${source.fixture} changed; not found: ${missing.join(", ") || "the turn"}`);
  const token = new RegExp(
    `(${[...literals.map((text) => RegExp.escape(text)), timestamp, counters].join("|")})`,
  );
  const split = (line: string) => line.split(token);
  const startMs = Date.parse(new RegExp(timestamp).exec(turn[0] ?? "")?.[0] ?? "");
  return { header: header.map(split), turn: turn.map(split), startMs };
};

const mulberry32 = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

/**
 * Writes Claude Code and Codex transcripts by replaying one turn of each provider's test fixture with new ids,
 * times and texts. The same size always gives the same sessions; only the times follow the clock.
 */
export const createDataset = async (home: string, size: number) => {
  const random = mulberry32(1);
  const between = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const logNormal = (median: number, sigma: number) =>
    median *
    Math.exp(sigma * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()));

  // A few words are common and most are rare, as in real text, which is what the search index depends on.
  const vocabulary = Array.from({ length: 4000 }, () =>
    String.fromCharCode(...Array.from({ length: between(3, 10) }, () => between(97, 122))),
  );
  const word = () => vocabulary[Math.floor(vocabulary.length * random() ** 3)] ?? "";
  const pool = Array.from({ length: 300_000 }, (_, index) =>
    index % 12 === 11 ? `${word()}.\n` : `${word()} `,
  ).join("");
  // Escaped for JSON, because it goes into lines that are already encoded.
  const text = (median: number) => {
    const length = Math.ceil(Math.min(120_000, logNormal(median, 1.2)));
    const start = between(0, pool.length - length);
    return JSON.stringify(pool.slice(start, start + length)).slice(1, -1);
  };

  const templates = { claude: await templatesOf("claude"), codex: await templatesOf("codex") };
  const written = { bytes: 0, records: 0, requests: 0 };

  const render = (session: Session, template: Template, atMs: number) => {
    const source: Source = sources[session.provider];
    const shiftMs = atMs - templates[session.provider].startMs;
    const tag = `${session.id.slice(0, 8)}-${session.turns.toString(16).padStart(4, "0")}`;
    const values = new Map(Object.entries(source.names(session)));
    for (const [literal, median] of Object.entries(source.texts)) values.set(literal, text(median));
    const replace = (token: string) => {
      const value = values.get(token);
      if (value !== undefined) return value;
      if (token.startsWith('"ordinal"'))
        return `"ordinal":${session.turns * 100 + Number(token.slice(10))}`;
      if (token.startsWith('"used_percent"'))
        return `"used_percent":${Math.round((100 * (atMs % weekMs)) / weekMs)}`;
      if (token.startsWith('"resets_at"'))
        return `"resets_at":${(Math.floor(atMs / weekMs) + 1) * (weekMs / 1000)}`;
      if (token.startsWith("0")) return token.replace("00000000-0000", tag);
      if (token.includes("_")) return token.replace("_", `_${tag}-`);
      return new Date(Date.parse(token) + shiftMs).toISOString();
    };
    return template
      .map((pieces) => pieces.map((piece, i) => (i % 2 === 0 ? piece : replace(piece))).join(""))
      .map((line) => `${line}\n`);
  };

  /** Appends turns to a session, evenly spaced so that the last one is over at `endMs`. */
  const append = async (session: Session, turns: number, endMs: number, spacingMs: number) => {
    const { header, turn } = templates[session.provider];
    const startMs = endMs - turns * spacingMs;
    const lines = session.turns === 0 ? render(session, header, startMs) : [];
    for (let index = 0; index < turns; index++) {
      session.turns += 1;
      lines.push(...render(session, turn, startMs + index * spacingMs));
      written.requests += sources[session.provider].requestsPerTurn;
      if (index % 200 < 199 && index < turns - 1) continue;
      const chunk = lines.join("");
      written.bytes += Buffer.byteLength(chunk);
      written.records += lines.length;
      lines.length = 0;
      await appendFile(session.path, chunk);
    }
  };

  const create = async (provider: Provider, turns: number, endMs: number) => {
    // A turn of the fixtures takes up to 101 seconds.
    const spacingMs = between(2, 6) * minuteMs;
    const day = new Date(endMs - turns * spacingMs).toISOString().slice(0, 10);
    const hex = () => between(0, 0xffff_ffff).toString(16).padStart(8, "0");
    const [a, b, c] = [hex(), hex(), hex()];
    const id = `${a}-${b.slice(0, 4)}-4${b.slice(5)}-8${c.slice(5)}-${c}${a.slice(4)}`;
    const project = `project-${between(1, 20)}`;
    const path =
      provider === "claude"
        ? join(home, ".claude/projects", project, `${id}.jsonl`)
        : join(home, ".codex/sessions", ...day.split("-"), `rollout-${day}T00-00-00-${id}.jsonl`);
    // The directory does not exist, so the agent has no Git history to walk.
    const session: Session = { provider, id, path, cwd: `/home/bench/code/${project}`, turns: 0 };
    await mkdir(dirname(path), { recursive: true });
    await append(session, turns, endMs, spacingMs);
    return session;
  };

  // Two sessions hold a quarter of the data, eight end within the last hour, and the rest cover half a year,
  // thinning out toward its start.
  const now = Date.now();
  const bytesPerTurn = 20_000;
  const largest = await create("claude", Math.ceil((size * 0.15) / bytesPerTurn), now - minuteMs);
  const sessions = [
    largest,
    await create("codex", Math.ceil((size * 0.1) / bytesPerTurn), now - 9 * minuteMs),
  ];
  while (written.bytes < size) {
    const ageMs =
      sessions.length < 10 ? between(1, 55) * minuteMs : 180 * dayMs * random() ** 1.6 + minuteMs;
    const turns = Math.ceil(Math.min((size * 0.05) / bytesPerTurn, logNormal(10, 1.3)));
    sessions.push(await create(random() < 0.6 ? "claude" : "codex", turns, now - ageMs));
  }

  return {
    written,
    sessions,
    largest,
    /** A word found in some messages but far from all of them. */
    searchWord: vocabulary[400] ?? "",
    /** Adds what a few running sessions write between two syncs, mostly to the largest one. */
    appendRecent: async () => {
      await append(largest, 15, Date.now(), 2 * minuteMs);
      for (const session of sessions.slice(2, 6))
        await append(session, 1, Date.now(), 2 * minuteMs);
    },
  };
};
