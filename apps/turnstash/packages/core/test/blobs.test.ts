import { expect, test } from "bun:test";

import {
  extractInlineBlobs,
  nameReferences,
  omitInlineBlobs,
  omitInlineImages,
} from "../src/blobs.ts";
import { sha256Hex } from "../src/hash.ts";

test("inline base64 images give way to their size while signatures and plain records stay as they were", () => {
  const image = "iVBOR".padEnd(2000, "A");
  const signature = "EqQB".padEnd(2000, "x");
  const text = { mimeType: "text/plain", data: "plain words ".repeat(200) };
  const payload = JSON.stringify({
    message: {
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
        { type: "thinking", thinking: "plan", signature },
      ],
    },
    toolUseResult: { file: { base64: image, type: "image/png" } },
    output: [{ image_url: `data:image/jpeg;base64,${image}` }],
    result: { content: [{ type: "image", data: image, mimeType: "image/png" }, text] },
  });
  const sha256 = sha256Hex(Buffer.from(image, "base64"));
  const marker = { omitted: "base64", bytes: 1500, sha256 };
  expect(omitInlineBlobs(payload)).toBe(
    JSON.stringify({
      message: {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: marker } },
          { type: "thinking", thinking: "plan", signature },
        ],
      },
      toolUseResult: { file: { base64: marker, type: "image/png" } },
      output: [{ image_url: { ...marker, mediaType: "image/jpeg" } }],
      result: {
        content: [{ type: "image", data: marker, mimeType: "image/png" }, text],
      },
    }),
  );
  const plain = '{ "type": "user",  "text": "spacing kept" }';
  expect(omitInlineBlobs(plain)).toBe(plain);
});

test("image bodies are removed even in tool JSON without changing text fields or other media", () => {
  const data = Buffer.from([251, 255, 222, 250]).toString("base64");
  const url = "data:image/png;charset=UTF-8;base64," + encodeURIComponent(data);
  const reference = { omitted: "base64", bytes: 4, sha256: sha256Hex(Buffer.from(data, "base64")) };
  const marker = { ...reference, mediaType: "image/png" };
  const doc = { type: "application/pdf", base64: "JVBERi0xLjQ=" };
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const source = {
    url,
    text: url,
    caption: "Screenshot ![](data:image/png;base64,iVBORw0KGgoA\nAAANSUhEUgAA\nAAAA==) below.",
    untyped: { base64: doc.base64 },
    bitmap: { contentType: "image/bmp", data: "Qk1maWxl" },
    literal: JSON.stringify({ type: "image", value: "test", result: "done" }),
    encoded: { type: "image", encoding: "base64", value: data },
    png: { base64: "iVBORw0KGgoA\nAAANSUhEUgAA" },
    output: JSON.stringify({ type: "image", mimeType: "image/png", data }),
    doc,
    image: "alpine:3.18",
    images: [{ data }, { data: [1, 2, 255] }],
    generated: { type: "image_generation_call", result: data },
    drawn: { type: "Extension", result: png.toString("base64") },
    signature: "AAAA/9j/" + "A".repeat(150),
  };
  const clean = omitInlineImages(JSON.stringify(source));
  expect(JSON.parse(clean)).toEqual({
    url: marker,
    text: marker,
    caption: "Screenshot ![]([image]) below.",
    untyped: source.untyped,
    bitmap: {
      contentType: "image/bmp",
      data: {
        omitted: "base64",
        bytes: 6,
        mediaType: "image/bmp",
        sha256: sha256Hex(Buffer.from("BMfile")),
      },
    },
    literal: source.literal,
    encoded: { type: "image", encoding: "base64", value: reference },
    png: {
      base64: {
        omitted: "base64",
        bytes: 18,
        sha256: sha256Hex(Buffer.from(source.png.base64, "base64")),
      },
    },
    output: JSON.stringify({ type: "image", mimeType: "image/png", data: marker }),
    doc,
    image: source.image,
    images: [
      { data: reference },
      { data: { omitted: "base64", bytes: 3, sha256: sha256Hex(Buffer.from([1, 2, 255])) } },
    ],
    generated: { type: "image_generation_call", result: reference },
    drawn: {
      type: "Extension",
      result: { omitted: "base64", bytes: png.length, sha256: sha256Hex(png) },
    },
    signature: source.signature,
  });
  expect(omitInlineImages(clean)).toBe(clean);
  const gif = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw";
  const escaped = gif.replace("///", "%2F%2F%2F");
  for (const uri of [
    "data:image/svg+xml;base64,PHN2Zy8+",
    "data:image/svg+xml;base64,PHN2\nZy8+",
    "data:image/svg+xml;base64," + Buffer.from("<svg>1</svg>").toString("base64"),
    gif,
    escaped,
    escaped + "%3D%3D",
    escaped + "%3D%3D%0D%0A",
    escaped.replace("IAAA", "IAAA%0D%0A"),
  ]) {
    for (const line of ["OK", "NAME=value"]) {
      const text = uri + "\n" + line;
      const expected = "[image]\n" + line;
      expect(omitInlineImages(text)).toBe(expected);
      expect(omitInlineImages(JSON.stringify([text]))).toBe(JSON.stringify([expected]));
    }
  }
  expect(omitInlineImages(gif + "\n100% complete")).toBe("[image]\n100% complete");
  expect(omitInlineImages(gif.replace("AOw", "A\nOw") + " after")).toBe("[image] after");
  expect(omitInlineImages(gif + "\nI checked this.")).toBe("[image]\nI checked this.");
  expect(omitInlineImages(gif + "\nThanks.")).toBe("[image]\nThanks.");
  expect(omitInlineImages(gif + "\nOK\nI checked this.")).toBe("[image]\nOK\nI checked this.");
  expect(omitInlineImages(JSON.stringify([gif + "\nOK"]))).toBe(JSON.stringify(["[image]\nOK"]));
  expect(omitInlineImages("iVBORw0KGgoA \r\n  AAANSUhEUgAA\t\nAAAA==")).toBe("[image]");
  expect(omitInlineImages("data:image/png;base64,ABCD\nEFGH after")).toBe("[image] after");
  expect(omitInlineImages("data:image/png;base64,QUJD\nKeep this text")).toBe(
    "[image]\nKeep this text",
  );
  expect(omitInlineImages("data:image/png;base64,YQ== keep this text")).toBe(
    "[image] keep this text",
  );
  expect(omitInlineImages("before data:image/svg+xml,<svg width='10'></svg> after")).toBe(
    "before [image] after",
  );
  expect(omitInlineImages("see ![](" + url + ") below")).toBe("see ![]([image]) below");
});

