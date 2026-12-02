import type { EmbeddingModel } from "../shared/types.js";
import { RequestError } from "./validation.js";

export const EMBEDDING_MODEL = "gemini-embedding-2";
export const LEGACY_EMBEDDING = "gemini-embedding-001";
export const EMBEDDING_MODELS: EmbeddingModel[] = [
  { id: EMBEDDING_MODEL, dimensions: 3072, max_token_limit: 8192 },
  { id: LEGACY_EMBEDDING, dimensions: 3072, max_token_limit: 2040 },
];
export const INPUT_LIMIT_ERROR = "The full request exceeds the input token limit.";
const STREAM_TIMEOUT_MS = 300_000;

export class InputTooLarge extends Error {
  constructor() { super(INPUT_LIMIT_ERROR); }
}

export type Part = { text?: string; thought?: boolean; thoughtSignature?: string };
type ChatOptions = { requireComplete?: boolean; onPromptTokens?: (tokens: number) => void; onResponse?: () => void };
export type GeminiClient = {
  count: (model: string, key: string, body: object, signal: AbortSignal) => Promise<number>;
  embed: (model: string, dimensions: number, key: string, text: string, signal: AbortSignal) => Promise<number[]>;
  chat: (model: string, key: string, body: object, signal: AbortSignal, options?: ChatOptions) => AsyncIterable<Part>;
};

class ProviderError extends RequestError {
  constructor(status: number, detail: unknown, key: string) {
    const error = detail && typeof detail === "object" ? detail as { code?: unknown; message?: unknown } : null;
    const safe = (value: string) => value.replaceAll(key, "[redacted]")
      .replace(/AIza[\w-]{20,}/g, "[redacted]");
    const original = typeof detail === "string" ? detail : typeof error?.message === "string" ? error.message : "";
    const message = /^\s*(?:<!doctype\s+html|<html\b)/i.test(original) ? "" : safe(original);
    const code = Number.isInteger(error?.code) ? error!.code as number : status;
    super(message || "The provider did not return a readable error message.",
      status >= 400 && status <= 599 ? status : code >= 400 && code <= 599 ? code : 502);
  }
}

// Stop reasons where Google withheld the content. Other stop reasons are ordinary failures.
const BLOCKED_FINISH_REASONS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"]);
export type BlockDetails = {
  block_reason?: string; block_reason_message?: string; finish_reason?: string; finish_message?: string; safety_ratings?: unknown;
};

/** Google withheld the prompt or response. Carries the raw block fields so they can be saved and shown. */
export class ContentBlocked extends RequestError {
  constructor(message: string, readonly details: BlockDetails) { super(message, 502); }
}

async function readError(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  let text = "";
  let bytes = 0;
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        try { return JSON.parse(text); }
        catch { return response.headers.get("content-type")?.startsWith("text/plain") ? text : null; }
      }
      bytes += value.byteLength;
      if (bytes > 64 * 1024) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch { return null; }
  finally { await reader.cancel().catch(() => {}); }
}

async function request(model: string, key: string, method: string, body: object, signal: AbortSignal, stream = false) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:${method}${stream ? "?alt=sse" : ""}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body), signal: stream ? signal : AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new RequestError(`Could not reach Gemini for ${method}.`, 502);
  }
  if (!response.ok) {
    const detail = await readError(response);
    throw new ProviderError(response.status, detail?.error ?? detail, key);
  }
  return response;
}

export function encodeVector(values: unknown, dimensions: number) {
  if (!Array.isArray(values) || values.length !== dimensions) throw new Error("Gemini returned an invalid embedding vector.");
  const buffer = Buffer.alloc(dimensions * 4);
  let nonzero = false;
  values.forEach((value, index) => {
    if (typeof value !== "number" || !Number.isFinite(Math.fround(value))) throw new Error("Gemini returned an invalid embedding vector.");
    const rounded = Math.fround(value);
    buffer.writeFloatLE(rounded, index * 4);
    nonzero ||= rounded !== 0;
  });
  if (!nonzero) throw new Error("Gemini returned an invalid embedding vector.");
  return buffer;
}

export function tokenBody(text: string) {
  return { contents: [{ parts: [{ text }] }] };
}

export const gemini: GeminiClient = {
  async count(model, key, body, signal) {
    const response = await request(model, key, "countTokens", body, signal);
    const json = await response.json();
    if (json.error) throw new ProviderError(0, json.error, key);
    if (!Number.isSafeInteger(json.totalTokens) || json.totalTokens < 1) throw new Error("Gemini returned an invalid token count.");
    return json.totalTokens;
  },
  async embed(model, dimensions, key, text, signal) {
    const content = { parts: [{ text }] };
    const body = model === LEGACY_EMBEDDING ? { content, outputDimensionality: dimensions }
      : { content, embedContentConfig: { outputDimensionality: dimensions, autoTruncate: false } };
    const response = await request(model, key, "embedContent", body, signal);
    const json = await response.json();
    if (json.error) throw new ProviderError(0, json.error, key);
    const values = json.embedding?.values;
    encodeVector(values, dimensions);
    return values;
  },
  async *chat(model, key, body, signal, options) {
    const timeout = AbortSignal.timeout(STREAM_TIMEOUT_MS);
    const requestSignal = AbortSignal.any([signal, timeout]);
    let reader: ReadableStreamDefaultReader<string> | undefined;
    try {
      const response = await request(model, key, "streamGenerateContent", body, requestSignal, true);
      options?.onResponse?.();
      reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      let errorEvent = false;
      for (;;) {
        const { done, value } = await reader.read();
        requestSignal.throwIfAborted();
        buffer += done ? "\n" : value;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) { errorEvent = false; continue; }
          if (line.trim() === "event: error") { errorEvent = true; continue; }
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          const packet = JSON.parse(payload);
          if (errorEvent || packet.error) throw new ProviderError(0, packet.error ?? packet, key);
          const tokens = packet.usageMetadata?.promptTokenCount;
          if (Number.isSafeInteger(tokens) && tokens >= 0) options?.onPromptTokens?.(tokens);
          const candidate = packet.candidates?.[0];
          if (options?.requireComplete) {
            const feedback = packet.promptFeedback;
            const blocked = feedback?.blockReason;
            const finish = candidate?.finishReason;
            if (blocked && blocked !== "BLOCK_REASON_UNSPECIFIED") {
              throw new ContentBlocked(`Gemini blocked the prompt (${blocked}).`, {
                block_reason: blocked, block_reason_message: feedback.blockReasonMessage, safety_ratings: feedback.safetyRatings,
              });
            }
            if (BLOCKED_FINISH_REASONS.has(finish)) {
              throw new ContentBlocked(`Gemini stopped generation (${finish}).`, {
                finish_reason: finish, finish_message: candidate.finishMessage, safety_ratings: candidate.safetyRatings,
              });
            }
            if (finish && finish !== "STOP" && finish !== "FINISH_REASON_UNSPECIFIED") {
              throw new ProviderError(502, `Gemini stopped generation (${finish}).`, key);
            }
          }
          for (const part of candidate?.content?.parts ?? []) yield part;
        }
        if (done) break;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted) throw new RequestError("Gemini timed out while generating a response.", 504);
      throw error;
    } finally {
      await reader?.cancel().catch(() => {});
    }
  },
};
