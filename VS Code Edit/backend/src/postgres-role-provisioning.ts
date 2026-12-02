import { Pool, type PoolClient } from "pg";

export type PostgresProvisionMode = "fresh" | "existing";

export interface PostgresRoleProvisioningOptions {
  adminConnectionString: string;
  migrationConnectionString: string;
  runtimeConnectionString: string;
  mode: PostgresProvisionMode;
  confirmExisting?: boolean;
}

interface RoleConnection {
  connectionString: string;
  host: string;
  port: string;
  database: string;
  role: string;
  password: string;
}

interface RoleState {
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
}

type SqlQueryer = Pick<PoolClient, "query">;

const applicationTables = [
  "assets",
  "applications",
  "data_sources",
  "events",
  "data_source_event_mappings",
  "data_source_sync_runs",
  "source_sync_runs",
  "source_records",
] as const;

function parseRoleConnection(connectionString: string, label: string): RoleConnection {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(`${label} must be a valid PostgreSQL connection URL.`);
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.pathname || url.pathname === "/") {
    throw new Error(`${label} must include a PostgreSQL host and database name.`);
  }
  let role: string;
  let password: string;
  try {
    role = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error(`${label} contains invalid URL-encoded credentials.`);
  }
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
    throw new Error(`${label} role names must be lowercase PostgreSQL identifiers.`);
  }
  if (!password) throw new Error(`${label} must contain a password.`);
  return {
    connectionString,
    host: url.hostname.toLowerCase(),
    port: url.port || "5432",
    database: decodeURIComponent(url.pathname.slice(1)),
    role,
    password,
  };
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function assertSameDatabase(connections: RoleConnection[]): void {
  const [first, ...rest] = connections;
  if (!first || rest.some(connection =>
    connection.host !== first.host ||
    connection.port !== first.port ||
    connection.database !== first.database,
  )) {
    throw new Error("The administrator, migration, and runtime URLs must target the same PostgreSQL host, port, and database.");
  }
}

async function getRoleState(client: SqlQueryer, role: string): Promise<RoleState | undefined> {
  const result = await client.query<RoleState>(
    `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
     FROM pg_roles WHERE rolname = $1`,
    [role],
  );
  return result.rows[0];
}

async function assertRestrictedRole(
  client: SqlQueryer,
  role: string,
): Promise<void> {
  const state = await getRoleState(client, role);
  if (!state?.rolcanlogin || state.rolsuper || state.rolcreatedb || state.rolcreaterole || state.rolreplication || state.rolbypassrls) {
    throw new Error(`PostgreSQL role ${role} is missing or has elevated attributes; review it manually before provisioning.`);
  }
  const memberships = await client.query(
    "SELECT 1 FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1) LIMIT 1",
    [role],
  );
  if (memberships.rowCount) {
    throw new Error(`PostgreSQL role ${role} has role memberships; remove or review them before provisioning.`);
  }
}

async function ensureRole(
  client: PoolClient,
  role: string,
  password: string,
): Promise<void> {
  const state = await getRoleState(client, role);
  if (!state) {
    await client.query(
      `CREATE ROLE ${quoteIdentifier(role)}
       WITH LOGIN PASSWORD ${quoteLiteral(password)}
       NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`,
    );
  }
  await assertRestrictedRole(client, role);
}

async function preflightSchema(
  adminPool: SqlQueryer,
  mode: PostgresProvisionMode,
): Promise<void> {
  const schema = await adminPool.query<{ oid: string | null }>(
    "SELECT oid::text FROM pg_namespace WHERE nspname = 'kudu'",
  );
  const exists = Boolean(schema.rows[0]?.oid);
  const objects = exists
    ? await adminPool.query<{ relkind: string; relname: string }>(
      `SELECT c.relkind, c.relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'kudu'
         AND c.relkind NOT IN ('i', 'I')
       ORDER BY c.relname`,
    )
    : { rows: [] as Array<{ relkind: string; relname: string }> };

  if (mode === "fresh" && objects.rows.length) {
    throw new Error("The kudu schema already contains application objects. Use the explicit existing-volume provisioning procedure after backing up the database.");
  }
  if (mode === "existing" && !exists) {
    throw new Error("Existing-volume provisioning requires an existing kudu schema. Use fresh provisioning only for a new or empty Kudu database.");
  }

  const supportedKinds = new Set(["r", "p", "v", "m", "f", "S"]);
  const unsupported = objects.rows.find(object => !supportedKinds.has(object.relkind));
  if (unsupported) {
    throw new Error(`The kudu schema contains an unsupported object (${unsupported.relname}); review ownership manually before provisioning.`);
  }

  if (exists) {
    const routines = await adminPool.query(
      `SELECT 1 FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'kudu' LIMIT 1`,
    );
    if (routines.rowCount) {
      throw new Error("The kudu schema contains custom routines; review their ownership manually before provisioning.");
    }
    const customTypes = await adminPool.query(
      `SELECT 1 FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'kudu'
         AND t.typrelid = 0
         AND t.typelem = 0
         AND t.typtype <> 'p'
       LIMIT 1`,
    );
    if (customTypes.rowCount) {
      throw new Error("The kudu schema contains custom types; review their ownership manually before provisioning.");
    }
  }
}

async function testRoleConnection(connectionString: string, role: string): Promise<void> {
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 });
  try {
    const result = await pool.query<{ current_user: string }>("SELECT current_user");
    if (result.rows[0]?.current_user !== role) {
      throw new Error(`The PostgreSQL URL configured for ${role} authenticated as a different role.`);
    }
  } catch {
    throw new Error(`Could not verify PostgreSQL login for role ${role}. Check its URL and password; no existing role password was changed.`);
  } finally {
    await pool.end();
  }
}

