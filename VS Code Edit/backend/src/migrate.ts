import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { runMigrations } from "./migration-runner.js";
import { grantRuntimeDatabasePrivileges } from "./postgres-role-provisioning.js";

const explicitMigrationUrl = process.env.KUDU_MIGRATION_DATABASE_URL?.trim();
const connectionString = explicitMigrationUrl || process.env.DATABASE_URL?.trim();
if (!connectionString) {
  throw new Error("KUDU_MIGRATION_DATABASE_URL or DATABASE_URL is required to run migrations.");
}
let parsedConnection: URL;
try {
  parsedConnection = new URL(connectionString);
} catch {
  throw new Error("The migration database URL is invalid.");
}
if (!["postgres:", "postgresql:"].includes(parsedConnection.protocol) ||
    !parsedConnection.hostname || parsedConnection.pathname.length < 2) {
  throw new Error("The migration database URL must identify a PostgreSQL host and database.");
}
const runtimeRole = process.env.KUDU_RUNTIME_DATABASE_ROLE?.trim();
if (explicitMigrationUrl && !runtimeRole) {
  throw new Error("KUDU_RUNTIME_DATABASE_ROLE is required when using separate migration credentials.");
}
const pool = new Pool({
  connectionString,
  application_name: "kudu-migrations",
  max: 1,
});
const migrationsDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../database/migrations");

try {
  const newlyApplied = await runMigrations(pool, migrationsDirectory);
  for (const migration of newlyApplied) process.stdout.write(`Applied ${migration}\n`);
  if (runtimeRole) {
    await grantRuntimeDatabasePrivileges(pool, runtimeRole);
    process.stdout.write(`Granted required Kudu runtime privileges to ${runtimeRole}.\n`);
  }
} catch (error) {
  process.stderr.write(`Migration failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
