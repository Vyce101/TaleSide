import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToServer } from "node:timers/promises";
import { CHAT_MODELS } from "../../shared/models.js";
import type { BackupSettings, ChatModel, GraphProgress, GraphSettings, World } from "../../shared/types.js";
import { selectedKeys } from "../key-selections.js";
import { all, get, run, transaction } from "../sqlite.js";
import { ContentBlocked, encodeVector, type GeminiClient } from "../gemini.js";
import {
  consolidationPrompt, extractionPrompt, graphRequest, MAX_GRAPH_ATTEMPTS,
  newRecords, parseConsolidation, parseExtraction,
} from "./extraction.js";
import { graphRecordTitle, type Extraction } from "./records.js";
import { resolveGraph } from "./resolution.js";
import type { GraphIndexes } from "./indexes.js";
import type { ProviderKeys } from "../keys.js";
import { fields, RequestError, whole } from "../validation.js";
import type { IndexActivity, IndexActivityRecorder } from "../worlds/index-activity.js";
import { precedingChunkTextSql, type GraphWorldFields } from "../worlds/storage.js";

type IndexedWorld = Pick<World, "id" | "model" | "dimensions" | "status" | "book_revision"> & GraphWorldFields & { index_number: number };
type Chunk = { book_id: string; book: number; number: number; text: string; preceding: string };
type Summary = { id: number; identity: string; name: string; type: string | null; input: string };
type Route = { model: ChatModel; thinking_level: string; keys: string[]; backup: boolean };
// Where a request belongs, so its failures can be saved against the chunk or graph record.
type RequestTarget = { step: string; book_id?: string; chunk_number?: number; pass?: number; record_identity?: string };
type Answer<T> = { value: T; model: string; backup: boolean; key_name: string | null; output: string };

export class GraphRequestFailed extends Error {}

export function readBackupSettings(value: unknown): BackupSettings | null {
  const input = value === null || value === undefined ? {} : fields(value);
  if (input.model === undefined || input.model === "") return null;
  const model = CHAT_MODELS.find(model => model.id === input.model);
  if (!model) throw new RequestError("Choose an available backup extraction model.");
  if (typeof input.thinking_level !== "string" || !model.thinking_levels.includes(input.thinking_level)) {
    throw new RequestError("Choose a backup extraction thinking level.");
  }
  return { model: model.id, thinking_level: input.thinking_level };
}

export function savedBackup(db: DatabaseSync, worldId: string): BackupSettings | null {
  const saved = get<{ backup_settings: string | null }>(db, "SELECT backup_settings FROM worlds WHERE id = ?", worldId)?.backup_settings;
  return saved ? JSON.parse(saved) : null;
}

export function readGraphSettings(value: unknown, chunkSize: number, required: boolean): GraphSettings {
  const input = value === undefined ? {} : fields(value);
  const model = CHAT_MODELS.find(model => model.id === input.model);
  if ((!model && (required || input.model)) || (input.model !== undefined && typeof input.model !== "string")) {
    throw new RequestError("Choose an extraction model in Indexing.");
  }
  const thinking = input.thinking_level ?? "";
  if (typeof thinking !== "string" || ((required || thinking) && !model?.thinking_levels.includes(thinking))) {
    throw new RequestError("Choose an extraction thinking level in Indexing.");
  }
  return {
    model: model?.id ?? "", thinking_level: thinking,
    preceding_context: whole(input.preceding_context ?? Math.round(chunkSize / 10), 0, "Enter a nonnegative preceding context length."),
    gleaning_passes: whole(input.gleaning_passes ?? 3, 0, "Enter a nonnegative number of gleaning passes."),
  };
}

function renderedLength(record: Pick<Summary, "name" | "type">, description: string) {
  return Array.from(graphRecordTitle(record.name, record.type) + "\n" + description).length;
}

export class GraphJobs {
  private embeddingCooldown = new Map<string, number>();

  constructor(private db: DatabaseSync, private keys: ProviderKeys, private provider: GeminiClient,
    private indexes: GraphIndexes, private activity: IndexActivity) {}

  recordCounts(world: IndexedWorld): GraphProgress | null {
    const generation = world.status === "ready" ? world.graph_published : world.graph_building;
    if (generation === null) return null;
    const { combined } = get<{ combined: number }>(this.db, "SELECT count(*) AS combined FROM graph_records WHERE generation = ?", generation)!;
    const { summaries, embeddings } = get<{ summaries: number; embeddings: number }>(this.db, `
      SELECT count(*) FILTER (WHERE description IS NULL) AS summaries, count(*) AS embeddings
      FROM graph_records WHERE generation = ? AND vector IS NULL
    `, generation)!;
    return { combined, summarized: combined - summaries, embedded: combined - embeddings };
  }

