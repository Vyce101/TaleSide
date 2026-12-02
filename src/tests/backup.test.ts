import { deepEqual, equal, ok } from "node:assert/strict";
import { test } from "node:test";
import type { InspectorBookPage, InspectorChunkDetail, InspectorMap, InspectorRecordDetail } from "../shared/inspectors.js";
import { FLASH_LITE, GEMMA } from "../shared/models.js";
import type { World } from "../shared/types.js";
import { ContentBlocked } from "../server/gemini.js";
import { fakeProvider, fixture, until } from "./fixture.js";

type Request = { contents: { parts: { text: string }[] }[] };
const blocked = () => new ContentBlocked("Gemini blocked the prompt (PROHIBITED_CONTENT).", { block_reason: "PROHIBITED_CONTENT" });
const record = (name: string, description: string) => `##\n("entity"<|>${name}<|>CHARACTER<|>${description})\n<|COMPLETE|>`;

test("blocked graph requests move to the backup model and Inspector shows which model made each step and why", async t => {
  const mainCalls: string[] = [];
  let release!: () => void;
  const backupSaved = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const app = await fixture(t, {
    ...fakeProvider,
    async *chat(model, _key, body) {
      await backupSaved;
      const prompt = (body as Request).contents[0].parts[0].text;
      if (prompt.startsWith("#### Goal\nYou are consolidating")) {
        if (model === FLASH_LITE) throw blocked();
        yield { text: "B1:C1 and B3:C1 describe Corvin.\n<|COMPLETE|>" };
        return;
      }
      const [excerpt, gleaning] = prompt.split("#### Excerpt\n")[1].split("\n\n#### Already Extracted\n");
      if (model === FLASH_LITE) mainCalls.push(excerpt + (gleaning === undefined ? "" : " (gleaning)"));
      if (gleaning !== undefined) {
        if (model === FLASH_LITE && excerpt === "Late block chapter.") throw blocked();
        yield { text: "<|COMPLETE|>" };
        return;
      }
      if (model === FLASH_LITE && excerpt === "Blocked chapter.") throw blocked();
      if (excerpt === "Blocked chapter.") yield { text: record("MARA", "Mara guards the gate.") };
      else yield { text: record("CORVIN", `Corvin appears in ${excerpt}`) };
    },
  }, undefined, { graphResponses: "provider" });
  const main = await app.addKey("Main");
  const backupKey = await app.addKey("Backup");
  const backup = { model: GEMMA, thinking_level: "HIGH" };
  const created = await app.newWorld({ name: "Blocked", key_ids: [main], backup, backup_key_ids: [backupKey],
    graph: { model: FLASH_LITE, thinking_level: "MINIMAL", gleaning_passes: 1 } },
  [["a.txt", "Clean chapter."], ["b.txt", "Blocked chapter."], ["c.txt", "Late block chapter."]]);
  deepEqual([created.backup, created.backup_key_ids], [backup, [backupKey]]);
  // Like the main extraction model, the backup only changes while indexing is not running.
  const whileRunning = await app.send(`/api/worlds/${created.id}/backup`, { backup: null, key_ids: [] });
  equal(whileRunning.status, 409);
  release();

  const world = await until(() => app.world(created.id), current => current.status === "ready" || current.status === "failed");
  equal(world.status, "ready", world.error ?? "");
  // The blocked chunk stays on the backup model for its gleaning pass.
  equal(mainCalls.filter(call => call.startsWith("Blocked chapter.")).length, 1);

  const base = `/api/worlds/${world.id}`;
  const rows = await Promise.all(world.books.map(book => app.call<InspectorBookPage>(`${base}/inspector-book?book=${book.id}`)));
  deepEqual(rows.map(page => [page.items[0].source, page.items[0].blocked]), [["main", false], ["backup", true], ["mixed", true]]);
  const blockedOnly = await app.call<InspectorBookPage>(`${base}/inspector-book?book=${world.books[0].id}&filter=blocked`);
  equal(blockedOnly.items.length, 0);
  const backupOnly = await app.call<InspectorBookPage>(`${base}/inspector-book?book=${world.books[2].id}&filter=backup`);
  equal(backupOnly.items.length, 1);

  const chunk = await app.call<InspectorChunkDetail>(`${base}/inspector-chunk?book=2&chunk=1&revision=${world.book_revision}`);
  deepEqual(chunk.passes.map(pass => [pass.model, pass.backup, pass.key_name]), [[GEMMA, true, "Backup"], [GEMMA, true, "Backup"]]);
  ok(chunk.passes[0].output?.includes("MARA"));
  ok(chunk.passes[0].input.endsWith("#### Excerpt\nBlocked chapter."));
  deepEqual(chunk.failures.map(failure => [failure.model, failure.backup, failure.blocked, failure.key_name, failure.details]),
    [[FLASH_LITE, false, true, "Main", { block_reason: "PROHIBITED_CONTENT" }]]);
  const mixed = await app.call<InspectorChunkDetail>(`${base}/inspector-chunk?book=3&chunk=1&revision=${world.book_revision}`);
  deepEqual(mixed.passes.map(pass => [pass.model, pass.backup, pass.output === null]), [[FLASH_LITE, false, true], [GEMMA, true, false]]);

  const corvin = JSON.stringify(["CORVIN", "CHARACTER"]);
  const summary = await app.call<InspectorRecordDetail>(`${base}/inspector-record?record=${encodeURIComponent(corvin)}`);
  deepEqual([summary.summary_model, summary.summary_backup, summary.backup_notes, summary.failures.length], [GEMMA, true, 0, 1]);
  const map = await app.call<InspectorMap>(`${base}/inspector-map`);
  deepEqual(map.nodes.map(node => [node.name, node.backup]).sort(), [["CORVIN", true], ["MARA", true]]);
});
