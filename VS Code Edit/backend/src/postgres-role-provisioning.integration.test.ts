import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Pool } from "pg";
import { createAuthenticatedTestApp } from "./test-support/authenticated-app.js";
import { createDatabase } from "./database.js";
import { runMigrations } from "./migration-runner.js";
import {
  grantRuntimeDatabasePrivileges,
  provisionPostgresRoles,
} from "./postgres-role-provisioning.js";

const adminConnectionString = process.env.KUDU_POSTGRES_ROLE_TEST_ADMIN_DATABASE_URL;
const enabled = Boolean(adminConnectionString);

function ensureDisposableLocalAdminUrl(connectionString: string): URL {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("KUDU_POSTGRES_ROLE_TEST_ADMIN_DATABASE_URL is not a valid PostgreSQL URL.");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!["127.0.0.1", "::1", "localhost"].includes(hostname) || url.pathname !== "/postgres") {
    throw new Error("PostgreSQL role tests require a loopback administrator URL connected to the postgres maintenance database.");
  }
  if (process.env.KUDU_POSTGRES_ROLE_TEST_CONFIRM_DISPOSABLE !== "YES") {
    throw new Error("Set KUDU_POSTGRES_ROLE_TEST_CONFIRM_DISPOSABLE=YES only for a disposable local PostgreSQL cluster.");
  }
  return url;
}

function connectionUrl(base: URL, database: string, role: string, password: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  url.username = role;
  url.password = password;
  return url.toString();
}

function roleName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function password(): string {
  return randomBytes(32).toString("hex");
}

async function assertRuntimePrivilegeBoundary(pool: Pool, role: string): Promise<void> {
  const schema = await pool.query<{ usage: boolean; create: boolean }>(
    `SELECT has_schema_privilege($1, 'kudu', 'USAGE') AS usage,
            has_schema_privilege($1, 'kudu', 'CREATE') AS create`,
    [role],
  );
  assert.deepEqual(schema.rows[0], { usage: true, create: false });

  for (const table of [
    "assets",
    "data_sources",
    "events",
    "data_source_event_mappings",
    "data_source_sync_runs",
    "source_sync_runs",
    "source_records",
  ]) {
    const privileges = await pool.query<{ select: boolean; insert: boolean; update: boolean; delete: boolean; truncate: boolean }>(
      `SELECT has_table_privilege($1, $2, 'SELECT') AS select,
              has_table_privilege($1, $2, 'INSERT') AS insert,
              has_table_privilege($1, $2, 'UPDATE') AS update,
              has_table_privilege($1, $2, 'DELETE') AS delete,
              has_table_privilege($1, $2, 'TRUNCATE') AS truncate`,
      [role, `kudu.${table}`],
    );
    assert.deepEqual(privileges.rows[0], {
      select: true,
      insert: true,
      update: true,
      delete: true,
      truncate: false,
    }, `runtime privileges on kudu.${table}`);
  }
  const migrationHistory = await pool.query<{ can_read: boolean; can_update: boolean; can_delete: boolean }>(
    `SELECT has_table_privilege($1, 'kudu.schema_migrations', 'SELECT') AS can_read,
            has_table_privilege($1, 'kudu.schema_migrations', 'UPDATE') AS can_update,
            has_table_privilege($1, 'kudu.schema_migrations', 'DELETE') AS can_delete`,
    [role],
  );
  assert.deepEqual(migrationHistory.rows[0], { can_read: false, can_update: false, can_delete: false });
}

