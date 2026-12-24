import {
  emptyUsage,
  isJsonObject,
  isOmittedBlob,
  jsonArray,
  jsonString,
  storedBlobOf,
  textOfParts,
  type MessagePart,
  type NormalizedMessage,
  type NormalizedToolExecution,
  type ToolStatus,
  type Usage,
} from "@aqt/turnstash-core";
import type { Schema } from "effect";

type Defined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** Drops undefined fields, which the optional keys of the normalized schemas reject. */
export const defined = <const T extends Readonly<Record<string, unknown>>>(fields: T): Defined<T> =>
  // SAFETY: Defined<T> says exactly what the filter does: a field that may be undefined may be missing.
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Defined<T>;

export const messageOf = (
  message: Omit<NormalizedMessage, "text" | "parentMessageKey"> & {
    readonly parentMessageKey?: string | undefined;
  },
): NormalizedMessage => defined({ ...message, text: textOfParts(message.parts) });

type ToolPatch = {
  readonly [K in Exclude<keyof NormalizedToolExecution, "toolKey">]?:
    | NormalizedToolExecution[K]
    | undefined;
};

/** Tool executions pieced together from their call and their result, whichever comes first. */
export const toolLog = () => {
  const tools = new Map<string, NormalizedToolExecution>();
  return {
    get: (toolKey: string) => tools.get(toolKey),
    record: (toolKey: string, patch: ToolPatch) => {
      const known = tools.get(toolKey) ?? {
        toolKey,
        name: "unknown",
        input: null,
        output: null,
        status: "unknown",
      };
      tools.set(toolKey, { ...known, ...defined(patch) });
    },
    all: () => [...tools.values()],
  };
};

/** An image part from its data, which is base64 text or the marker left where the agent removed it. */
export const imageOf = (
  data: Schema.Json | undefined,
  mediaType: string | undefined,
): MessagePart => {
  const encoded = jsonString(data);
  return defined({
    type: "image",
    mediaType,
    bytes: isOmittedBlob(data)
      ? data.bytes
      : encoded === undefined
        ? undefined
        : Math.floor((encoded.replace(/=+$/, "").length * 3) / 4),
    ...storedBlobOf(data),
  });
};

/** The text of each item in a content array. */
export const textsOf = (content: Schema.Json | undefined): ReadonlyArray<string> =>
  jsonArray(content).flatMap((item) => {
    const text = isJsonObject(item) ? jsonString(item["text"]) : undefined;
    return text === undefined ? [] : [text];
  });

const toolStatuses: ReadonlyMap<string, ToolStatus> = new Map([
  ["completed", "ok"],
  ["success", "ok"],
  ["ok", "ok"],
  ["failed", "error"],
  ["error", "error"],
  ["incomplete", "error"],
]);

/** The status a provider's own word for it means; undefined for a call still open or a word not known. */
export const toolStatusOf = (value: Schema.Json | undefined): ToolStatus | undefined =>
  toolStatuses.get(jsonString(value)?.toLowerCase() ?? "");

/** The first item for each key. */
export const uniqueBy = <A>(
  items: ReadonlyArray<A>,
  keyOf: (item: A) => string,
): ReadonlyArray<A> => {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** Token counts with the ones a provider does not report left at zero. */
export const usageOf = (reported: Partial<Usage>): Usage => ({ ...emptyUsage, ...reported });
