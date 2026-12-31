import {
  isJsonArray,
  isJsonObject,
  jsonObject,
  jsonString,
  jsonStringAt,
  parseJsonObject,
  sha256Hex,
  withJsonField,
} from "@aqt/turnstash-core";
import { codexOutputFailed } from "@aqt/turnstash-providers";
import { Predicate, type Schema } from "effect";

import { formatBytes, oneLine } from "../ui.ts";

type Json = Schema.Json;
type JsonObject = Schema.JsonObject;

export interface StripChoices {
  readonly images: boolean;
  readonly output: boolean;
}

export interface CutExample {
  readonly date: string;
  readonly call: string;
  readonly before: number;
  readonly after: number;
}

/** What goes of one kind, with the days of its first and last record. */
export interface Tally {
  items: number;
  before: number;
  after: number;
  from: string;
  to: string;
}
export const emptyTally = (): Tally => ({ items: 0, before: 0, after: 0, from: "9999", to: "" });
export const addTally = (total: Tally, part: Tally) => {
  total.items += part.items;
  total.before += part.before;
  total.after += part.after;
  if (part.from < total.from) total.from = part.from;
  if (part.to > total.to) total.to = part.to;
};

const shownExamples = 3;
// Codex saves an output twice, and one of the two is example enough.
export const largestCuts = (examples: ReadonlyArray<CutExample>) =>
  [...new Map(examples.map((example) => [`${example.date} ${example.call}`, example])).values()]
    .toSorted((a, b) => b.before - a.before)
    .slice(0, shownExamples);

// Only the plain output of commands, file reads and searches is cut. What any other tool returned stays whole.
const plainTools = {
  claude: new Set(["Bash", "PowerShell", "Read", "Grep", "Glob"]),
  codex: new Set(["shell", "shell_command", "exec_command", "write_stdin"]),
};

const imageUri = /^data:image\/[\w.+-]+;base64,/;
const imageStart = /^(?:iVBORw0KGgo|\/9j\/|UklGR|R0lGOD)/;
const imageBodyOf = (value: string): string | undefined => {
  const uri = imageUri.exec(value);
  if (uri) return value.slice(uri[0].length);
  return value.length > 64 && imageStart.test(value) ? value : undefined;
};

const keptTail = 2048;
// Shorter text would not get shorter by the note that replaces it.
const minCut = 256;

const encodedBytes = (text: string) => Buffer.byteLength(JSON.stringify(text));

// Both return the value itself when nothing in it changed.
const mapFields = (value: JsonObject, map: (item: Json, key: string) => Json): JsonObject => {
  const entries = Object.entries(value).map(([key, item]): [string, Json] => [key, map(item, key)]);
  return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
};
const mapItems = (value: Schema.JsonArray, map: (item: Json) => Json): Json => {
  const items = value.map(map);
  return items.some((item, index) => item !== value[index]) ? items : value;
};

interface Call {
  readonly name: string;
  readonly label: string;
  /** Its output may be cut when it worked. */
  readonly plain: boolean;
}
const callOf = (name: string, input: Json | undefined, plain: boolean): Call => {
  const detail = Predicate.isString(input)
    ? input
    : jsonStringAt(input, "command", "cmd", "file_path", "path", "pattern", "url", "query");
  return { name, label: oneLine(`${name} ${detail ?? ""}`, 60), plain };
};

/** The commands a Codex script names, or undefined when it may call anything else. */
const commandsOf = (script: string): number | undefined => {
  const names = [...script.matchAll(/\bALL_TOOLS\b|\btools\b(?:\.(\w+))?/g)].map(
    ([, name]) => name,
  );
  return names.length > 0 && names.every((name) => name && plainTools.codex.has(name))
    ? names.length
    : undefined;
};

/**
 * The records of one session file, in order. `line` returns a record without its images and long output, or
 * undefined to keep it as it is.
 */
