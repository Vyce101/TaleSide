import type { World } from "./types.js";
import type { Extraction } from "./extraction.js";

export type ActivityKind = "extraction" | "embedding" | "graph";
export type ActivityStatus = "running" | "complete" | "error" | "stopped";
export type ActivityStep = { label: string; at: number; severity?: "warning" | "error"; error?: string; key_name?: string };
export type ActivityLocation = { book?: number; chunk?: number; pass?: number; record?: string };

export type ActivityEvent = {
  id: number; operation: number; kind: ActivityKind; status: ActivityStatus;
  name: string; location: ActivityLocation; at: number; elapsed: number | null; revision: number;
  operation_name: string; severity?: "warning" | "error"; keys?: { count: number; name?: string };
};

export type ActivityDetail = {
  id: number; kind: ActivityKind; name: string; started: number; ended: number | null; status: ActivityStatus;
  location: ActivityLocation; steps: ActivityStep[]; input: string; output: string; thinking: string;
  clipped: boolean; steps_clipped: boolean; expired: boolean; error: string | null; revision: number;
};

export type ActiveOperation = Pick<ActivityDetail, "id" | "kind" | "name" | "location" | "started">;
export type InspectorStage = { name: string; status: string; done: number; total: number | null };
export type InspectorOverview = {
  world: World; stages: InspectorStage[]; events: ActivityEvent[]; active: ActiveOperation[]; revision: string;
  entities: number; relationships: number;
};

export type ChunkStatus = "pending" | "running" | "retrying" | "failed" | "complete" | "off";
/** Which models produced a chunk's saved passes. Null until a pass is saved. */
export type PassSource = "main" | "backup" | "mixed" | null;
export type InspectorFailure = {
  step: string; pass: number | null; model: string; backup: boolean; key_name: string | null; status: number | null;
  blocked: boolean; message: string; at: number;
  details: { block_reason?: string; block_reason_message?: string; finish_reason?: string; finish_message?: string; safety_ratings?: unknown } | null;
};
export type InspectorChunk = { number: number; embedded: boolean; embedding_live: boolean; extraction: "pending" | "running" | "partial" | "complete" | "off" };
export type InspectorChunkRow = InspectorChunk & { preview: string; embedding_status: ChunkStatus; extraction_status: ChunkStatus;
  entities: number; relationships: number; source: PassSource; blocked: boolean };
export type InspectorBookPage = { items: InspectorChunkRow[]; more: boolean };
export type InspectorChunkDetail = InspectorChunk & {
  book: number; book_name: string; text: string; preceding: string;
  embedded_characters: number | null; characters: number; source: PassSource; blocked: boolean;
  // model is null for passes saved before models were recorded. output is kept only for backup passes.
  passes: { number: number; records: Extraction[]; model: string | null; key_name: string | null; backup: boolean;
    input: string; output: string | null }[];
  failures: InspectorFailure[];
};

export type InspectorNode = { id: string; name: string; type: string | null; version: string; };
export type InspectorEdge = InspectorNode & { source: string; target: string };
// backup is true when the backup model wrote the summary or any source note.
export type InspectorMap = {
  revision: string; mode: "extracted" | "resolving" | "ready" | "empty";
  nodes: (InspectorNode & { source_notes: number; backup: boolean })[];
  edges: (InspectorEdge & { source_notes: number; backup: boolean })[];
};
export type InspectorRecord = InspectorNode & {
  source?: string; target?: string; chunks: number; relationships: number;
  resolved: boolean; summarized: boolean; embedded: boolean;
};
export type InspectorRecordDetail = InspectorRecord & { raw: string; summary: string | null;
  summary_model: string | null; summary_backup: boolean; summary_output: string | null; backup_notes: number;
  failures: InspectorFailure[] };
export type InspectorRecordPage = {
  entities: number; relationships: number; distribution: Record<string, number>;
  items: InspectorRecord[]; more: boolean;
};

export type PassageTrace = {
  book: number; chunk: number; name: string; similarity: number; text: string; preceding?: string;
  included: boolean;
};

export type GraphTrace = {
  id: number; name: string; type: string | null; description: string;
  source?: number; target?: number; reason: string; excluded_reason?: string; included: boolean; hop: number;
};

export type GraphEndpoint = { id: number; name: string; type: string | null };

export type HistoryTrace = {
  turn: number; role: "user" | "assistant"; name: string; model: string | null;
  text: string; thinking: string; has_thinking: boolean; has_signature: boolean; signature_sent: boolean;
};

export type PromptTrace = {
  id: string; name: string; kind: string; characters: number; text?: string;
};

export type RequestCaptureTrace = {
  sections: PromptTrace[];
  history: HistoryTrace[];
  chunks: PassageTrace[];
  graph: GraphTrace[];
  endpoints: GraphEndpoint[];
  sources: Record<string, string>;
  retrieved_parts: string[];
  graph_characters: number;
  chunk_characters: number;
  minimum_similarity: number;
  below_minimum: number;
  other_skipped_chunks: number;
  other_skipped_graph: number;
};

export type MessageContext = {
  model: string; input_tokens: number | null; characters: number; raw: string;
  trace: Omit<RequestCaptureTrace, "retrieved_parts"> & {
    graph_preview?: { message_id: number; graph: GraphTrace[]; endpoints: GraphEndpoint[]; sources: Record<string, string> };
  };
};
