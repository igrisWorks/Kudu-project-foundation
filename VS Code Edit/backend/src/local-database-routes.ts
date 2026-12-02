import type { FastifyInstance } from "fastify";
import { createReadStream } from "node:fs";
import type { LocalDatabaseManager } from "./local-database.js";

function failure(
  reply: { code: (status: number) => { send: (payload: unknown) => unknown } },
  status: number,
  message: string,
) {
  return reply.code(status).send({ error: { code: "LOCAL_DATABASE_ERROR", message } });
}

export function registerLocalDatabaseRoutes(app: FastifyInstance, manager: LocalDatabaseManager): void {
  app.get("/api/v1/local/database", async (_request, reply) => {
    try {
      return await manager.status();
    } catch (error) {
      app.log.error({ err: error }, "Local database status check failed");
      return failure(
        reply,
        503,
        "SQLite needs attention. Check that the KuduNS data folder is accessible, then run Check status again. Preserve or create a backup before attempting a restore.",
      );
    }
  });
  app.get("/api/v1/local/database/backups", async () => ({ items: await manager.listBackups() }));

  app.get<{ Params: { backupName: string } }>(
    "/api/v1/local/database/backups/:backupName/download",
    async (request, reply) => {
      try {
        const backup = await manager.getBackupForDownload(request.params.backupName);
        reply
          .header("Content-Type", "application/octet-stream")
          .header("Content-Disposition", `attachment; filename="${backup.fileName}"`)
          .header("Cache-Control", "no-store")
          .header("X-Content-Type-Options", "nosniff");
        return reply.send(createReadStream(backup.filePath));
      } catch (error) {
        app.log.warn({ err: error }, "Local backup export failed");
        return failure(reply, 400, "The selected KuduNS backup could not be verified for download.");
      }
    },
  );

  app.post("/api/v1/local/database/backups", async (_request, reply) => {
    try {
      return reply.code(201).send({ backup: await manager.createBackup() });
    } catch (error) {
      return failure(reply, 500, error instanceof Error ? error.message : "A database backup could not be created.");
    }
  });

  app.post<{ Body: unknown }>("/api/v1/local/database/restore", async (request, reply) => {
    const body = request.body && typeof request.body === "object"
      ? request.body as Record<string, unknown>
      : {};
    if (body.confirm !== true) {
      return failure(reply, 400, "Confirm that restoring the selected backup will replace current local data.");
    }
    if (typeof body.backupName !== "string") {
      return failure(reply, 400, "Choose a KuduNS backup to restore.");
    }
    try {
      return {
        ...(await manager.restoreBackup(body.backupName)),
        status: await manager.status(),
      };
    } catch (error) {
      return failure(reply, 400, error instanceof Error ? error.message : "The selected backup could not be restored.");
    }
  });
}