  nextChunk(world: IndexedWorld, settings: GraphSettings, after: Pick<Chunk, "book" | "number">) {
    return get<Chunk>(this.db, `
      SELECT b.id AS book_id, b.number AS book, c.number,
        substr(b.working, c.start + 1, c.end - c.start) AS text,
        ${precedingChunkTextSql} AS preceding
      FROM books b JOIN chunks c ON c.book_id = b.id
      LEFT JOIN chunks previous ON previous.book_id = c.book_id AND previous.index_number = c.index_number AND previous.number = c.number - 1
      LEFT JOIN graph_chunks g ON g.book_id = c.book_id AND g.index_number = c.index_number AND g.chunk_number = c.number
      WHERE b.world_id = ? AND c.index_number = ? AND coalesce(g.complete, 0) = 0
        AND (b.number, c.number) > (?, ?) ORDER BY b.number, c.number LIMIT 1
    `, settings.preceding_context, settings.preceding_context, settings.preceding_context,
    world.id, world.index_number, after.book, after.number);
  }

  private routes(world: IndexedWorld, settings: GraphSettings) {
    const main: Route = { model: CHAT_MODELS.find(model => model.id === settings.model)!, thinking_level: settings.thinking_level,
      keys: selectedKeys(this.db, "world_extraction_keys", world.id), backup: false };
    const saved = savedBackup(this.db, world.id);
    const keys = selectedKeys(this.db, "world_backup_keys", world.id);
    const backupModel = saved && CHAT_MODELS.find(model => model.id === saved.model);
    const backup: Route | undefined = saved && backupModel && keys.length
      ? { model: backupModel, thinking_level: saved.thinking_level, keys, backup: true } : undefined;
    return { main, backup };
  }

