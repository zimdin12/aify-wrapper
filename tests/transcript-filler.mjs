// Newline-delimited native-shaped records that are not /model commands: prompts, assistant text, tool use and results.
// The seed fixes record kinds and lengths; uuids are random, so the bytes differ between runs while every size holds.
// `exactFiller` pads its last record to hit a byte count exactly.
import { randomUUID } from "node:crypto";

const WORDS = "the model reads a file then writes a test and runs it again until the output matches what was asked".split(" ");

function seeded(seed) {
  let x = seed >>> 0;
  return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 2 ** 32; };
}

// prompts:false leaves out typed prompts, the only filler records that end a pending /model command.
function record(session, random, text, prompts) {
  const base = { sessionId: session, version: "2.1.353", uuid: randomUUID(), parentUuid: randomUUID(), timestamp: "2026-12-20T00:00:00.000Z", isSidechain: false };
  switch (prompts ? Math.floor(random() * 4) : 1 + Math.floor(random() * 3)) {
    case 0: return { ...base, type: "user", promptId: randomUUID(), message: { role: "user", content: text } };
    case 1: return { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
    case 2: return { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: randomUUID(), name: "Read", input: { file_path: text.slice(0, 40) } }] } };
    default: return { ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: randomUUID(), content: text }] } };
  }
}

function words(random, length) {
  let out = "";
  while (out.length < length) out += WORDS[Math.floor(random() * WORDS.length)] + (random() < 0.05 ? "\n" : " ");
  return out.slice(0, length);
}

/** At least `bytes` of complete records, each line JSON. */
export function filler(bytes, { session, seed = 1, prompts = true } = {}) {
  const random = seeded(seed), lines = [];
  let total = 0;
  while (total < bytes) {
    const line = JSON.stringify(record(session, random, words(random, 100 + Math.floor(random() * 20000)), prompts)) + "\n";
    lines.push(line); total += Buffer.byteLength(line);
  }
  return lines.join("");
}

/** Exactly `bytes` of complete records; `bytes` must leave room for one record. */
export function exactFiller(bytes, { session, seed = 1 } = {}) {
  const head = filler(Math.max(0, bytes - 40000), { session, seed });
  const rest = bytes - Buffer.byteLength(head);
  const last = { type: "assistant", sessionId: session, version: "2.1.353", uuid: randomUUID(), timestamp: "2026-12-20T00:00:00.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "" }] } };
  const pad = rest - Buffer.byteLength(JSON.stringify(last) + "\n");
  if (pad < 0) throw new Error(`exactFiller: ${bytes} leaves no room for a record`);
  last.message.content[0].text = "x".repeat(pad);
  const text = head + JSON.stringify(last) + "\n";
  if (Buffer.byteLength(text) !== bytes) throw new Error("exactFiller missed its size");
  return text;
}
