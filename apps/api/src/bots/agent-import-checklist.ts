import { JsonColumnMismatchError, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";
import { z } from "zod";

/** What the setup checklist checks for each imported MCP server. */
const ImportRecordSchema = z.object({
  /**
   * `credentials`/`env`: names that need values before the server works (its checklist);
   * `unverifiable`: it also needs a program or local paths, which cannot be checked.
   */
  mcpServers: z.array(
    z.object({
      id: z.string(),
      credentials: z.array(z.string()).optional(),
      env: z.array(z.string()).optional(),
      unverifiable: z.boolean().optional(),
    }),
  ),
});
export type ImportRecord = z.infer<typeof ImportRecordSchema>;

export function importedServerChecklist(imports: readonly { id: string; created: unknown }[]) {
  return new Map(
    imports.flatMap((row) => {
      // Setup is judged against this checklist, so a record in another shape is rejected. Only
      // that import is left out: its servers read as not set up, and the others are judged.
      try {
        return readJsonColumn(
          ImportRecordSchema,
          row.created,
          { table: "agent_imports", column: "created", id: row.id },
          "reject",
        ).mcpServers.map((server) => [server.id, server] as const);
      } catch (error) {
        if (!(error instanceof JsonColumnMismatchError)) throw error;
        reportJsonColumnOnce(
          "An import's checklist cannot be read; its setup is not judged",
          error.row,
        );
        return [];
      }
    }),
  );
}
