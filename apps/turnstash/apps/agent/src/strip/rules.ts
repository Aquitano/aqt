import {
  isJsonArray,
  isJsonObject,
  jsonArray,
  jsonNumber,
  jsonObject,
  jsonString,
  parseJsonObject,
  sha256Hex,
  withJsonField,
} from "@aqt/turnstash-core";
import { Predicate, type Schema } from "effect";

import { formatBytes } from "../ui.ts";

type Json = Schema.Json;
type JsonObject = Schema.JsonObject;

export const tallyTypes = [
  "images",
  "file reads",
  "searches",
  "other output",
  "copies",
  "failed",
] as const;

export interface Tally {
  items: number;
  before: number;
  after: number;
}

const empty = (): Tally => ({ items: 0, before: 0, after: 0 });
export const emptyTallies = (): Record<(typeof tallyTypes)[number], Tally> => {
  return {
    images: empty(),
    "file reads": empty(),
    searches: empty(),
    "other output": empty(),
    copies: empty(),
    failed: empty(),
  };
};

export interface FoundImage {
  readonly key: string;
  readonly bytes: Buffer;
}

// "answer" is what the owner told the agent, which arrives as the output of a tool.
type CallType = "file reads" | "searches" | "other output" | "answer";

const answers = new Set([
  "AskUserQuestion",
  "ExitPlanMode",
  "request_user_input",
  "request_user_input_async",
]);
const readers = new Set(["cat", "head", "tail", "sed", "nl", "bat", "less", "type", "gc"]).add(
  "get-content",
);
const searchers = new Set(["ls", "rg", "grep", "find", "fd", "tree", "dir", "gci", "wc", "es"])
  .add("get-childitem")
  .add("select-string")
  .add("git grep")
  .add("git ls-files");
const neutral = new Set(["cd", "echo", "pwd", "sort", "uniq", "cut", "true", "set-location"]);
// Reading back what a background command printed is that command's output, not a file.
const commandOutputFile = /[\\/](?:tasks[\\/][^\\/]+\.output|tool-results[\\/])/;

