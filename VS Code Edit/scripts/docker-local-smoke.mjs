import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const composeFile = join(projectRoot, "docker-compose.local.yml");
const runId = randomUUID().replaceAll("-", "").slice(0, 16);
const projectName = `kuduns-ci-${runId}`;
const imageVersion = `ci-${runId}`;
let hostPort;
let composeEnvironment;
let projectStarted = false;
let primaryError;
let externalBackupDirectory;

function runDocker(args, timeoutMs = 180_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("docker", args, {
      cwd: projectRoot,
      env: composeEnvironment ?? process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const append = (target, chunk) => (target + chunk).slice(-12_000);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout = append(stdout, chunk); });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`Timed out running docker ${args.join(" ")}.`));
    }, timeoutMs);
    child.once("error", error => {
      clearTimeout(timer);
      rejectPromise(new Error(`Could not start Docker CLI: ${error.message}`));
    });
    child.once("close", code => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(
          `docker ${args.join(" ")} exited with code ${code}.\n${stderr || stdout}`,
        ));
      } else {
        resolvePromise({ stdout: stdout.trim(), stderr: stderr.trim() });
      }
    });
  });
}

function compose(...args) {
  return runDocker([
    "compose",
    "--project-name", projectName,
    "--file", composeFile,
    ...args,
  ]);
}

async function findAvailableLoopbackPort() {
  const server = createServer();
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolvePromise);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await new Promise((resolvePromise, rejectPromise) => {
    server.close(error => error ? rejectPromise(error) : resolvePromise());
  });
  return address.port;
}

async function getContainerHealth() {
  const { stdout: containerId } = await compose("ps", "-q", "app");
  if (!containerId) return { containerId: "", status: "missing", logs: "" };
  const { stdout: status } = await runDocker([
    "inspect", "--format", "{{.State.Health.Status}}", containerId,
  ]);
  const { stdout: rawLogs } = await runDocker([
    "inspect", "--format", "{{json .State.Health.Log}}", containerId,
  ]);
  let logs = "";
  try {
    const records = JSON.parse(rawLogs);
    logs = records.slice(-3).map(record => record.Output?.trim()).filter(Boolean).join("\n");
  } catch {
    logs = rawLogs;
  }
  return { containerId, status, logs };
}

async function waitUntilReady(baseUrl) {
  const deadline = Date.now() + 90_000;
  let lastError = "The readiness endpoint has not responded.";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(3_000),
      });
      const payload = await response.json();
      const health = await getContainerHealth();
      if (response.ok && payload.database === "connected" && health.status === "healthy") {
        return;
      }
      lastError = `HTTP ${response.status}, database=${payload.database}, container health=${health.status}` +
        (health.logs ? `\n${health.logs}` : "");
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(1_000);
  }
  throw new Error(`Local Compose did not become healthy within 90 seconds.\n${lastError}`);
}

async function requestJson(baseUrl, path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.method && options.method !== "GET") headers.set("Origin", baseUrl);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => null);
  assert.ok(response.ok, `${options.method ?? "GET"} ${path} returned ${response.status}: ${JSON.stringify(payload)}`);
  return payload;
}

async function assertAssets(baseUrl, prefix, expectedKeys) {
  const page = await requestJson(baseUrl, `/api/v1/assets?search=${encodeURIComponent(prefix)}`);
  const keys = page.items.map(asset => asset.assetKey).sort();
  assert.deepEqual(keys, [...expectedKeys].sort());
}

