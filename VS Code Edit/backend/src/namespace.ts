import { randomUUID } from "node:crypto";
import type {
  ApplicationCreateInput,
  ApplicationRecord,
  ApplicationUpdateInput,
  NamespaceMachineListResponse,
  NamespaceMachineSummary,
  NamespaceSourceSummary,
  ExternalIdentifier,
} from "@kudu/shared";
import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";
import type { Database } from "./database.js";
import { ApiFailure } from "./errors.js";
import { isSqliteDatabase, lockSqliteWrite } from "./sqlite-database.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const APPLICATION_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 100;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function queryValue(query: unknown, name: string): string | undefined {
  if (!isObject(query) || !Object.hasOwn(query, name)) return undefined;
  const value = query[name];
  if (typeof value !== "string") {
    throw new ApiFailure(400, "INVALID_QUERY", `Query parameter ${name} must be a single string.`);
  }
  return value;
}

function positiveInteger(value: string | undefined, name: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) {
    throw new ApiFailure(400, "INVALID_QUERY", `Query parameter ${name} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new ApiFailure(400, "INVALID_QUERY", `Query parameter ${name} must be between 1 and ${max}.`);
  }
  return parsed;
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

function jsonIdentifiers(value: ExternalIdentifier[] | string): ExternalIdentifier[] {
  if (Array.isArray(value)) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as ExternalIdentifier[] : [];
  } catch {
    return [];
  }
}

function applicationFromRow(row: {
  id: string;
  machine_asset_id: string;
  application_key: string;
  name: string;
  description: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): ApplicationRecord {
  return {
    id: row.id,
    machineAssetId: row.machine_asset_id,
    applicationKey: row.application_key,
    name: row.name,
    description: row.description,
    createdAt: iso(row.created_at) ?? "",
    updatedAt: iso(row.updated_at) ?? "",
  };
}

function validateApplicationCreate(value: unknown): ApplicationCreateInput {
  if (!isObject(value)) {
    throw new ApiFailure(400, "VALIDATION_ERROR", "Request body must be a JSON object.");
  }
  const errors: Record<string, string> = {};
  for (const key of Object.keys(value)) {
    if (!["machineAssetId", "applicationKey", "name", "description"].includes(key)) errors[key] = "This field is not supported.";
  }
  const machineAssetId = value.machineAssetId;
  if (typeof machineAssetId !== "string" || !UUID_PATTERN.test(machineAssetId)) {
    errors.machineAssetId = "Choose a valid machine.";
  }
  const applicationKey = typeof value.applicationKey === "string" ? value.applicationKey.trim() : "";
  if (!APPLICATION_KEY_PATTERN.test(applicationKey)) {
    errors.applicationKey = "Use 1–80 letters, numbers, dots, dashes, or underscores; start with a letter or number.";
  }
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name) errors.name = "Application name is required.";
  else if (name.length > 160) errors.name = "Application name must be 160 characters or fewer.";
  let description: string | null | undefined;
  if (Object.hasOwn(value, "description")) {
    if (value.description === null) description = null;
    else if (typeof value.description !== "string") errors.description = "Description must be text or null.";
    else {
      description = value.description.trim() || null;
      if (description && description.length > 2000) errors.description = "Description must be 2000 characters or fewer.";
    }
  }
  if (Object.keys(errors).length) {
    throw new ApiFailure(400, "VALIDATION_ERROR", "Review the application fields.", errors);
  }
  return {
    machineAssetId: machineAssetId as string,
    applicationKey,
    name,
    ...(description !== undefined ? { description } : {}),
  };
}

function validateApplicationUpdate(value: unknown): ApplicationUpdateInput {
  if (!isObject(value)) {
    throw new ApiFailure(400, "VALIDATION_ERROR", "Request body must be a JSON object.");
  }
  const errors: Record<string, string> = {};
  for (const key of Object.keys(value)) {
    if (!["machineAssetId", "applicationKey", "name", "description"].includes(key)) errors[key] = "This field is not supported.";
  }
  const result: ApplicationUpdateInput = {};
  if (Object.hasOwn(value, "machineAssetId")) {
    if (typeof value.machineAssetId !== "string" || !UUID_PATTERN.test(value.machineAssetId)) {
      errors.machineAssetId = "Choose a valid machine.";
    } else result.machineAssetId = value.machineAssetId;
  }
  if (Object.hasOwn(value, "applicationKey")) {
    const applicationKey = typeof value.applicationKey === "string" ? value.applicationKey.trim() : "";
    if (!APPLICATION_KEY_PATTERN.test(applicationKey)) {
      errors.applicationKey = "Use 1–80 letters, numbers, dots, dashes, or underscores; start with a letter or number.";
    } else result.applicationKey = applicationKey;
  }
  if (Object.hasOwn(value, "name")) {
    const name = typeof value.name === "string" ? value.name.trim() : "";
    if (!name) errors.name = "Application name is required.";
    else if (name.length > 160) errors.name = "Application name must be 160 characters or fewer.";
    else result.name = name;
  }
  if (Object.hasOwn(value, "description")) {
    if (value.description === null) result.description = null;
    else if (typeof value.description !== "string") errors.description = "Description must be text or null.";
    else {
      const description = value.description.trim();
      if (description.length > 2000) errors.description = "Description must be 2000 characters or fewer.";
      else result.description = description || null;
    }
  }
  if (Object.keys(value).length === 0) errors.body = "Provide at least one application field to update.";
  if (Object.keys(errors).length) {
    throw new ApiFailure(400, "VALIDATION_ERROR", "Review the application fields.", errors);
  }
  return result;
}

interface MachineRow {
  id: string;
  asset_key: string;
  name: string;
  description: string | null;
  parent_asset_id: string | null;
  external_identifiers: ExternalIdentifier[] | string;
  created_at: Date | string;
  updated_at: Date | string;
  archived_at: Date | string | null;
  parent_id: string | null;
  parent_asset_key: string | null;
  parent_name: string | null;
}

interface SourceSummaryRow {
  id: string;
  source_key: string;
  display_name: string;
  source_type: NamespaceSourceSummary["sourceType"];
  configuration: unknown;
  application_id: string;
  enabled: boolean;
  connection_status: NamespaceSourceSummary["connectionStatus"];
  ingestion_status: NamespaceSourceSummary["ingestionStatus"];
  last_successful_sync_at: Date | string | null;
  last_error_summary: string | null;
  raw_record_count: number | string;
  normalized_event_count: number | string | null;
  latest_record_at: Date | string | null;
}

function machineSummary(row: MachineRow): NamespaceMachineSummary["machine"] {
  const archivedAt = iso(row.archived_at);
  return {
    id: row.id,
    assetKey: row.asset_key,
    name: row.name,
    assetType: "machine",
    description: row.description,
    parentAssetId: row.parent_asset_id,
    parentAsset: row.parent_id ? {
      id: row.parent_id,
      assetKey: row.parent_asset_key ?? "",
      name: row.parent_name ?? "",
    } : null,
    externalIdentifiers: jsonIdentifiers(row.external_identifiers),
    status: archivedAt ? "archived" : "active",
    createdAt: iso(row.created_at) ?? "",
    updatedAt: iso(row.updated_at) ?? "",
    archivedAt,
  };
}

function sourceSummary(row: SourceSummaryRow): NamespaceSourceSummary {
  let configuration = row.configuration;
  if (typeof configuration === "string") {
    try {
      configuration = JSON.parse(configuration) as unknown;
    } catch {
      configuration = null;
    }
  }
  const sourceTimezone = isObject(configuration) && typeof configuration.sourceTimezone === "string"
    ? configuration.sourceTimezone
    : null;
  return {
    id: row.id,
    sourceKey: row.source_key,
    displayName: row.display_name,
    sourceType: row.source_type,
    applicationId: row.application_id,
    enabled: row.enabled,
    connectionStatus: row.connection_status,
    ingestionStatus: row.ingestion_status,
    lastSuccessfulSyncAt: iso(row.last_successful_sync_at),
    lastErrorSummary: row.last_error_summary,
    sourceTimezone,
    rawRecordCount: Number(row.raw_record_count),
    normalizedEventCount: Number(row.normalized_event_count ?? 0),
    latestRecordAt: iso(row.latest_record_at),
  };
}

async function listNamespaceMachines(
  db: Kysely<Database>,
  query: unknown,
): Promise<NamespaceMachineListResponse> {
  const filters = isObject(query) ? query : {};
  const allowed = new Set(["search", "page", "pageSize"]);
  const unknown = Object.keys(filters).find(key => !allowed.has(key));
  if (unknown) throw new ApiFailure(400, "INVALID_QUERY", `Unsupported namespace filter: ${unknown}.`);
  const search = queryValue(filters, "search")?.trim() ?? "";
  if (search.length > 120) throw new ApiFailure(400, "INVALID_QUERY", "Search must be 120 characters or fewer.");
  const page = positiveInteger(queryValue(filters, "page"), "page", 1, 1_000_000);
  const pageSize = positiveInteger(queryValue(filters, "pageSize"), "pageSize", PAGE_SIZE_DEFAULT, PAGE_SIZE_MAX);
  let machinesQuery = db.selectFrom("assets as a")
    .leftJoin("assets as p", "p.id", "a.parent_asset_id")
    .select([
      "a.id as id", "a.asset_key as asset_key", "a.name as name", "a.description as description",
      "a.parent_asset_id as parent_asset_id", "a.external_identifiers as external_identifiers",
      "a.created_at as created_at", "a.updated_at as updated_at", "a.archived_at as archived_at",
      "p.id as parent_id", "p.asset_key as parent_asset_key", "p.name as parent_name",
    ])
    .where("a.asset_type", "=", "machine")
    .where("a.archived_at", "is", null);
  let countQuery = db.selectFrom("assets").select(eb => eb.fn.countAll<number>().as("total"))
    .where("asset_type", "=", "machine")
    .where("archived_at", "is", null);
  if (search) {
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    const like = isSqliteDatabase(db)
      ? sql<boolean>`(lower(a.asset_key) LIKE lower(${pattern}) ESCAPE char(92) OR lower(a.name) LIKE lower(${pattern}) ESCAPE char(92))`
      : sql<boolean>`(lower(a.asset_key) LIKE lower(${pattern}) ESCAPE chr(92) OR lower(a.name) LIKE lower(${pattern}) ESCAPE chr(92))`;
    const countLike = isSqliteDatabase(db)
      ? sql<boolean>`(lower(asset_key) LIKE lower(${pattern}) ESCAPE char(92) OR lower(name) LIKE lower(${pattern}) ESCAPE char(92))`
      : sql<boolean>`(lower(asset_key) LIKE lower(${pattern}) ESCAPE chr(92) OR lower(name) LIKE lower(${pattern}) ESCAPE chr(92))`;
    machinesQuery = machinesQuery.where(like);
    countQuery = countQuery.where(countLike);
  }
  const [machineRows, totalResult] = await Promise.all([
    machinesQuery.orderBy("a.asset_key", "asc").orderBy("a.id", "asc")
      .limit(pageSize).offset((page - 1) * pageSize).execute(),
    countQuery.executeTakeFirstOrThrow(),
  ]);
  const machines = machineRows as unknown as MachineRow[];
  const machineIds = machines.map(row => row.id);
  if (!machineIds.length) {
    return { items: [], total: Number(totalResult.total), page, pageSize };
  }

  const applicationRows = await db.selectFrom("applications")
    .selectAll()
    .where("machine_asset_id", "in", machineIds)
    .orderBy("name", "asc").orderBy("id", "asc")
    .execute();
  const applicationIds = applicationRows.map(row => row.id);
  const sourceRows = applicationIds.length
    ? await db.selectFrom("data_sources as s")
        .innerJoin("applications as ap", "ap.id", "s.application_id")
        .leftJoin("source_records as sr", "sr.source_id", "s.id")
        .leftJoin("events as e", "e.source_id", "s.id")
        .select([
          "s.id as id", "s.source_key as source_key", "s.display_name as display_name",
          "s.source_type as source_type", "s.application_id as application_id", "s.enabled as enabled",
          "s.configuration as configuration",
          "s.connection_status as connection_status", "s.ingestion_status as ingestion_status",
          "s.last_successful_sync_at as last_successful_sync_at", "s.last_error_summary as last_error_summary",
          eb => eb.fn.count<number>("sr.id").distinct().as("raw_record_count"),
          eb => eb.fn.count<number>("e.id").distinct().as("normalized_event_count"),
          eb => eb.fn.max("sr.ingested_at").as("latest_record_at"),
        ])
        .where("s.application_id", "in", applicationIds)
        .groupBy([
          "s.id", "s.source_key", "s.display_name", "s.source_type", "s.application_id",
          "s.configuration", "s.enabled", "s.connection_status", "s.ingestion_status", "s.last_successful_sync_at",
          "s.last_error_summary",
        ])
        .orderBy("s.display_name", "asc").orderBy("s.id", "asc")
        .execute()
    : [];
  const applicationsByMachine = new Map<string, Array<{ application: ApplicationRecord; sources: NamespaceSourceSummary[] }>>();
  for (const row of applicationRows) {
    const value = { application: applicationFromRow(row), sources: [] as NamespaceSourceSummary[] };
    const list = applicationsByMachine.get(row.machine_asset_id) ?? [];
    list.push(value);
    applicationsByMachine.set(row.machine_asset_id, list);
  }
  const applicationById = new Map<string, { application: ApplicationRecord; sources: NamespaceSourceSummary[] }>();
  for (const list of applicationsByMachine.values()) {
    for (const application of list) applicationById.set(application.application.id, application);
  }
  for (const row of sourceRows as unknown as SourceSummaryRow[]) {
    applicationById.get(row.application_id)?.sources.push(sourceSummary(row));
  }

  const items = machines.map(row => {
    const applications = applicationsByMachine.get(row.id) ?? [];
    const sources = applications.flatMap(application => application.sources);
    const syncDates = sources.map(source => source.lastSuccessfulSyncAt).filter((value): value is string => Boolean(value)).sort();
    return {
      machine: machineSummary(row),
      applications,
      applicationCount: applications.length,
      sourceCount: sources.length,
      rawRecordCount: sources.reduce((sum, source) => sum + source.rawRecordCount, 0),
      normalizedEventCount: sources.reduce((sum, source) => sum + source.normalizedEventCount, 0),
      latestSuccessfulSyncAt: syncDates.at(-1) ?? null,
    };
  });
  return { items, total: Number(totalResult.total), page, pageSize };
}

async function createApplication(
  db: Kysely<Database>,
  input: ApplicationCreateInput,
): Promise<ApplicationRecord> {
  return db.transaction().execute(async transaction => {
    if (isSqliteDatabase(transaction)) await lockSqliteWrite(transaction);
    else await sql`SELECT pg_advisory_xact_lock(7224, 3)`.execute(transaction);
    const machineQuery = () => transaction.selectFrom("assets")
      .select(["id", "asset_type", "archived_at"])
      .where("id", "=", input.machineAssetId);
    const machine = isSqliteDatabase(transaction)
      ? await machineQuery().executeTakeFirst()
      : await machineQuery().forUpdate().executeTakeFirst();
    if (!machine || machine.asset_type !== "machine" || machine.archived_at !== null) {
      throw new ApiFailure(400, "INVALID_MACHINE", "Choose an active machine asset.", {
        machineAssetId: "The selected asset is unavailable or is not a machine.",
      });
    }
    const row = await transaction.insertInto("applications")
      .values({
        id: randomUUID(),
        machine_asset_id: input.machineAssetId,
        application_key: input.applicationKey,
        name: input.name,
        description: input.description ?? null,
      })
      .returning(["id", "machine_asset_id", "application_key", "name", "description", "created_at", "updated_at"])
      .executeTakeFirstOrThrow();
    return applicationFromRow(row);
  });
}

async function updateApplication(
  db: Kysely<Database>,
  id: string,
  input: ApplicationUpdateInput,
): Promise<ApplicationRecord> {
  return db.transaction().execute(async transaction => {
    if (isSqliteDatabase(transaction)) await lockSqliteWrite(transaction);
    else await sql`SELECT pg_advisory_xact_lock(7224, 3)`.execute(transaction);
    const currentQuery = () => transaction.selectFrom("applications")
      .select("id")
      .where("id", "=", id);
    const current = isSqliteDatabase(transaction)
      ? await currentQuery().executeTakeFirst()
      : await currentQuery().forUpdate().executeTakeFirst();
    if (!current) throw new ApiFailure(404, "NOT_FOUND", "Application not found.");
    const machineAssetId = input.machineAssetId;
    if (machineAssetId !== undefined) {
      const machineQuery = () => transaction.selectFrom("assets")
        .select(["id", "asset_type", "archived_at"])
        .where("id", "=", machineAssetId);
      const machine = isSqliteDatabase(transaction)
        ? await machineQuery().executeTakeFirst()
        : await machineQuery().forUpdate().executeTakeFirst();
      if (!machine || machine.asset_type !== "machine" || machine.archived_at !== null) {
        throw new ApiFailure(400, "INVALID_MACHINE", "Choose an active machine asset.", {
          machineAssetId: "The selected asset is unavailable or is not a machine.",
        });
      }
    }
    await transaction.updateTable("applications")
      .set({
        ...(input.machineAssetId !== undefined ? { machine_asset_id: input.machineAssetId } : {}),
        ...(input.applicationKey !== undefined ? { application_key: input.applicationKey } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        updated_at: new Date(),
      })
      .where("id", "=", id)
      .execute();
    const updated = await transaction.selectFrom("applications")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return applicationFromRow(updated);
  });
}

export function registerNamespaceRoutes(app: FastifyInstance, db: Kysely<Database>): void {
  app.get<{ Querystring: Record<string, unknown> }>("/api/v1/namespace/machines", async request =>
    listNamespaceMachines(db, request.query),
  );

  app.post("/api/v1/applications", async (request, reply) => {
    const input = validateApplicationCreate(request.body);
    const application = await createApplication(db, input);
    return reply.code(201).send(application);
  });

  app.patch<{ Params: { id: string } }>("/api/v1/applications/:id", async request => {
    const id = request.params.id;
    if (!UUID_PATTERN.test(id)) throw new ApiFailure(400, "INVALID_ID", "A valid application identifier is required.");
    return updateApplication(db, id, validateApplicationUpdate(request.body));
  });
}