  private recordFailure(world: IndexedWorld, target: RequestTarget, route: Route, keyName: string | null, error: unknown) {
    const blocked = error instanceof ContentBlocked;
    run(this.db, `
      INSERT INTO graph_failures (world_id, index_number, book_id, chunk_number, pass, record_identity, step, model, backup,
        key_name, status, blocked, message, details, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, world.id, world.index_number, target.book_id ?? null, target.chunk_number ?? null, target.pass ?? null,
    target.record_identity ?? null, target.step, route.model.id, Number(route.backup), keyName,
    error instanceof RequestError ? error.status : null, Number(blocked),
    error instanceof Error ? error.message : "The extraction model request failed.",
    blocked ? JSON.stringify(error.details) : null, Date.now() / 1000);
  }

  private async request<T>(world: IndexedWorld, settings: GraphSettings, prompt: string, signal: AbortSignal,
    working: () => boolean, activity: IndexActivityRecorder, parse: (text: string) => T,
    target: RequestTarget, preferBackup: boolean): Promise<Answer<T>> {
    const { main, backup } = this.routes(world, settings);
    let route = preferBackup && backup ? backup : main;
    const payloadFor = (selected: Route) => graphRequest(
      { model: selected.model.id, thinking_level: selected.thinking_level }, prompt, selected.model.max_output);
    let payload = payloadFor(route);
    if (route.backup) activity.step(`Using backup model · ${route.model.label}`);
    activity.input(JSON.stringify(payload, null, 2));
    for (let attempt = 1; ; attempt++) {
      let keyName: string | null = null;
      try {
        const { readKey } = this.keys.attempts("extraction", route.keys, signal).next().value!;
        const label = route.backup ? "Backup request" : "Request";
        const key = readKey(identity => {
          keyName = identity.name;
          activity.request(`${label} started · ${route.model.label} · Attempt ${attempt}`, identity);
        });
        if (attempt > 1) activity.resetOutput();
        let answer = "";
        let received = false;
        for await (const part of this.provider.chat(route.model.id, key, payload, signal, {
          requireComplete: true, onResponse: () => activity.step("Response received"),
        })) {
          signal.throwIfAborted();
          if (typeof part.text !== "string" || !part.text) continue;
          if (!received) {
            received = true;
            activity.step("First output received");
          }
          if (!part.thought) answer += part.text;
          activity.output(part.text, part.thought);
        }
        signal.throwIfAborted();
        activity.step("Validating output");
        return { value: parse(answer), model: route.model.id, backup: route.backup, key_name: keyName, output: answer };
      } catch (error) {
        if (!working()) throw error;
        this.recordFailure(world, target, route, keyName, error);
        if (error instanceof ContentBlocked && !route.backup && backup) {
          activity.retry(error);
          route = backup;
          attempt = 0;
          payload = payloadFor(route);
          activity.step(`Switching to backup model · ${route.model.label}`);
          activity.input(JSON.stringify(payload, null, 2));
          continue;
        }
        if (attempt === MAX_GRAPH_ATTEMPTS) {
          throw new GraphRequestFailed(error instanceof Error ? error.message : "The extraction model request failed.");
        }
        activity.retry(error);
      }
    }
  }

  async extract(world: IndexedWorld, settings: GraphSettings, chunk: Chunk, signal: AbortSignal, working: () => boolean) {
    const key = [chunk.book_id, world.index_number, chunk.number] as const;
    const passes = all<{ records: string; backup: number }>(this.db, `
      SELECT records, backup FROM graph_passes WHERE book_id = ? AND index_number = ? AND chunk_number = ? ORDER BY pass
    `, ...key);
    // Every pass repeats the chunk text, so a chunk blocked once stays on the backup model.
    const blockedBefore = passes.some(saved => saved.backup) || !!get(this.db, `
      SELECT 1 FROM graph_failures WHERE book_id = ? AND index_number = ? AND chunk_number = ? AND blocked = 1 AND backup = 0
    `, ...key);
    const previous = newRecords(passes.flatMap(pass => JSON.parse(pass.records) as Extraction[]), []);
    const pass = passes.length;
    const name = pass ? `Gleaning pass ${pass}` : "Initial extraction";
    return this.activity.track({
      worldId: world.id, bookRevision: world.book_revision, kind: "extraction", name,
      location: { book: chunk.book, chunk: chunk.number, pass },
    }, signal, async activity => {
      const answer = await this.request(world, settings, extractionPrompt(chunk.preceding, chunk.text, pass ? previous : undefined),
        signal, working, activity, text => parseExtraction(text, previous),
        { step: name, book_id: chunk.book_id, chunk_number: chunk.number, pass }, blockedBefore);
      const records = answer.value;
      signal.throwIfAborted();
      const complete = pass >= settings.gleaning_passes || (pass > 0 && !newRecords(records, previous).length);
      transaction(this.db, () => {
        run(this.db, `
          INSERT INTO graph_chunks (book_id, index_number, chunk_number, complete) VALUES (?, ?, ?, ?)
          ON CONFLICT (book_id, index_number, chunk_number) DO UPDATE SET complete = excluded.complete
        `, ...key, Number(complete));
        run(this.db, `
          INSERT INTO graph_passes (book_id, index_number, chunk_number, pass, records, model, key_name, backup, output)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, ...key, pass, JSON.stringify(records), answer.model, answer.key_name, Number(answer.backup),
        answer.backup ? answer.output : null);
      });
      activity.step("Extraction saved");
      return complete;
    });
  }

  prepare(world: IndexedWorld) {
    const rows = this.db.prepare(`
      SELECT b.number AS book, p.chunk_number AS chunk, p.records FROM graph_passes p
      JOIN books b ON b.id = p.book_id
      WHERE b.world_id = ? AND p.index_number = ? ORDER BY b.number, p.chunk_number, p.pass
    `).iterate(world.id, world.index_number) as Iterable<{ book: number; chunk: number; records: string }>;
    const graph = resolveGraph(rows);
    return transaction(this.db, () => {
      const generation = Number(run(this.db, "INSERT INTO graph_generations (world_id, dimensions) VALUES (?, ?)",
        world.id, world.dimensions).lastInsertRowid);
      const reused = this.db.prepare(`
        SELECT description, characters, vector, summary_model, summary_backup, summary_output
        FROM graph_records WHERE generation = ? AND identity = ? AND fingerprint = ?
      `);
      const insert = this.db.prepare(`
        INSERT INTO graph_records (generation, identity, name, type, source, target, strength, fingerprint, input,
          description, characters, vector, summary_model, summary_backup, summary_output)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const ids = new Map<string, number>();
      for (const record of graph) {
        const previous = world.graph_base === null ? undefined : reused.get(world.graph_base, record.identity, record.fingerprint);
        const description = previous?.description as string | undefined ?? (record.descriptions === 1 ? record.input : null);
        const type = record.type ?? null;
        const characters = description === null ? null : renderedLength({ name: record.name, type }, description);
        const { lastInsertRowid } = insert.run(generation, record.identity, record.name, type,
          record.source ? ids.get(record.source)! : null, record.target ? ids.get(record.target)! : null,
          record.strength ?? null, record.fingerprint, record.input, description, characters, previous?.vector ?? null,
          previous?.summary_model ?? null, previous?.summary_backup ?? 0, previous?.summary_output ?? null);
        ids.set(record.identity, Number(lastInsertRowid));
      }
      run(this.db, "UPDATE worlds SET graph_building = ? WHERE id = ?", generation, world.id);
      return generation;
    });
  }

  async summarize(world: IndexedWorld, settings: GraphSettings, generation: number, signal: AbortSignal, working: () => boolean) {
    let after = 0;
    let skipped = 0;
    let lastError = "";
    while (working()) {
      const summary = get<Summary>(this.db, `
        SELECT id, identity, name, type, input FROM graph_records
        WHERE generation = ? AND vector IS NULL AND description IS NULL AND id > ? ORDER BY id LIMIT 1
      `, generation, after);
      if (!summary) break;
      after = summary.id;
      const prompt = consolidationPrompt(summary.type ?? "relationship", summary.name, summary.input);
      try {
        await this.activity.track({
          worldId: world.id, bookRevision: world.book_revision, kind: "graph", name: "Graph summary",
          location: { record: summary.name },
        }, signal, async activity => {
          const blockedBefore = !!get(this.db, `
            SELECT 1 FROM graph_failures
            WHERE world_id = ? AND index_number = ? AND record_identity = ? AND blocked = 1 AND backup = 0
          `, world.id, world.index_number, summary.identity);
          const answer = await this.request(world, settings, prompt, signal, working, activity,
            text => parseConsolidation(text, summary.input), { step: "Graph summary", record_identity: summary.identity }, blockedBefore);
          const description = answer.value;
          signal.throwIfAborted();
          run(this.db, `
            UPDATE graph_records SET description = ?, characters = ?, summary_model = ?, summary_backup = ?, summary_output = ?
            WHERE id = ?
          `, description, renderedLength(summary, description), answer.model, Number(answer.backup),
          answer.backup ? answer.output : null, summary.id);
          activity.step("Summary saved");
        });
      } catch (error) {
        if (!(error instanceof GraphRequestFailed)) throw error;
        skipped++;
        lastError = `${summary.name}. ${error.message}`;
      }
      await yieldToServer();
    }
    if (skipped && working()) {
      throw new Error(`Could not summarize ${skipped} graph ${skipped === 1 ? "record" : "records"} after ${MAX_GRAPH_ATTEMPTS} attempts each. Last failure for ${lastError}`);
    }
  }

  async finishNext(world: IndexedWorld, generation: number, signal: AbortSignal, working: () => boolean) {
    const draft = get<{ id: number; name: string; description: string }>(this.db, `
      SELECT id, name, description FROM graph_records WHERE generation = ? AND vector IS NULL ORDER BY id LIMIT 1
    `, generation);
    if (!draft) {
      await this.activity.track({
        worldId: world.id, bookRevision: world.book_revision, kind: "graph", name: "Graph publication",
      }, signal, () => this.indexes.build(generation, signal));
      return true;
    }
    const keys = selectedKeys(this.db, "world_embedding_keys", world.id);
    await this.activity.track({
      worldId: world.id, bookRevision: world.book_revision, kind: "embedding", name: "Graph embedding",
      location: { record: draft.name },
    }, signal, async activity => {
      const input = `title: ${draft.name} | text: ${draft.description}`;
      activity.input(input);
      const vector = await this.keys.retry("embedding", keys, signal, async key => {
        const values = await this.provider.embed(world.model, world.dimensions, key, input, signal);
        activity.step("Embedding received");
        activity.output(JSON.stringify(values));
        return encodeVector(values, world.dimensions);
      }, {
        cooldown: this.embeddingCooldown, paused: () => !working(), onRetry: activity.retry,
        onAttempt: key => activity.request("Embedding request started", key),
      });
      signal.throwIfAborted();
      run(this.db, "UPDATE graph_records SET vector = ? WHERE id = ?", vector, draft.id);
    });
    return false;
  }
}