async function main() {
  hostPort = await findAvailableLoopbackPort();
  composeEnvironment = {
    ...process.env,
    KUDU_VERSION: imageVersion,
    KUDU_LOCAL_WEB_PORT: String(hostPort),
    KUDU_DOCKER_CA_CERT: process.env.KUDU_DOCKER_CA_CERT ?? "",
  };

  const { stdout: volumes } = await runDocker(["volume", "ls", "--format", "{{.Name}}"]);
  assert.equal(
    volumes.split(/\r?\n/).some(name => name.startsWith(`${projectName}_`)),
    false,
    "The generated Compose project name unexpectedly already has a volume.",
  );
  await compose("config", "--quiet");

  const baseUrl = `http://127.0.0.1:${hostPort}`;
  const keyPrefix = `ci-${runId}`;
  const beforeKey = `${keyPrefix}-before`;
  const afterKey = `${keyPrefix}-after`;
  const originHeaders = { "Content-Type": "application/json", Origin: baseUrl };

  console.log("Building and starting isolated SQLite Local Compose project.");
  projectStarted = true;
  await compose("up", "--build", "-d", "app");
  await waitUntilReady(baseUrl);

  const page = await fetch(baseUrl, { signal: AbortSignal.timeout(10_000) });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<div id="root"/);

  const session = await requestJson(baseUrl, "/api/v1/auth/session");
  assert.equal(session.localMode, true);
  assert.equal(session.localDocker, true);

  const database = await requestJson(baseUrl, "/api/v1/local/database");
  assert.equal(database.engine, "SQLite");
  assert.equal(database.filePath, "/var/lib/kudu/kuduns.db");

  await requestJson(baseUrl, "/api/v1/assets", {
    method: "POST",
    headers: originHeaders,
    body: { assetKey: beforeKey, name: "Local Compose smoke test", assetType: "production_line" },
  });
  const { backup } = await requestJson(baseUrl, "/api/v1/local/database/backups", {
    method: "POST",
    headers: originHeaders,
    body: {},
  });

  const exportResponse = await fetch(
    `${baseUrl}/api/v1/local/database/backups/${encodeURIComponent(backup.fileName)}/download`,
    { signal: AbortSignal.timeout(15_000) },
  );
  assert.equal(exportResponse.status, 200);
  assert.match(exportResponse.headers.get("content-disposition") ?? "", new RegExp(backup.fileName));
  assert.equal(exportResponse.headers.get("cache-control"), "no-store");
  const exportedBackup = Buffer.from(await exportResponse.arrayBuffer());
  assert.equal(exportedBackup.subarray(0, 16).toString("binary"), "SQLite format 3\0");
  assert.match(backup.fileName, /^kuduns-[A-Za-z0-9TZ-]+-[0-9a-f-]+\.db$/i);
  externalBackupDirectory = await mkdtemp(join(tmpdir(), "kuduns-backup-import-"));
  const externalBackupPath = join(externalBackupDirectory, backup.fileName);
  await writeFile(externalBackupPath, exportedBackup);
  const volumeBackupPath = `/var/lib/kudu/backups/${backup.fileName}`;
  await compose(
    "exec", "-T", "-u", "node", "app", "node", "-e",
    `require("node:fs").unlinkSync(${JSON.stringify(volumeBackupPath)})`,
  );
  await compose("cp", externalBackupPath, `app:${volumeBackupPath}`);
  const importedBackups = await requestJson(baseUrl, "/api/v1/local/database/backups");
  assert.ok(importedBackups.items.some(item => item.fileName === backup.fileName));

  await requestJson(baseUrl, "/api/v1/assets", {
    method: "POST",
    headers: originHeaders,
    body: { assetKey: afterKey, name: "Post-backup smoke record", assetType: "production_line" },
  });

  console.log("Recreating only the isolated app container; checking its named SQLite volume.");
  await compose("down");
  await compose("up", "-d", "--no-build", "app");
  await waitUntilReady(baseUrl);
  await assertAssets(baseUrl, keyPrefix, [beforeKey, afterKey]);

  await requestJson(baseUrl, "/api/v1/local/database/restore", {
    method: "POST",
    headers: originHeaders,
    body: { backupName: backup.fileName, confirm: true },
  });
  await assertAssets(baseUrl, keyPrefix, [beforeKey]);
  console.log("Local Compose smoke test passed: readiness, web/API, SQLite persistence, backup export, and restore.");
}

try {
  await main();
} catch (error) {
  primaryError = error;
  console.error(error instanceof Error ? error.message : String(error));
  if (projectStarted) {
    try { await compose("logs", "--tail=100", "app"); } catch (logError) {
      console.error(logError instanceof Error ? logError.message : String(logError));
    }
  }
  process.exitCode = 1;
} finally {
  if (projectStarted) {
    try {
      await compose("down", "--volumes", "--remove-orphans", "--rmi", "all");
      console.log("Removed only the uniquely named CI smoke-test containers, image, network, and volume.");
    } catch (cleanupError) {
      console.error(`Failed to clean the isolated Compose test project: ${
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      }`);
      if (!primaryError) process.exitCode = 1;
    }
  }
  if (externalBackupDirectory) {
    try {
      await rm(externalBackupDirectory, { recursive: true, force: true });
    } catch (cleanupError) {
      console.error(`Failed to remove temporary exported backup: ${
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      }`);
      process.exitCode = 1;
    }
  }
}
