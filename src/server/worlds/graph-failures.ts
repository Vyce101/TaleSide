import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { InspectorFailure } from "../../shared/inspectors.js";
import { all } from "../sqlite.js";

type FailureRow = Omit<InspectorFailure, "backup" | "blocked" | "details"> & { backup: number; blocked: number; details: string | null };

/** Saved failed attempts for one chunk or graph record, oldest first. */
export function readFailures(db: DatabaseSync, where: string, ...args: SQLInputValue[]): InspectorFailure[] {
  return all<FailureRow>(db, `
    SELECT step, pass, model, backup, key_name, status, blocked, message, details, at FROM graph_failures
    WHERE ${where} ORDER BY id
  `, ...args).map(row => ({ ...row, backup: Boolean(row.backup), blocked: Boolean(row.blocked),
    details: row.details === null ? null : JSON.parse(row.details) }));
}