async function transferSchemaOwnership(
  adminPool: Pool,
  migrationRole: string,
  runtimeRole: string,
  mode: PostgresProvisionMode,
): Promise<void> {
  const client = await adminPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7224, 1)");
    await preflightSchema(client, mode);
    if (mode === "fresh") {
      await client.query(`CREATE SCHEMA IF NOT EXISTS kudu AUTHORIZATION ${quoteIdentifier(migrationRole)}`);
      await client.query(`ALTER SCHEMA kudu OWNER TO ${quoteIdentifier(migrationRole)}`);
    } else {
      await client.query(`ALTER SCHEMA kudu OWNER TO ${quoteIdentifier(migrationRole)}`);
      const relations = await client.query<{ relkind: string; relname: string }>(
        `SELECT c.relkind, c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'kudu'
           AND c.relkind NOT IN ('i', 'I')
         ORDER BY c.relname`,
      );
      for (const relation of relations.rows) {
        const kind = {
          r: "TABLE",
          p: "TABLE",
          v: "VIEW",
          m: "MATERIALIZED VIEW",
          f: "FOREIGN TABLE",
          S: "SEQUENCE",
        }[relation.relkind];
        if (!kind) throw new Error(`Unsupported object ${relation.relname} appeared while provisioning.`);
        await client.query(
          `ALTER ${kind} kudu.${quoteIdentifier(relation.relname)} OWNER TO ${quoteIdentifier(migrationRole)}`,
        );
      }
    }

    await client.query("REVOKE ALL PRIVILEGES ON SCHEMA kudu FROM PUBLIC");
    await client.query("REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA kudu FROM PUBLIC");
    await client.query("REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA kudu FROM PUBLIC");
    await client.query(`REVOKE ALL PRIVILEGES ON SCHEMA kudu FROM ${quoteIdentifier(runtimeRole)}`);
    await client.query(`GRANT USAGE ON SCHEMA kudu TO ${quoteIdentifier(runtimeRole)}`);
    await client.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA kudu FROM ${quoteIdentifier(runtimeRole)}`);
    await client.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA kudu FROM ${quoteIdentifier(runtimeRole)}`);
    await client.query(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdentifier(migrationRole)} IN SCHEMA kudu
       REVOKE ALL PRIVILEGES ON TABLES FROM ${quoteIdentifier(runtimeRole)}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdentifier(migrationRole)} IN SCHEMA kudu
       REVOKE ALL PRIVILEGES ON SEQUENCES FROM ${quoteIdentifier(runtimeRole)}`,
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function provisionPostgresRoles(
  adminPool: Pool,
  options: PostgresRoleProvisioningOptions,
): Promise<{ adminRole: string; migrationRole: string; runtimeRole: string; mode: PostgresProvisionMode }> {
  if (options.mode === "existing" && options.confirmExisting !== true) {
    throw new Error("Existing-volume role provisioning requires explicit confirmation.");
  }
  const admin = parseRoleConnection(options.adminConnectionString, "KUDU_POSTGRES_ADMIN_DATABASE_URL");
  const migration = parseRoleConnection(options.migrationConnectionString, "KUDU_MIGRATION_DATABASE_URL");
  const runtime = parseRoleConnection(options.runtimeConnectionString, "DATABASE_URL");
  assertSameDatabase([admin, migration, runtime]);
  if (new Set([admin.role, migration.role, runtime.role]).size !== 3) {
    throw new Error("The administrator, migration, and runtime database roles must be different.");
  }
  if (migration.password.length < 32 || runtime.password.length < 32 ||
      !/^[A-Za-z0-9._~-]+$/.test(migration.password) ||
      !/^[A-Za-z0-9._~-]+$/.test(runtime.password)) {
    throw new Error("New application and migration passwords must be at least 32 URL-safe characters.");
  }
  if (new Set([admin.password, migration.password, runtime.password]).size !== 3) {
    throw new Error("Use distinct administrator, migration, and runtime database passwords.");
  }

  const adminCheck = await adminPool.query<{ rolsuper: boolean; rolcreaterole: boolean }>(
    "SELECT rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user",
  );
  if (!adminCheck.rows[0]?.rolsuper || !adminCheck.rows[0]?.rolcreaterole) {
    throw new Error("Role provisioning requires the PostgreSQL bootstrap administrator; no schema or data changes were made.");
  }
  await preflightSchema(adminPool, options.mode);

  const client = await adminPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7224, 3)");
    await ensureRole(client, migration.role, migration.password);
    await ensureRole(client, runtime.role, runtime.password);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  await testRoleConnection(migration.connectionString, migration.role);
  await testRoleConnection(runtime.connectionString, runtime.role);
  await transferSchemaOwnership(adminPool, migration.role, runtime.role, options.mode);

  return {
    adminRole: admin.role,
    migrationRole: migration.role,
    runtimeRole: runtime.role,
    mode: options.mode,
  };
}

export async function grantRuntimeDatabasePrivileges(
  migrationPool: Pool,
  runtimeRole: string,
): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole)) {
    throw new Error("KUDU_RUNTIME_DATABASE_ROLE must be a lowercase PostgreSQL identifier.");
  }
  await assertRestrictedRole(migrationPool, runtimeRole);
  const quotedRole = quoteIdentifier(runtimeRole);
  await migrationPool.query(`GRANT USAGE ON SCHEMA kudu TO ${quotedRole}`);
  await migrationPool.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE
     ON TABLE ${applicationTables.map(table => `kudu.${quoteIdentifier(table)}`).join(", ")}
     TO ${quotedRole}`,
  );
  await migrationPool.query(`REVOKE ALL PRIVILEGES ON TABLE kudu.schema_migrations FROM ${quotedRole}`);
}