test("deeply nested tool data survives image removal and archive extraction", () => {
  const depth = 20_000;
  const record = (item: string) =>
    '{"image":' + "[".repeat(depth) + item + "]".repeat(depth) + ',"text":"kept"}';
  const uri = '"data:image/svg+xml;base64,PHN2Zy8+"';
  const clean = omitInlineImages(record(uri));
  expect(clean).not.toContain("PHN2Zy8+");
  expect(extractInlineBlobs(clean).payload).toBe(clean);
});

test("extracting names each inline file by its sha256 in the marker and returns it once", () => {
  const image = "iVBOR".padEnd(2000, "A");
  const data = Buffer.from(image, "base64");
  const marker = { omitted: "base64", bytes: 1500, sha256: sha256Hex(data) };
  const extracted = extractInlineBlobs(
    JSON.stringify({
      message: { content: [{ type: "image", source: { type: "base64", data: image } }] },
      toolUseResult: { file: { base64: image, type: "image/png" } },
    }),
  );
  expect(JSON.parse(extracted.payload)).toEqual({
    message: { content: [{ type: "image", source: { type: "base64", data: marker } }] },
    toolUseResult: { file: { base64: marker, type: "image/png" } },
  });
  expect([...extracted.blobs]).toEqual([[marker.sha256, data]]);
});

test("data URI extraction preserves escaped bytes and leaves malformed encodings intact", () => {
  const data = Buffer.alloc(1100, 251);
  const uri = `data:image/png;base64,${encodeURIComponent(data.toString("base64"))}`;
  const extracted = extractInlineBlobs(JSON.stringify({ image: uri }));
  expect([...extracted.blobs]).toEqual([[sha256Hex(data), data]]);
  expect(JSON.parse(extracted.payload)).toEqual({
    image: {
      omitted: "base64",
      bytes: data.length,
      mediaType: "image/png",
      sha256: sha256Hex(data),
    },
  });
  for (const suffix of ["%XX", "!", "A"]) {
    const payload = JSON.stringify({ image: `data:image/png;base64,${"A".repeat(1100)}${suffix}` });
    expect(extractInlineBlobs(payload)).toEqual({ payload, blobs: new Map(), sha256s: new Set() });
  }
});

test("small attachments are archived while oversized-line omission keeps its threshold", () => {
  const data = Buffer.from([0, 255, 1, 254]);
  const payload = JSON.stringify({ mime: "image/png", data: data.toString("base64") });
  expect([...extractInlineBlobs(payload).blobs]).toEqual([[sha256Hex(data), data]]);
  expect(omitInlineBlobs(payload)).toBe(payload);
});

test("a file that a record names already keeps its name when images of the same size get theirs", () => {
  const [document, first, second] = ["d", "a", "b"].map((digit) => digit.repeat(64));
  const marker = (sha256?: string) => ({ omitted: "base64", bytes: 1500, sha256 });
  const images = [first!, second!].map((sha256) => ({ sha256, bytes: 1500 }));
  expect(nameReferences(JSON.stringify([marker(document), marker(), marker()]), images)).toBe(
    JSON.stringify([marker(document), marker(first), marker(second)]),
  );
  expect(nameReferences(JSON.stringify([marker(first), marker()]), images)).toBe(
    JSON.stringify([marker(first), marker(second)]),
  );
});

test("a long run of backslashes is read in one pass", () => {
  const payload = JSON.stringify({ text: "\\".repeat(100_000) });
  const started = performance.now();
  expect(extractInlineBlobs(payload).payload).toBe(payload);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("an SVG in an image field is a file, whichever way its address is written", () => {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg'><text>5% off</text></svg>";
  for (const uri of [encodeURIComponent(svg), svg.replace("%", "%25")]) {
    const kept: Array<string> = [];
    const payload = JSON.stringify({ image_url: `data:image/svg+xml;charset=utf-8,${uri}` });
    const clean = omitInlineImages(payload, "reference", (_, data) =>
      kept.push(Buffer.from(data).toString()),
    );
    expect(kept).toEqual([svg]);
    expect(clean).toContain(sha256Hex(Buffer.from(svg)));
  }
});