test(
  "PostgreSQL roles preserve existing data and restrict runtime privileges",
  { skip: !enabled, timeout: 120_000 },
  async () => {
    assert.ok(adminConnectionString);
    const baseUrl = ensureDisposableLocalAdminUrl(adminConnectionString);
    const rootPool = new Pool({ connectionString: adminConnectionString, max: 1, application_name: "kudu-role-test-admin" });
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const databaseNames = [
      `kuduns_role_test_fresh_${suffix}`,
      `kuduns_role_test_existing_${suffix}`,
    ];
    const roleNames = [
      `kudu_mig_${suffix}`,
      `kudu_app_${suffix}`,
      `kudu_old_mig_${suffix}`,
      `kudu_old_app_${suffix}`,
    ];
    const createdDatabases = new Set<string>();
    const pools: Pool[] = [rootPool];
    const closeCallbacks: Array<() => Promise<void>> = [];

    const openDatabase = async (database: string) => {
      await rootPool.query(`CREATE DATABASE ${roleName(database)}`);
      createdDatabases.add(database);
      const adminUrl = connectionUrl(baseUrl, database, decodeURIComponent(baseUrl.username), decodeURIComponent(baseUrl.password));
      const adminPool = new Pool({ connectionString: adminUrl, max: 2, application_name: "kudu-role-test-db-admin" });
      pools.push(adminPool);
      return adminPool;
    };

    const urlsFor = (database: string, migrationRole: string, runtimeRole: string) => {
      const migrationPassword = password();
      const runtimePassword = password();
      const migrationConnectionString = connectionUrl(baseUrl, database, migrationRole, migrationPassword);
      const runtimeConnectionString = connectionUrl(baseUrl, database, runtimeRole, runtimePassword);
      const adminUrl = connectionUrl(
        baseUrl,
        database,
        decodeURIComponent(baseUrl.username),
        decodeURIComponent(baseUrl.password),
      );
      return { adminUrl, migrationConnectionString, runtimeConnectionString };
    };

    try {
      const adminStatus = await rootPool.query<{ rolsuper: boolean }>(
        "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
      );
      assert.equal(adminStatus.rows[0]?.rolsuper, true, "the disposable test cluster must provide a superuser admin");

      const migrationDirectory = fileURLToPath(new URL("../../database/migrations/", import.meta.url));
      const freshDb = await openDatabase(databaseNames[0]!);
      const freshUrls = urlsFor(databaseNames[0]!, roleNames[0]!, roleNames[1]!);
      const freshProvisioned = await provisionPostgresRoles(freshDb, {
        adminConnectionString: freshUrls.adminUrl,
        migrationConnectionString: freshUrls.migrationConnectionString,
        runtimeConnectionString: freshUrls.runtimeConnectionString,
        mode: "fresh",
      });
      assert.equal(freshProvisioned.migrationRole, roleNames[0]);
      assert.equal(freshProvisioned.runtimeRole, roleNames[1]);

      const migrationPool = new Pool({
        connectionString: freshUrls.migrationConnectionString,
        max: 3,
        options: "-c search_path=kudu,public",
        application_name: "kudu-role-test-migration",
      });
      const runtimePool = new Pool({
        connectionString: freshUrls.runtimeConnectionString,
        max: 5,
        options: "-c search_path=kudu,public",
        application_name: "kudu-role-test-runtime",
      });
      pools.push(migrationPool, runtimePool);

      const migrations = await runMigrations(migrationPool, migrationDirectory);
      assert.equal(migrations.length, 6);
      assert.deepEqual(await runMigrations(migrationPool, migrationDirectory), []);
      await grantRuntimeDatabasePrivileges(migrationPool, roleNames[1]!);
      await assertRuntimePrivilegeBoundary(freshDb, roleNames[1]!);
      const databasePrivileges = await freshDb.query<{ migration_create: boolean; runtime_create: boolean }>(
        `SELECT has_database_privilege($1, current_database(), 'CREATE') AS migration_create,
                has_database_privilege($2, current_database(), 'CREATE') AS runtime_create`,
        [roleNames[0], roleNames[1]],
      );
      assert.deepEqual(databasePrivileges.rows[0], { migration_create: false, runtime_create: false });

      const futureProbe = `role_future_probe_${suffix}`;
      await migrationPool.query(`CREATE TABLE kudu.${roleName(futureProbe)} (id integer PRIMARY KEY)`);
      await migrationPool.query(`DROP TABLE kudu.${roleName(futureProbe)}`);

      for (const statement of [
        `CREATE TABLE kudu.${roleName(`runtime_ddl_${suffix}`)} (id integer)`,
        "ALTER TABLE kudu.assets ADD COLUMN runtime_ddl_probe integer",
        "DROP TABLE kudu.assets",
        "TRUNCATE TABLE kudu.assets",
        "SELECT * FROM kudu.schema_migrations",
      ]) {
        await assert.rejects(runtimePool.query(statement), (error: { code?: string }) => error.code === "42501");
      }

      const runtimeDatabase = createDatabase(freshUrls.runtimeConnectionString);
      const app = await createAuthenticatedTestApp({ db: runtimeDatabase.db, logLevel: "silent" });
      closeCallbacks.push(async () => {
        await app.close();
        await runtimeDatabase.close();
      });
      const health = await app.inject({ method: "GET", url: "/api/v1/health" });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().database, "connected");

      const assetResponse = await app.inject({
        method: "POST",
        url: "/api/v1/assets",
        payload: { assetKey: `role-${suffix}`, name: "Disposable role test", assetType: "machine" },
      });
      assert.equal(assetResponse.statusCode, 201, assetResponse.body);
      const assetId = assetResponse.json().id as string;
      const updatedAsset = await app.inject({
        method: "PATCH",
        url: `/api/v1/assets/${assetId}`,
        payload: { description: "Runtime role update" },
      });
      assert.equal(updatedAsset.statusCode, 200, updatedAsset.body);
      assert.equal(updatedAsset.json().description, "Runtime role update");
      assert.equal((await app.inject({ method: "GET", url: `/api/v1/assets/${assetId}` })).statusCode, 200);
      const deleteAsset = await app.inject({ method: "DELETE", url: `/api/v1/assets/${assetId}` });
      assert.equal(deleteAsset.statusCode, 200, deleteAsset.body);
      assert.equal(deleteAsset.json().outcome, "deleted");

      const sourceResponse = await app.inject({
        method: "POST",
        url: "/api/v1/data-sources",
        payload: {
          sourceKey: `role-${suffix}`,
          displayName: "Disposable role test source",
          sourceType: "manual",
          configuration: { kind: "manual" },
          enabled: true,
        },
      });
      assert.equal(sourceResponse.statusCode, 201, sourceResponse.body);
      const sourceId = sourceResponse.json().id as string;
      const updatedSource = await app.inject({
        method: "PATCH",
        url: `/api/v1/data-sources/${sourceId}`,
        payload: { displayName: "Updated disposable source" },
      });
      assert.equal(updatedSource.statusCode, 200, updatedSource.body);
      assert.equal(updatedSource.json().displayName, "Updated disposable source");
      assert.equal((await app.inject({ method: "GET", url: `/api/v1/data-sources/${sourceId}` })).statusCode, 200);

      const crud = await runtimePool.query<{ id: string }>(
        `INSERT INTO assets (asset_key, name, asset_type)
         VALUES ($1, 'Runtime DML test', 'sensor') RETURNING id`,
        [`dml-${suffix}`],
      );

      const insertedEvent = await runtimePool.query<{ id: string }>(
        `INSERT INTO events (source_id, asset_id, event_type, occurred_at, source_timestamp, payload)
         VALUES ($1, $2, 'runtime-test', now(), now()::text, '{}'::jsonb)
         RETURNING id`,
        [sourceId, (await runtimePool.query<{ id: string }>("SELECT id FROM assets WHERE asset_key = $1", [`dml-${suffix}`])).rows[0]!.id],
      );
      const mapping = await runtimePool.query<{ id: string }>(
        `INSERT INTO data_source_event_mappings
          (source_id, version, status, definition, validation_errors, created_at, updated_at)
         VALUES ($1, 1, 'draft', '{}'::jsonb, '[]'::jsonb, now(), now())
         RETURNING id`,
        [sourceId],
      );
      const fingerprint = "a".repeat(64);
      const legacyRun = await runtimePool.query<{ id: string }>(
        `INSERT INTO data_source_sync_runs
          (source_id, mapping_version, status, config_fingerprint, checkpoint, started_at, updated_at, completed_at)
         VALUES ($1, 1, 'completed', $2, '{}'::jsonb, now(), now(), now()) RETURNING id`,
        [sourceId, fingerprint],
      );
      const syncRun = await runtimePool.query<{ id: string }>(
        `INSERT INTO source_sync_runs
          (source_id, status, config_fingerprint, checkpoint, started_at, updated_at, completed_at)
         VALUES ($1, 'completed', $2, '{}'::jsonb, now(), now(), now()) RETURNING id`,
        [sourceId, fingerprint],
      );
      const rawRecord = { status: "raw only" };
      const rawText = JSON.stringify(rawRecord);
      const record = await runtimePool.query<{ id: string }>(
        `INSERT INTO source_records
          (source_id, deduplication_key, ingestion_fingerprint, raw_record, raw_bytes, field_count, field_names, preview, provenance, ingested_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, 1, '["status"]'::jsonb, '{}'::jsonb, '{}'::jsonb, now())
         RETURNING id`,
        [sourceId, `raw-${suffix}`, fingerprint, rawText, Buffer.byteLength(rawText)],
      );
      await runtimePool.query("UPDATE events SET provenance = '{\"updated\":true}'::jsonb WHERE id = $1", [insertedEvent.rows[0]!.id]);
      await runtimePool.query("UPDATE data_source_event_mappings SET validation_errors = '[{\"code\":\"review\"}]'::jsonb WHERE id = $1", [mapping.rows[0]!.id]);
      await runtimePool.query("UPDATE data_source_sync_runs SET pages_completed = 1 WHERE id = $1", [legacyRun.rows[0]!.id]);
      await runtimePool.query("UPDATE source_sync_runs SET pages_completed = 1 WHERE id = $1", [syncRun.rows[0]!.id]);
      await runtimePool.query("UPDATE source_records SET preview = '{\"status\":\"raw only\"}'::jsonb WHERE id = $1", [record.rows[0]!.id]);
      assert.equal((await runtimePool.query("SELECT id FROM source_records WHERE id = $1", [record.rows[0]!.id])).rowCount, 1);
      await runtimePool.query("DELETE FROM source_records WHERE id = $1", [record.rows[0]!.id]);
      await runtimePool.query("DELETE FROM source_sync_runs WHERE id = $1", [syncRun.rows[0]!.id]);
      await runtimePool.query("DELETE FROM data_source_sync_runs WHERE id = $1", [legacyRun.rows[0]!.id]);
      await runtimePool.query("DELETE FROM data_source_event_mappings WHERE id = $1", [mapping.rows[0]!.id]);
      await runtimePool.query("DELETE FROM events WHERE id = $1", [insertedEvent.rows[0]!.id]);
      await runtimePool.query("DELETE FROM assets WHERE asset_key = $1", [`dml-${suffix}`]);
      const deleteSource = await app.inject({ method: "DELETE", url: `/api/v1/data-sources/${sourceId}` });
      assert.equal(deleteSource.statusCode, 200, deleteSource.body);
      assert.equal(deleteSource.json().outcome, "deleted");

      await closeCallbacks.pop()?.();
      const existingDb = await openDatabase(databaseNames[1]!);
      const existingUrls = urlsFor(databaseNames[1]!, roleNames[2]!, roleNames[3]!);
      assert.equal((await runMigrations(existingDb, migrationDirectory)).length, 6);
      const savedAsset = await existingDb.query<{ id: string }>(
        `INSERT INTO kudu.assets (asset_key, name, asset_type)
         VALUES ($1, 'Existing volume fixture', 'plc') RETURNING id`,
        [`existing-${suffix}`],
      );
      const savedSource = await existingDb.query<{ id: string }>(
        `INSERT INTO kudu.data_sources (source_key, display_name, source_type, configuration)
         VALUES ($1, 'Existing volume source', 'manual', '{}'::jsonb) RETURNING id`,
        [`existing-${suffix}`],
      );
      await existingDb.query(
        `INSERT INTO kudu.events (source_id, asset_id, event_type, occurred_at, source_timestamp, payload)
         VALUES ($1, $2, 'existing-fixture', now(), now()::text, '{"kept":true}'::jsonb)`,
        [savedSource.rows[0]!.id, savedAsset.rows[0]!.id],
      );
      const beforeMigrationHistory = await existingDb.query(
        "SELECT name, checksum, applied_at FROM kudu.schema_migrations ORDER BY name",
      );
      const beforeExistingRows = {
        assets: await existingDb.query("SELECT id, asset_key, name, asset_type FROM kudu.assets WHERE id = $1", [savedAsset.rows[0]!.id]),
        sources: await existingDb.query("SELECT id, source_key, display_name FROM kudu.data_sources WHERE id = $1", [savedSource.rows[0]!.id]),
        events: await existingDb.query("SELECT source_id, asset_id, event_type, payload FROM kudu.events WHERE source_id = $1", [savedSource.rows[0]!.id]),
      };

      await provisionPostgresRoles(existingDb, {
        adminConnectionString: existingUrls.adminUrl,
        migrationConnectionString: existingUrls.migrationConnectionString,
        runtimeConnectionString: existingUrls.runtimeConnectionString,
        mode: "existing",
        confirmExisting: true,
      });
      const afterProvisionHistory = await existingDb.query(
        "SELECT name, checksum, applied_at FROM kudu.schema_migrations ORDER BY name",
      );
      assert.deepEqual(afterProvisionHistory.rows, beforeMigrationHistory.rows);
      assert.deepEqual(
        (await existingDb.query("SELECT id, asset_key, name, asset_type FROM kudu.assets WHERE id = $1", [savedAsset.rows[0]!.id])).rows,
        beforeExistingRows.assets.rows,
      );
      assert.deepEqual(
        (await existingDb.query("SELECT id, source_key, display_name FROM kudu.data_sources WHERE id = $1", [savedSource.rows[0]!.id])).rows,
        beforeExistingRows.sources.rows,
      );
      assert.deepEqual(
        (await existingDb.query("SELECT source_id, asset_id, event_type, payload FROM kudu.events WHERE source_id = $1", [savedSource.rows[0]!.id])).rows,
        beforeExistingRows.events.rows,
      );

      const existingMigrationPool = new Pool({
        connectionString: existingUrls.migrationConnectionString,
        max: 2,
        options: "-c search_path=kudu,public",
      });
      pools.push(existingMigrationPool);
      assert.deepEqual(await runMigrations(existingMigrationPool, migrationDirectory), []);
      await grantRuntimeDatabasePrivileges(existingMigrationPool, roleNames[3]!);
      await assertRuntimePrivilegeBoundary(existingDb, roleNames[3]!);
      assert.equal((await existingMigrationPool.query("SELECT count(*)::integer AS total FROM kudu.schema_migrations")).rows[0]?.total, 6);
    } finally {
      const cleanupErrors: unknown[] = [];
      for (const close of closeCallbacks.reverse()) {
        try {
          await close();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const pool of pools.slice(1).reverse()) {
        try {
          await pool.end();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const database of createdDatabases) {
        try {
          await rootPool.query(`DROP DATABASE ${roleName(database)}`);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const role of roleNames) {
        try {
          await rootPool.query(`DROP ROLE IF EXISTS ${roleName(role)}`);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      try {
        await rootPool.end();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (cleanupErrors.length) {
        throw new AggregateError(cleanupErrors, "Could not fully clean up the disposable PostgreSQL role test.");
      }
    }
  },
);