export const stripper = (
  provider: "claude" | "codex",
  days: { readonly today: string; readonly lastUsed: string },
  choices: StripChoices,
) => {
  const { today } = days;
  const images = emptyTally();
  const output = emptyTally();
  const examples: Array<CutExample> = [];
  const keys = new Map<string, number>();
  const calls = new Map<string, Call>();
  // The Codex scripts that are running, with the commands of each that are not known to have worked.
  const scripts = new Map<string, number>();
  let found: Array<{ readonly key: string; readonly bytes: Buffer }> = [];
  let last: { readonly value: string; readonly key: string; readonly size: number } | undefined;
  let date = days.lastUsed;

  const count = (tally: Tally, before: number, after: number) =>
    addTally(tally, { items: 1, before, after, from: date, to: date });

  // Without its first half, a model that resumes the session takes a note for all it was ever shown, and
  // withdraws what it said about the image.
  const imageNote = (value: string, body: string): string => {
    // Claude writes an image twice into one record.
    if (last?.value !== value) {
      const bytes = Buffer.from(body, "base64");
      const key = sha256Hex(bytes).slice(0, 16);
      last = { value, key, size: bytes.length };
      if (!keys.has(key)) found.push({ key, bytes });
      keys.set(key, bytes.length);
    }
    const note = `[This image was shown to you here and your replies below are based on it. It was moved out of this saved session to save space (${formatBytes(last.size)}, ${today}). To see it, run: turnstash image ${last.key}]`;
    count(images, value.length, note.length);
    return note;
  };

  const imageOr = (value: string, otherwise = (text: string) => text): string => {
    const body = imageBodyOf(value);
    if (body === undefined) return choices.output ? otherwise(value) : value;
    return choices.images ? imageNote(value, body) : value;
  };

  const cut = (text: string, call: Call): string => {
    if (text.length <= keptTail + minCut) return text;
    const before = encodedBytes(text);
    const tail = text.slice(-keptTail).replace(/^[\uDC00-\uDFFF]/, "");
    const next = `[This output was shown to you here in full and your replies below are based on it. It was cut in this saved session to save space (${formatBytes(before)}, ${today}). It ended with:]\n${tail}`;
    const after = encodedBytes(next);
    count(output, before, after);
    examples.push({ date, call: call.label, before, after });
    if (examples.length > 50) examples.splice(0, examples.length, ...largestCuts(examples));
    return next;
  };

  const cutCopy = (text: string): string => {
    if (text.length <= 2 * minCut) return text;
    const before = encodedBytes(text);
    const next = `[cut to save space, ${formatBytes(before)}, ${today}]`;
    count(output, before, encodedBytes(next));
    return next;
  };

  // The provider's own copy of an output next to the output itself. It keeps its shape, which the provider reads.
  const copyOf = (value: Json, plain: boolean, name?: string): Json => {
    if (Predicate.isString(value))
      return plain && /^(?:stdout|stderr|content)$/.test(name ?? "")
        ? imageOr(value, cutCopy)
        : imageOr(value);
    if (isJsonArray(value)) return mapItems(value, (item) => copyOf(item, plain));
    return isJsonObject(value) ? mapFields(value, (item, key) => copyOf(item, plain, key)) : value;
  };

  // An image among the items of an output or a message becomes a text item of the same provider.
  const itemOf = (item: Json, text: (value: string) => string): Json => {
    const block = jsonObject(item);
    const type = block?.["type"];
    if (block === undefined) return item;
    if (type === "input_image" || type === "image") {
      const data = jsonString(
        block["image_url"] ?? block["data"] ?? jsonObject(block["source"])?.["data"],
      );
      const note = data === undefined ? data : imageOr(data);
      return note === data || note === undefined
        ? item
        : { type: type === "image" ? "text" : "input_text", text: note };
    }
    const current = block["text"];
    if (!Predicate.isString(current)) return item;
    const next = text(current);
    return next === current ? item : withJsonField(block, "text", next);
  };

  const outputOf = (value: Json, call: Call | undefined, failed: boolean): Json => {
    const text = (current: string) =>
      call?.plain && !failed ? imageOr(current, (whole) => cut(whole, call)) : imageOr(current);
    if (Predicate.isString(value)) return text(value);
    return isJsonArray(value) ? mapItems(value, (item) => itemOf(item, text)) : value;
  };

  const claude = (record: JsonObject): JsonObject => {
    const message = jsonObject(record["message"]);
    const content = message?.["content"];
    if (message === undefined || content === undefined || !isJsonArray(content)) return record;
    const result = record["toolUseResult"];
    let plain: boolean | undefined;
    const next = mapItems(content, (item) => {
      const block = jsonObject(item);
      if (block?.["type"] === "tool_use") {
        const name = jsonString(block["name"]) ?? "";
        const call = callOf(name, block["input"], plainTools.claude.has(name));
        calls.set(jsonString(block["id"]) ?? "", call);
      }
      if (block?.["type"] !== "tool_result") return item;
      const call = calls.get(jsonString(block["tool_use_id"]) ?? "");
      const failed =
        block["is_error"] === true || jsonObject(result)?.["hiddenRunFailure"] !== undefined;
      plain = plain !== false && call?.plain === true && !failed;
      return mapFields(block, (value, key) =>
        key === "content" ? outputOf(value, call, failed) : value,
      );
    });
    return mapFields(record, (value, key) => {
      if (key === "message")
        return next === content ? value : withJsonField(message, "content", next);
      return key === "toolUseResult" ? copyOf(value, plain === true) : value;
    });
  };

  const codexItem = (item: JsonObject): JsonObject => {
    const type = item["type"];
    if (type === "CommandExecution") {
      const failed = item["status"] !== "completed" || item["exit_code"] !== 0;
      // Codex does not say which script a command belongs to.
      const unclear = failed || scripts.size > 1;
      for (const [id, left] of scripts) scripts.set(id, unclear ? Infinity : left - 1);
      const command = item["command"];
      const call = callOf("Shell", isJsonArray(command) ? command.at(-1) : command, true);
      return mapFields(item, (value, key) =>
        /^(?:aggregated_output|formatted_output|stdout|stderr)$/.test(key)
          ? outputOf(value, call, failed)
          : value,
      );
    }
    return type === "McpToolCall" || type === "Extension"
      ? mapFields(item, (value, key) => (key === "result" ? copyOf(value, false) : value))
      : item;
  };

  // A compacted history repeats the messages before it, and is all that Codex reads of them afterwards.
  const historyItem = (entry: Json): Json => {
    const item = jsonObject(entry);
    return item === undefined || item["role"] === "user"
      ? entry
      : mapFields(item, (value, key) =>
          key === "content" || key === "output" ? outputOf(value, undefined, false) : value,
        );
  };

  const codexPayload = (recordType: Json | undefined, payload: JsonObject): JsonObject => {
    if (recordType === "compacted")
      return mapFields(payload, (value, key) =>
        key.endsWith("_history") && isJsonArray(value) ? mapItems(value, historyItem) : value,
      );
    const type = jsonString(payload["type"]) ?? "";
    const callId = jsonString(payload["call_id"]) ?? "";
    if (type === "item_completed")
      return mapFields(payload, (value, key) =>
        key === "item" && isJsonObject(value) ? codexItem(value) : value,
      );
    if (/^(?:function|custom_tool)_call$/.test(type)) {
      // A tool of an MCP server may have the name of a built-in one.
      const space = jsonString(payload["namespace"]);
      const name = `${space === undefined ? "" : `${space}.`}${jsonString(payload["name"]) ?? ""}`;
      const given = jsonString(payload["arguments"] ?? payload["input"]) ?? "";
      const commands = name === "exec" ? commandsOf(given) : undefined;
      if (name === "exec") scripts.set(callId, commands ?? Infinity);
      const plain = commands !== undefined || plainTools.codex.has(name);
      calls.set(callId, callOf(name, parseJsonObject(given) ?? given, plain));
    }
    if (/^(?:function|custom_tool)_call_output$/.test(type)) {
      const call = calls.get(callId);
      // A script may not mention that a command failed, so its output is cut only when all are known to have worked.
      const failed =
        (scripts.get(callId) ?? 0) > 0 || codexOutputFailed(call?.name ?? "", payload["output"]);
      scripts.delete(callId);
      return mapFields(payload, (value, key) =>
        key === "output" ? outputOf(value, call, failed) : value,
      );
    }
    return payload;
  };

  const relevant =
    provider === "claude"
      ? /"tool_(?:use|result)"/
      : /"(?:compacted|item_completed|\w+_call(?:_output)?)"/;
  return {
    images,
    output,
    examples,
    /** The size of every image taken out so far, by key. */
    keys,
    /** The images taken out since the last call. */
    takeImages: () => {
      const taken = found;
      found = [];
      return taken;
    },
    line: (text: string): JsonObject | undefined => {
      if (!relevant.test(text)) return undefined;
      const record = parseJsonObject(text);
      if (record === undefined) return undefined;
      date = jsonString(record["timestamp"])?.slice(0, 10) ?? date;
      const next =
        provider === "claude"
          ? claude(record)
          : mapFields(record, (value, key) =>
              key === "payload" && isJsonObject(value)
                ? codexPayload(record["type"], value)
                : value,
            );
      return next === record ? undefined : next;
    },
  };
};
