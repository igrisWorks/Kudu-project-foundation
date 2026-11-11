import { Pool } from "pg";
import {
  provisionPostgresRoles,
  type PostgresProvisionMode,
} from "./postgres-role-provisioning.js";

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for explicit PostgreSQL role provisioning.`);
  return value;
}

async function main(): Promise<void> {
  const rawMode = process.env.KUDU_POSTGRES_PROVISION_MODE?.trim();
  if (rawMode !== "fresh" && rawMode !== "existing") {
    throw new Error("Set KUDU_POSTGRES_PROVISION_MODE to fresh or existing for this explicit operation.");
  }
  const mode: PostgresProvisionMode = rawMode;
  const confirmExisting = process.env.KUDU_CONFIRM_EXISTING_POSTGRES_ROLE_PROVISIONING === "YES";
  if (mode === "existing" && !confirmExisting) {
    throw new Error("Existing-volume provisioning requires KUDU_CONFIRM_EXISTING_POSTGRES_ROLE_PROVISIONING=YES.");
  }

  const adminConnectionString = requiredEnvironment("KUDU_POSTGRES_ADMIN_DATABASE_URL");
  const migrationConnectionString = requiredEnvironment("KUDU_MIGRATION_DATABASE_URL");
  const runtimeConnectionString = requiredEnvironment("DATABASE_URL");
  const adminPool = new Pool({
    connectionString: adminConnectionString,
    max: 1,
    application_name: "kudu-role-provisioning",
    connectionTimeoutMillis: 5_000,
  });
  try {
    const result = await provisionPostgresRoles(adminPool, {
      adminConnectionString,
      migrationConnectionString,
      runtimeConnectionString,
      mode,
      confirmExisting,
    });
    process.stdout.write(
      `Provisioned ${result.mode} Kudu PostgreSQL roles: migration=${result.migrationRole}, runtime=${result.runtimeRole}.\n`,
    );
  } finally {
    await adminPool.end();
  }
}

main().catch(error => {
  const message = error instanceof Error
    ? error.message
    : "PostgreSQL role provisioning failed.";
  process.stderr.write(`PostgreSQL role provisioning failed: ${message}\n`);
  process.exitCode = 1;
});