/** A command line counts as a read or a search only when every part of it is one. */
export const callTypeOfCommand = (command: string): CallType => {
  if (commandOutputFile.test(command)) return "other output";
  const parts = command
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "Q")
    .replace(/2>\s*(?:&1|\/dev\/null|\$null)/g, "")
    .split(/&&|\|\|?|;|\n/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "");
  let type: CallType | undefined;
  for (const part of parts) {
    const [name = "", argument = ""] = part.split(/\s+/);
    if (/[>`]|\$\(/.test(part)) return "other output";
    if (neutral.has(name)) continue;
    if (searchers.has(name) || searchers.has(`${name} ${argument}`)) type ??= "searches";
    else if (readers.has(name)) type ??= "file reads";
    else return "other output";
  }
  return type ?? "other output";
};

const callTypeOf = (name: string, input: Json | undefined): CallType => {
  const fields = jsonObject(input);
  const command = fields?.["command"] ?? fields?.["cmd"];
  if (answers.has(name)) return "answer";
  if (name === "Read")
    return commandOutputFile.test(jsonString(fields?.["file_path"]) ?? "")
      ? "other output"
      : "file reads";
  if (name === "Grep" || name === "Glob" || name === "LS") return "searches";
  if (Predicate.isString(command)) return callTypeOfCommand(command);
  return isJsonArray(command)
    ? callTypeOfCommand(jsonString(command.at(-1)) ?? "")
    : "other output";
};

const imageStart = /^(?:iVBORw0KGgo|\/9j\/|UklGR|R0lGOD)/;
const dataUri = /^data:image\/[\w.+-]+;base64,/;
const pdfStart = "JVBERi0";

const imageBodyOf = (value: string): string | undefined => {
  const uri = dataUri.exec(value);
  if (uri) return value.slice(uri[0].length);
  return value.length > 64 && imageStart.test(value) ? value : undefined;
};

const keptTail = 2048;
const minSaving = 256;

const endOf = (text: string) => text.slice(-keptTail).replace(/^[\uDC00-\uDFFF]/, "");

// Both return the value itself when nothing in it changed.
const mapFields = (value: JsonObject, map: (item: Json, key: string) => Json): JsonObject => {
  const entries = Object.entries(value).map(([key, item]): [string, Json] => [key, map(item, key)]);
  return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
};
const mapItems = (value: Schema.JsonArray, map: (item: Json) => Json): Json => {
  const items = value.map(map);
  return items.some((item, index) => item !== value[index]) ? items : value;
};
const withText = (block: JsonObject, text: string) =>
  text === block["text"] ? block : withJsonField(block, "text", text);

/**
 * The records of one session file, in order. `line` returns a record without its bulk, or undefined
 * to keep it as it is.
 */
export const stripper = (
  provider: "claude" | "codex",
  date: string,
  options: { readonly dropCopies: boolean },
) => {
  // Without the first half of a note, a model that resumes the session takes the note for all it was ever shown,
  // and withdraws what it said about the image.
  const leftOut = (bytes: number) =>
    `It is left out of this saved transcript to save space (${formatBytes(bytes)}, ${date}).`;
  const tallies = emptyTallies();
  const calls = new Map<string, CallType>();
  const images = new Map<string, number>();
  let found: Array<FoundImage> = [];
  const attached = new Set<string>();
  // Both copies of an image sit in one record, so remembering one saves decoding each twice.
  let lastImage: (FoundImage & { readonly value: string }) | undefined;
  let ran: Array<{ readonly type: CallType; readonly failed: boolean }> = [];

  const add = (type: keyof typeof tallies, before: number, after: number) => {
    tallies[type].items += 1;
    tallies[type].before += before;
    tallies[type].after += after;
  };

  const keyOf = (value: string, body: string) => {
    if (lastImage?.value === value) return lastImage;
    const bytes = Buffer.from(body, "base64");
    lastImage = { value, key: sha256Hex(bytes).slice(0, 16), bytes };
    return lastImage;
  };

  const imageNote = (value: string, body: string): string => {
    const { key, bytes } = keyOf(value, body);
    let note = `[This image is attached to a message above.]`;
    if (!attached.has(key)) {
      if (!images.has(key)) found.push({ key, bytes });
      images.set(key, bytes.length);
      note = `[This image was shown to you here and your replies below are based on it. ${leftOut(bytes.length)} Its file: turnstash image ${key}]`;
    }
    add("images", value.length, note.length);
    return note;
  };

  const textOf = (text: string, type: CallType, failed: boolean): string => {
    const body = imageBodyOf(text);
    if (body !== undefined) return imageNote(text, body);
    const size = Buffer.byteLength(JSON.stringify(text));
    if (type === "answer") return text;
    if (failed) {
      add("failed", size, size);
      return text;
    }
    const kept = type === "other output" ? endOf(text) : "";
    const next =
      text.length <= kept.length + minSaving
        ? text
        : kept === ""
          ? `[This output was shown to you here and your replies below are based on it. ${leftOut(size)}]`
          : `[This output was shown to you here in full and your replies below are based on it. ${leftOut(size)} It ended with:]\n${kept}`;
    add(type, size, next === text ? size : Buffer.byteLength(JSON.stringify(next)));
    return next;
  };

  // A provider's own structured copy of an output. Its shape stays, since the provider draws it from there, but
  // only a failed call keeps long text in it: the output itself holds the end of the others.
  const copyOf = (value: Json, type: CallType, failed: boolean): Json => {
    if (Predicate.isString(value)) {
      const body = imageBodyOf(value);
      if (body !== undefined) return imageNote(value, body);
      if (type === "answer" || (value.length <= minSaving * 2 && !value.startsWith(pdfStart)))
        return value;
      const size = Buffer.byteLength(JSON.stringify(value));
      const note = `[turnstash removed ${formatBytes(size)} on ${date}]`;
      add(failed ? "failed" : type, size, failed ? size : note.length + 2);
      return failed ? value : note;
    }
    if (isJsonArray(value)) {
      const listed = type === "searches" && !failed && value.length > 20;
      if (listed && value.every(Predicate.isString)) {
        add(type, JSON.stringify(value).length, 2);
        return [];
      }
      return mapItems(value, (item) => copyOf(item, type, failed));
    }
    return isJsonObject(value) ? mapFields(value, (item) => copyOf(item, type, failed)) : value;
  };

  // Images inside a message or a compacted history, each replaced by a text item of the kind around it.
  const imageItem = (item: Json): Json => {
    const block = jsonObject(item);
    if (block?.["type"] === "input_image" && Predicate.isString(block["image_url"])) {
      const body = imageBodyOf(block["image_url"]);
      if (body !== undefined)
        return { type: "input_text", text: imageNote(block["image_url"], body) };
    }
    if (block?.["type"] === "image") {
      const data = jsonString(jsonObject(block["source"])?.["data"] ?? block["data"]);
      const body = data === undefined ? undefined : imageBodyOf(data);
      if (data !== undefined && body !== undefined)
        return { type: "text", text: imageNote(data, body) };
    }
    return item;
  };

  const documentNote = (block: JsonObject): Json | undefined => {
    const data = jsonString(jsonObject(block["source"])?.["data"]);
    if (data === undefined) return undefined;
    const text = `[This document was shown to you here and your replies below are based on it. ${leftOut(data.length)}]`;
    add("file reads", data.length, text.length);
    return { type: "text", text };
  };

  const outputOf = (value: Json, type: CallType, failed: boolean): Json => {
    if (Predicate.isString(value)) return textOf(value, type, failed);
    if (!isJsonArray(value)) return value;
    return mapItems(value, (item) => {
      const source = jsonObject(item);
      if (source?.["type"] === "document") return documentNote(source) ?? item;
      const block = jsonObject(imageItem(item));
      const text = block?.["text"];
      return block !== undefined && block === item && Predicate.isString(text)
        ? withText(block, textOf(text, type, failed))
        : (block ?? item);
    });
  };

  const attach = (value: string | undefined) => {
    const body = value === undefined ? undefined : imageBodyOf(value);
    if (value !== undefined && body !== undefined) attached.add(keyOf(value, body).key);
  };

  const claude = (record: JsonObject): JsonObject => {
    const message = jsonObject(record["message"]);
    const content = message?.["content"];
    if (message === undefined || content === undefined || !isJsonArray(content)) return record;
    const repeated = record["type"] === "api-request-blob";
    const result = jsonObject(record["toolUseResult"]);
    const quietFailure = [result?.["hiddenRunFailure"], result?.["returnCodeInterpretation"]].some(
      (field) => field !== undefined,
    );
    let type: CallType = "other output";
    let failed = false;
    const next = mapItems(content, (item) => {
      const block = jsonObject(item);
      switch (block?.["type"]) {
        case "tool_use": {
          const id = jsonString(block["id"]);
          if (id !== undefined)
            calls.set(id, callTypeOf(jsonString(block["name"]) ?? "", block["input"]));
          return item;
        }
        case "tool_result": {
          type = calls.get(jsonString(block["tool_use_id"]) ?? "") ?? "other output";
          failed = block["is_error"] === true || quietFailure;
          return mapFields(block, (value, key) =>
            key === "content" ? outputOf(value, type, failed) : value,
          );
        }
        case "image": {
          if (repeated) return imageItem(item);
          attach(jsonString(jsonObject(block["source"])?.["data"]));
          return item;
        }
        case "document": {
          // The harness adds the pages of a PDF that an agent read as a message of its own.
          return record["isMeta"] === true ? (documentNote(block) ?? item) : item;
        }
        default:
          return item;
      }
    });
    return mapFields(record, (value, key) => {
      if (key === "message")
        return next === content ? value : withJsonField(message, "content", next);
      return key === "toolUseResult" ? copyOf(value, type, failed) : value;
    });
  };

  const codexFailure = /^(?:Script failed|execution error|Exit code: [1-9-])|"exit_code":-?[1-9]/;

  const codexItem = (item: JsonObject): JsonObject => {
    const failed =
      item["status"] !== "completed" ||
      (jsonNumber(item["exit_code"]) ?? 0) !== 0 ||
      jsonObject(item["result"])?.["isError"] === true;
    if (item["type"] === "CommandExecution") {
      const type = callTypeOf("", { command: item["command"] ?? null });
      ran.push({ type, failed });
      return mapFields(item, (value, key) =>
        ["aggregated_output", "stdout", "stderr", "formatted_output"].includes(key)
          ? outputOf(value, type, failed)
          : value,
      );
    }
    if (item["type"] === "McpToolCall" || item["type"] === "Extension")
      return mapFields(item, (value, key) => {
        if (key !== "result") return value;
        return Predicate.isString(value)
          ? outputOf(value, "other output", failed)
          : copyOf(value, "other output", failed);
      });
    return item;
  };

  const codexPayload = (recordType: Json | undefined, payload: JsonObject): JsonObject => {
    if (recordType === "compacted")
      return mapFields(payload, (value, key) =>
        key.endsWith("_history") && isJsonArray(value)
          ? mapItems(value, (entry) => {
              const item = jsonObject(entry);
              return item === undefined
                ? entry
                : mapFields(item, (inner, name) =>
                    (name === "content" || name === "output") && isJsonArray(inner)
                      ? mapItems(inner, imageItem)
                      : inner,
                  );
            })
          : value,
      );
    switch (payload["type"]) {
      case "item_completed": {
        const item = jsonObject(payload["item"]);
        const next = item && codexItem(item);
        return next === undefined || next === item ? payload : withJsonField(payload, "item", next);
      }
      case "message":
        for (const item of jsonArray(payload["content"]))
          attach(jsonString(jsonObject(item)?.["image_url"]));
        return payload;
      case "function_call":
      case "custom_tool_call": {
        const id = jsonString(payload["call_id"]);
        const input = jsonString(payload["arguments"]);
        if (id !== undefined)
          calls.set(
            id,
            callTypeOf(jsonString(payload["name"]) ?? "", input && parseJsonObject(input)),
          );
        return payload;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        const output = payload["output"];
        if (output === undefined) return payload;
        const called = calls.get(jsonString(payload["call_id"]) ?? "") ?? "other output";
        const texts = isJsonArray(output)
          ? output.map((item) => jsonObject(item)?.["text"])
          : [output];
        const failed =
          ran.some((command) => command.failed) ||
          texts.some((text) => Predicate.isString(text) && codexFailure.test(text));
        // A script runs any number of commands, and only their own records say what those were.
        const type =
          called === "other output" &&
          ran[0] &&
          ran.every((command) => command.type === ran[0]?.type)
            ? ran[0].type
            : called;
        ran = [];
        return mapFields(payload, (value, key) =>
          key === "output" ? outputOf(value, type, failed) : value,
        );
      }
      default:
        return payload;
    }
  };

  const codex = (record: JsonObject): JsonObject => {
    const payload = jsonObject(record["payload"]);
    if (payload === undefined) return record;
    const next = codexPayload(record["type"], payload);
    return next === payload ? record : withJsonField(record, "payload", next);
  };

  // Claude keeps what each request sent to the API a second time, in records it does not need to resume. Codex
  // events look repeated too, but its apps draw the messages of a session from them.
  const repeats = (record: JsonObject): boolean =>
    provider === "claude" &&
    /^api-request(?:-blob|-shape)?$/.test(jsonString(record["type"]) ?? "");

  const relevant =
    provider === "claude"
      ? /"(?:tool_use|tool_result|image|document)"|"type":"api-request/
      : /"(?:payload)"/;
  return {
    tallies,
    /** The size of every image taken out so far. */
    images,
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
      if (options.dropCopies && repeats(record)) {
        add("copies", text.length, 0);
        return {};
      }
      const next = provider === "claude" ? claude(record) : codex(record);
      return next === record ? undefined : next;
    },
  };
};
