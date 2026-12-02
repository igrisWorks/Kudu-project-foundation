import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { LocalDatabaseManager } from "./local-database.js";
import { createApp } from "./app.js";
import { storeSourceRecord } from "./source-records.js";

function findChromium(): string | undefined {
  const candidates = [
    process.env.KUDU_CHROMIUM_PATH,
    "chromium",
    "chromium-browser",
    "google-chrome",
    "/usr/bin/chromium",
    "/repl/tools/bin/chromium",
  ].filter((item): item is string => Boolean(item));
  for (const candidate of candidates) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    const result = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5_000 });
    if (result.status === 0) return candidate;
  }
  return undefined;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
  return port;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  return (server.address() as AddressInfo).port;
}

test(
  "Data Sources browser workflow discovers, maps, activates, paginates, imports, and resumes",
  { skip: !findChromium(), timeout: 120_000 },
  async t => {
    const chromium = findChromium();
    assert.ok(chromium, "Chromium must be installed or set KUDU_CHROMIUM_PATH.");
    const frontendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../frontend/dist");
    assert.ok(existsSync(join(frontendDirectory, "index.html")), "Build the frontend before this browser smoke test.");

    const temporaryDirectory = await mkdtemp(join(tmpdir(), "kuduns-browser-smoke-"));
    const importsDirectory = join(temporaryDirectory, "imports");
    await mkdir(importsDirectory);
    await writeFile(join(importsDirectory, "reuse.json"), JSON.stringify([{
      occurrenceId: "browser-json-1",
      alarmName: "machine_fault",
      eventTime: "2026-11-03T13:00:00Z",
      reading: 42,
      operatingState: "running",
      readings: [{ metricName: "bearing_temperature", measurementValue: 42, measurementUnit: "degC" }],
    }]));
    const data = Array.from({ length: 8 }, (_, index) => ({
      sourceRecordId: `browser-${index + 1}`,
      eventType: "machine_fault",
      occurredAt: `2026-11-03T13:00:${String(index).padStart(2, "0")}`,
      reading: index + 1,
      status: "running",
      measurements: [{ metricName: "bearing_temperature", measurementValue: index + 1, measurementUnit: "degC" }],
    }));
    const requestedOffsets: number[] = [];
    const fixture = createServer((request, response) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
      if (url.pathname !== "/fixture/events") {
        response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "fixture route not found" }));
        return;
      }
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 2));
      const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      requestedOffsets.push(offset);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ faults: data.slice(offset, offset + limit) }));
    });
    let manager: LocalDatabaseManager | undefined;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    let browser: ChildProcess | undefined;
    let socket: WebSocket | undefined;
    let closeBrowser: (() => Promise<void>) | undefined;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    let nextCommandId = 0;
    let browserStderr = "";

    t.after(async () => {
      if (socket?.readyState === WebSocket.OPEN) {
        await Promise.race([closeBrowser?.() ?? Promise.resolve(), new Promise(resolveDelay => setTimeout(resolveDelay, 1_000))]);
      }
      if (browser && browser.exitCode === null) {
        const exited = await new Promise<boolean>(resolveExit => {
          if (browser?.exitCode !== null) return resolveExit(true);
          const timer = setTimeout(() => resolveExit(false), 3_000);
          browser?.once("exit", () => { clearTimeout(timer); resolveExit(true); });
        });
        if (!exited) browser.kill("SIGTERM");
      }
      socket?.close();
      await app?.close();
      await manager?.close();
      await new Promise<void>(resolveClose => fixture.close(() => resolveClose()));
      await rm(temporaryDirectory, { recursive: true, force: true });
    });

    const fixturePort = await listen(fixture);
    manager = await LocalDatabaseManager.create(join(temporaryDirectory, "sqlite"));
    await manager.initialize();
    app = await createApp({
      db: manager.db,
      localMode: true,
      localDatabase: manager,
      importDirectory: importsDirectory,
      allowLoopbackRestTests: true,
      staticDirectory: frontendDirectory,
      logLevel: "silent",
    });
    const appAddress = await app.listen({ host: "127.0.0.1", port: 0 });
    const appPort = Number(new URL(appAddress).port);
    const debuggerPort = await freePort();
    browser = spawn(chromium, [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${join(temporaryDirectory, "chromium-profile")}`,
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${debuggerPort}`,
      `http://127.0.0.1:${appPort}/data-sources`,
    ], { stdio: ["ignore", "ignore", "pipe"] });
    browser.stderr?.setEncoding("utf8");
    browser.stderr?.on("data", (chunk: string) => { browserStderr = `${browserStderr}${chunk}`.slice(-4_000); });

    const deadline = Date.now() + 15_000;
    let pageTarget: { webSocketDebuggerUrl: string } | undefined;
    while (Date.now() < deadline && !pageTarget) {
      if (browser.exitCode !== null) throw new Error(`Chromium exited early: ${browserStderr}`);
      try {
        const targets = await fetch(`http://127.0.0.1:${debuggerPort}/json/list`).then(response => response.json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
        pageTarget = targets.find(target => target.type === "page");
      } catch {
        await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
      }
    }
    assert.ok(pageTarget, `Chromium DevTools did not become ready: ${browserStderr}`);

    socket = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolveOpen, reject) => {
      socket!.addEventListener("open", () => resolveOpen(), { once: true });
      socket!.addEventListener("error", () => reject(new Error("Could not connect to Chromium DevTools.")), { once: true });
    });
    socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (message.id === undefined) return;
      const command = pending.get(message.id);
      if (!command) return;
      pending.delete(message.id);
      if (message.error) command.reject(new Error(message.error.message ?? "Chromium DevTools command failed."));
      else command.resolve(message.result);
    });
    const send = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolveCommand, rejectCommand) => {
      const id = ++nextCommandId;
      pending.set(id, { resolve: resolveCommand, reject: rejectCommand });
      socket!.send(JSON.stringify({ id, method, params }));
    });
    closeBrowser = async () => { await send("Browser.close"); };
    const evaluate = async (expression: string): Promise<any> => {
      const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (response.exceptionDetails) {
        throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "Browser evaluation failed.");
      }
      return response.result?.value;
    };
    await send("Page.enable");
    await send("Runtime.enable");

    const waitFor = async (description: string, expression: string, timeoutMs = 12_000): Promise<any> => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const value = await evaluate(expression);
        if (value) return value;
        await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
      }
      const body = await evaluate("document.body?.innerText?.slice(0, 1200) ?? ''").catch(() => "");
      throw new Error(`Timed out waiting for ${description}. Current page: ${body}`);
    };
    const click = async (selector: string) => {
      const state = await evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        return { found: Boolean(element), disabled: Boolean(element?.disabled), text: element?.innerText ?? null };
      })()`);
      if (!state.found || state.disabled) {
        const body = await evaluate("document.body?.innerText?.slice(0, 1200) ?? ''");
        assert.fail(`Could not click ${selector}; state=${JSON.stringify(state)}; page=${body}`);
      }
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    const setValue = async (selector: string, value: string) => {
      const actual = await evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) throw new Error('Missing field ${selector}');
        const prototype = element instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : element instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (!setter) throw new Error('Field cannot be set ${selector}');
        setter.call(element, ${JSON.stringify(value)});
        element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.dispatchEvent(new Event('change', { bubbles: true }));
        return element.value;
      })()`);
      assert.equal(actual, value, `Could not set ${selector}.`);
    };

    await waitFor("Data Sources list", "Boolean(document.querySelector('[data-testid=\"button-create-data-source\"]'))");
    await click('[data-testid="nav-namespace"]');
    await waitFor("Unified Namespace", "Boolean(document.querySelector('[data-testid=\"button-create-machine\"]'))");
    await click('[data-testid="button-create-machine"]');
    await setValue('[data-testid="input-machine-key"]', "browser-press-2");
    await setValue('[data-testid="input-machine-name"]', "Browser Press 2");
    await click('[data-testid="button-submit-machine"]');
    await waitFor("created machine dashboard link", "Boolean(document.querySelector('[data-testid^=\"link-machine-dashboard-\"]'))");
    const machineId = await evaluate(`document.querySelector('[data-testid^="link-machine-dashboard-"]')?.getAttribute('href')?.split('/').filter(Boolean).at(-2) ?? ''`);
    assert.ok(machineId);
    await click('[data-testid="button-create-application"]');
    await setValue('[data-testid="input-application-key"]', "press-control");
    await setValue('[data-testid="input-application-name"]', "Press Control");
    await setValue('[data-testid="input-application-description"]', "Browser fixture application");
    await click('[data-testid="button-submit-application"]');
    await waitFor("created application lineage", "Boolean(document.querySelector('[data-testid^=\"application-lineage-\"]'))");
    const applicationId = await evaluate(`document.querySelector('[data-testid^="application-lineage-"]')?.getAttribute('data-testid')?.replace('application-lineage-', '') ?? ''`);
    assert.ok(applicationId);
    await evaluate("window.location.href = '/data-sources'; true");
    await waitFor("Data Sources list after namespace setup", "Boolean(document.querySelector('[data-testid=\"button-create-data-source\"]'))");
    await click('[data-testid="button-create-data-source"]');
    await waitFor("source registration form", "Boolean(document.querySelector('[data-testid=\"input-source-key\"]'))");
    await setValue('[data-testid="input-source-key"]', "browser-m2-fixture");
    await setValue('[data-testid="input-source-display-name"]', "Browser Milestone 2 Fixture");
    await setValue('[data-testid="select-data-source-type"]', "rest_api");
    await setValue('[data-testid="input-rest-full-url"]', `http://127.0.0.1:${fixturePort}/fixture/events?fixture=browser`);
    await setValue('[data-testid="input-rest-query-parameters"]', JSON.stringify({ fixture: "browser" }));
    await waitFor("machine application assignment option", `Boolean([...document.querySelector('[data-testid="select-source-application"]')?.options ?? []].find(option => option.value === ${JSON.stringify(applicationId)}))`);
    await setValue('[data-testid="select-source-application"]', applicationId);
    await setValue('[data-testid="input-source-timezone"]', "Europe/Berlin");
    await setValue("#rest-pagination-mode", "offset");
    await setValue("#rest-page-size", "2");
    await setValue("#rest-request-interval", "0");
    const sourceEnabled = await evaluate("Boolean(document.querySelector('[data-testid=\"checkbox-source-enabled\"]')?.checked)");
    if (!sourceEnabled) await click('[data-testid="checkbox-source-enabled"]');
    await click('[data-testid="button-discover-source"]');
    await waitFor("connection test and discovery fields", "Boolean(document.querySelector('[data-testid=\"select-discovery-map-eventType\"]'))");
    assert.ok(await evaluate("Boolean(document.querySelector('[data-testid=\"status-rest-discovery-success\"]'))"));
    await waitFor("nested structure preview", "Boolean(document.querySelector('[data-testid=\"panel-discovery-structures\"]'))");
    const initialSuggestions = await evaluate(`JSON.stringify({
      eventType: document.querySelector('[data-testid="select-discovery-map-eventType"]')?.value,
      occurredAt: document.querySelector('[data-testid="select-discovery-map-occurredAt"]')?.value,
      sourceRecordId: document.querySelector('[data-testid="select-discovery-map-sourceRecordId"]')?.value,
      measurementValue: document.querySelector('[data-testid="select-discovery-map-measurementValue"]')?.value
    })`);
    assert.deepEqual(JSON.parse(initialSuggestions), {
      eventType: "eventType",
      occurredAt: "occurredAt",
      sourceRecordId: "sourceRecordId",
      measurementValue: "reading",
    });
    const nestedStructureSummary = await evaluate("document.querySelector('[data-testid=\"panel-discovery-structures\"]')?.innerText ?? ''");
    assert.match(nestedStructureSummary, /measurements/);
    assert.match(nestedStructureSummary, /possible Measurement name/);
    const sampleSummary = await evaluate("document.querySelector('[data-testid=\"list-discovery-preview-records\"]')?.innerText ?? ''");
    assert.match(sampleSummary, /across 3 pages/, "the browser shows that discovery used a bounded multi-page sample");
    await setValue('[data-testid="select-discovery-map-eventType"]', "eventType");
    await setValue('[data-testid="select-discovery-map-occurredAt"]', "occurredAt");
    await setValue('[data-testid="select-discovery-map-sourceRecordId"]', "sourceRecordId");
    await click('[data-testid="button-submit-data-source"]');
    await waitFor("mapping draft", "Boolean(document.querySelector('[data-testid=\"mapping-draft-editor\"]'))");
    await click('[data-testid="button-validate-mapping"]');
    await waitFor("valid mapping", "Boolean(document.querySelector('[data-testid=\"text-mapping-valid\"]'))");
    await click('[data-testid="button-activate-mapping"]');
    await waitFor("active mapping", "Boolean(document.querySelector('[data-testid=\"text-active-mapping\"]'))");
    await waitFor("enabled REST sync action", "Boolean(document.querySelector('[data-testid=\"button-sync-rest-source\"]')) && !document.querySelector('[data-testid=\"button-sync-rest-source\"]').disabled");
    await click('[data-testid="button-sync-rest-source"]');
    await waitFor("first paginated sync to pause", "document.querySelector('[data-testid=\"panel-rest-sync-result\"]')?.innerText.includes('paused for continuation')");
    const firstCounts = await evaluate("document.querySelector('[data-testid=\"text-rest-sync-counts\"]')?.innerText ?? ''");
    assert.match(firstCounts, /3 pages · 6 fetched · 6 imported/);
    const resumeSelector = await waitFor(
      "resume action",
      "document.querySelector('button[data-testid^=\"button-resume-sync-run-\"]')?.getAttribute('data-testid') ?? ''",
    );
    await click(`[data-testid="${resumeSelector}"]`);
    await waitFor("resumed sync completion", "document.querySelector('[data-testid=\"panel-rest-sync-result\"]')?.innerText.includes('completed')");
    const resumedCounts = await evaluate("document.querySelector('[data-testid=\"text-rest-sync-counts\"]')?.innerText ?? ''");
    assert.match(resumedCounts, /5 pages · 8 fetched · 8 imported/);
    assert.ok(requestedOffsets.includes(6), `Expected the resumed request at offset 6; saw ${requestedOffsets.join(",")}.`);
    assert.ok(requestedOffsets.includes(8), `Expected the final empty-page probe at offset 8; saw ${requestedOffsets.join(",")}.`);
    const records = await manager.db.selectFrom("events").select("source_record_id").execute();
    assert.equal(records.length, 8);
    const savedQueryConfiguration = await manager.db.selectFrom("data_sources")
      .select("configuration").where("source_key", "=", "browser-m2-fixture").executeTakeFirstOrThrow();
    const restSourceId = await evaluate("window.location.pathname.split('/').filter(Boolean).at(-1) ?? ''");
    assert.ok(restSourceId);
    assert.equal(savedQueryConfiguration.configuration.kind, "rest_api");
    if (savedQueryConfiguration.configuration.kind !== "rest_api") assert.fail("the browser fixture should remain a REST source");
    assert.deepEqual(savedQueryConfiguration.configuration.queryParameters, { fixture: "browser" });
    assert.equal(
      (await manager.db.selectFrom("data_sources").select("application_id").where("id", "=", restSourceId).executeTakeFirstOrThrow()).application_id,
      applicationId,
      "the source is linked only to the application explicitly selected in the form",
    );

    await evaluate("window.location.href = " + JSON.stringify(`/machines/${machineId}/dashboard`) + "; true");
    await waitFor("machine dashboard", "Boolean(document.querySelector('[data-testid=\"text-dashboard-machine-name\"]'))");
    await setValue('[data-testid="select-dashboard-application"]', applicationId);
    await waitFor("application source filter", `Boolean([...document.querySelector('[data-testid="select-dashboard-source"]')?.options ?? []].find(option => option.value === ${JSON.stringify(restSourceId)}))`);
    await setValue('[data-testid="select-dashboard-source"]', restSourceId);
    await waitFor("raw records in application dashboard", "document.querySelector('[data-testid^=\"row-dashboard-record-\"]') ? true : false");
    const firstDashboardRecord = await evaluate(`document.querySelector('[data-testid^="row-dashboard-record-"]')?.getAttribute('data-testid')?.replace('row-dashboard-record-', '') ?? ''`);
    assert.ok(firstDashboardRecord);
    await click(`[data-testid="button-expand-record-${firstDashboardRecord}"]`);
    const dashboardPayload = await evaluate(`document.querySelector('[data-testid="payload-dashboard-record-${firstDashboardRecord}"]')?.innerText ?? ''`);
    assert.match(dashboardPayload, /measurements/);
    await waitFor("source timestamp field choices", `document.querySelector('[data-testid="select-chart-timestamp"]')?.options.length > 1`);
    const timestampOption = await evaluate(`(() => [...(document.querySelector('[data-testid="select-chart-timestamp"]')?.options ?? [])].find(option => option.textContent?.includes('occurredAt'))?.value ?? '')()`);
    assert.ok(timestampOption, "the original timestamp is discovered from the payload");
    await setValue('[data-testid="select-chart-timestamp"]', timestampOption);
    assert.equal(await evaluate(`Boolean([...(document.querySelector('[data-testid="select-chart-timestamp"]')?.options ?? [])].some(option => option.textContent?.includes('Ingestion timestamp')))`), false);
    await setValue('[data-testid="input-dashboard-record-from"]', "2026-11-03T00:00");
    await setValue('[data-testid="input-dashboard-record-to"]', "2026-11-04T00:00");
    await waitFor("raw source timestamp chart", "Boolean(document.querySelector('[data-testid=\"chart-record-trend\"]'))");
    const rawPager = await evaluate("document.querySelector('.md-results .md-pager')?.innerText ?? ''");
    assert.match(rawPager, /8 results/, "the raw time filter uses the historical payload timestamp, not the current ingestion time");
    await setValue('[data-testid="select-chart-kind"]', "frequency");
    await waitFor("categorical or state distribution", "Boolean(document.querySelector('[data-testid=\"chart-category-frequency\"]'))");
    const screenshotResult = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    assert.ok(screenshotResult.data, "the machine dashboard screenshot should be captured");
    const dashboardScreenshot = join(temporaryDirectory, "machine-dashboard.png");
    await writeFile(dashboardScreenshot, Buffer.from(screenshotResult.data, "base64"));
    assert.ok((await stat(dashboardScreenshot)).size > 10_000, "the screenshot should contain the rendered dashboard");

    await evaluate("window.location.href = '/data-sources/new'; true");
    await waitFor("new data source form", "Boolean(document.querySelector('[data-testid=\"input-source-key\"]'))");
    await setValue('[data-testid="input-source-key"]', "browser-json-reuse");
    await setValue('[data-testid="input-source-display-name"]', "Browser JSON Reuse");
    await setValue('[data-testid="select-data-source-type"]', "json_file");
    await setValue('[data-testid="input-source-relative-path"]', "reuse.json");
    await click('[data-testid="button-submit-data-source"]');
    await waitFor("saved JSON source next step", "Boolean(document.querySelector('[data-testid=\"button-discover-data\"]'))");
    await click('[data-testid="button-discover-data"]');
    await waitFor("saved JSON discovery screen", "Boolean(document.querySelector('[data-testid=\"section-discover-data\"]'))");
    await click('[data-testid="button-discover-source"]');
    await waitFor("JSON discovery", "Boolean(document.querySelector('[data-testid=\"select-discovery-map-eventType\"]'))");
    await waitFor(
      "approved mapping reuse selector",
      "Boolean(document.querySelector('[data-testid=\"select-reuse-mapping-source\"]'))",
    );
    const templateSourceId = await evaluate(`(() => {
      const select = document.querySelector('[data-testid="select-reuse-mapping-source"]');
      return [...(select?.options ?? [])].find(option => option.textContent?.includes('Browser Milestone 2 Fixture'))?.value ?? '';
    })()`);
    assert.ok(templateSourceId, "the active REST source should be available as a mapping template");
    await setValue('[data-testid="select-reuse-mapping-source"]', templateSourceId);
    await click('[data-testid="button-apply-reuse-mapping"]');
    await waitFor(
      "copied approved mapping",
      "document.querySelector('[data-testid=\"text-reuse-mapping-status\"]')?.innerText.includes('Copied active mapping')",
    );
    const copiedPaths = await evaluate(`JSON.stringify({
      eventType: document.querySelector('[data-testid="select-discovery-map-eventType"]')?.value,
      occurredAt: document.querySelector('[data-testid="select-discovery-map-occurredAt"]')?.value,
      sourceRecordId: document.querySelector('[data-testid="select-discovery-map-sourceRecordId"]')?.value
    })`);
    assert.deepEqual(JSON.parse(copiedPaths), {
      eventType: "alarmName",
      occurredAt: "eventTime",
      sourceRecordId: "occurrenceId",
    });
    await click('[data-testid="button-submit-data-source"]');
    await waitFor("saved JSON source mapping draft", "Boolean(document.querySelector('[data-testid=\"mapping-draft-editor\"]'))");
    const reusedSourceId = await evaluate("window.location.pathname.split('/').filter(Boolean).at(-1) ?? ''");
    const reusedMapping = await manager.db.selectFrom("data_source_event_mappings")
      .select(["status", "definition"])
      .where("source_id", "=", reusedSourceId)
      .executeTakeFirst();
    assert.equal(reusedMapping?.status, "draft", "reusing an approved mapping must not auto-activate it");
    assert.deepEqual(reusedMapping?.definition, {
      eventType: "alarmName",
      occurredAt: "eventTime",
      sourceRecordId: "occurrenceId",
      payload: {
        measurementValue: "reading",
        status: "operatingState",
        measurements: "readings",
      },
    });

    const sourceId = await evaluate("window.location.pathname.split('/').filter(Boolean).at(-1) ?? ''");
    const sourceRecord = await manager.db.selectFrom("data_sources").select("id").where("id", "=", sourceId).executeTakeFirst();
    assert.ok(sourceRecord);
    const assetResponse = await app.inject({
      method: "POST",
      url: "/api/v1/assets",
      headers: { host: `127.0.0.1:${appPort}`, origin: `http://127.0.0.1:${appPort}` },
      payload: { assetKey: "browser-delete-asset", name: "Browser delete asset", assetType: "machine" },
    });
    assert.equal(assetResponse.statusCode, 201, assetResponse.body);
    const asset = assetResponse.json();
    const eventResponse = await app.inject({
      method: "POST",
      url: "/api/v1/events",
      headers: { host: `127.0.0.1:${appPort}`, origin: `http://127.0.0.1:${appPort}` },
      payload: {
        sourceId,
        assetId: asset.id,
        eventType: "browser_delete_test",
        occurredAt: "2026-11-04T12:00:00Z",
        payload: { original: "preserve-me" },
      },
    });
    assert.equal(eventResponse.statusCode, 201, eventResponse.body);
    const eventId = eventResponse.json().event.id;
    await evaluate("window.location.href = " + JSON.stringify(`/assets/${asset.id}`) + "; true");
    await waitFor("asset detail deletion control", "Boolean(document.querySelector('[data-testid=\"button-delete-asset\"]'))");
    await evaluate("window.confirm = () => true");
    await click('[data-testid="button-delete-asset"]');
    await waitFor("asset deletion success", "Boolean(document.querySelector('[data-testid=\"notice-asset-deleted\"]'))");
    const preservedAfterAssetDelete = await manager.db.selectFrom("events").select(["asset_id", "payload"]).where("id", "=", eventId).executeTakeFirst();
    assert.equal(preservedAfterAssetDelete?.asset_id, null);
    assert.deepEqual(preservedAfterAssetDelete?.payload, { original: "preserve-me" });

    const syncHistoryBeforeRemoval = await manager.db.selectFrom("source_sync_runs").select("id").where("source_id", "=", templateSourceId).execute();
    const sourceEventsBeforeRemoval = await manager.db.selectFrom("events").select("id").where("source_id", "=", templateSourceId).execute();
    assert.ok(syncHistoryBeforeRemoval.length > 0 && sourceEventsBeforeRemoval.length > 0);
    const sourceIdentity = await manager.db.selectFrom("data_sources")
      .select(["source_key", "display_name"]).where("id", "=", templateSourceId).executeTakeFirst();
    assert.ok(sourceIdentity);
    await evaluate("window.location.href = " + JSON.stringify(`/data-sources/${templateSourceId}`) + "; true");
    await waitFor("REST source removal control", "Boolean(document.querySelector('[data-testid=\"button-delete-data-source\"]'))");
    await evaluate("window.confirm = message => { window.__lastConfirmation = message; return true; }");
    await click('[data-testid="button-delete-data-source"]');
    await waitFor("source archived with history retained", "Boolean(document.querySelector('[data-testid=\"notice-source-archived\"]'))");
    const sourceConfirmation = await evaluate("window.__lastConfirmation ?? ''");
    assert.ok(sourceConfirmation.includes(sourceIdentity.display_name));
    assert.ok(sourceConfirmation.includes(sourceIdentity.source_key));
    await waitFor("refreshed list keeps the archived source visible", `Boolean(document.querySelector('[data-testid="row-data-source-${templateSourceId}"]'))`);
    const refreshedSourceRow = await evaluate(`document.querySelector('[data-testid="row-data-source-${templateSourceId}"]')?.innerText ?? ''`);
    assert.ok(refreshedSourceRow.includes(sourceIdentity.source_key));
    assert.ok(refreshedSourceRow.includes("DISABLED"));
    const retainedSource = await manager.db.selectFrom("data_sources").select("enabled").where("id", "=", templateSourceId).executeTakeFirst();
    const retainedEvents = await manager.db.selectFrom("events").select("id").where("source_id", "=", templateSourceId).execute();
    assert.equal(retainedSource?.enabled, false);
    assert.equal(retainedEvents.length, sourceEventsBeforeRemoval.length);

    await evaluate("window.location.href = '/data-sources/new'; true");
    await waitFor("new private REST source form", "Boolean(document.querySelector('[data-testid=\"input-source-key\"]'))");
    await setValue('[data-testid="input-source-key"]', "browser-private-host");
    await setValue('[data-testid="input-source-display-name"]', "Browser Private Host");
    await setValue('[data-testid="input-rest-full-url"]', "http://10.11.36.65/api/events");
    await click('[data-testid="checkbox-trust-private-rest-host"]');
    assert.equal(await evaluate("Boolean(document.querySelector('[data-testid=\"checkbox-trust-private-rest-host\"]')?.checked)"), true);
    await click('[data-testid="button-submit-data-source"]');
    await waitFor(
      "saved exact private-host trust",
      "document.querySelector('[data-testid=\"text-source-trusted-private-host\"]')?.innerText.includes('Trusted exact host: 10.11.36.65')",
    );
    const trustedSource = await manager.db.selectFrom("data_sources").select(["id", "configuration"])
      .where("source_key", "=", "browser-private-host").executeTakeFirst();
    assert.equal(trustedSource?.configuration.kind, "rest_api");
    if (trustedSource?.configuration.kind === "rest_api") {
      assert.equal(trustedSource.configuration.trustedPrivateHost, "10.11.36.65");
    }
    await evaluate("window.location.href = " + JSON.stringify(`/data-sources/${trustedSource?.id}/edit`) + "; true");
    await waitFor(
      "trusted-host setting restored in edit form",
      "Boolean(document.querySelector('[data-testid=\"checkbox-trust-private-rest-host\"]')?.checked)",
    );
    assert.ok(trustedSource?.id);
    const privateSourceIdentity = await manager.db.selectFrom("data_sources")
      .select(["source_key", "display_name"]).where("id", "=", trustedSource.id).executeTakeFirst();
    assert.ok(privateSourceIdentity);
    await evaluate("window.location.href = " + JSON.stringify(`/data-sources/${trustedSource.id}`) + "; true");
    await waitFor("new source removal control", "Boolean(document.querySelector('[data-testid=\"button-delete-data-source\"]'))");
    await evaluate("window.confirm = message => { window.__lastConfirmation = message; return true; }");
    await click('[data-testid="button-delete-data-source"]');
    await waitFor("source with no history deleted", "Boolean(document.querySelector('[data-testid=\"notice-source-deleted\"]'))");
    const privateSourceConfirmation = await evaluate("window.__lastConfirmation ?? ''");
    assert.ok(privateSourceConfirmation.includes(privateSourceIdentity.display_name));
    assert.ok(privateSourceConfirmation.includes(privateSourceIdentity.source_key));
    await waitFor(
      "source list refreshed after deletion",
      "Boolean(document.querySelector('tbody tr') || document.querySelector('[data-testid=\"button-empty-create-data-source\"]'))",
    );
    assert.equal(
      await evaluate(`Boolean(document.querySelector('[data-testid="row-data-source-${trustedSource.id}"]'))`),
      false,
    );

    await evaluate("window.location.href = '/data-explorer'; true");
    await waitFor("data explorer page", `document.querySelector('h1')?.innerText === 'Data explorer'`);
    await waitFor("persisted source records", `Boolean(document.querySelector('[data-testid^="button-select-record-"]'))`);
    await waitFor("original source record inspector", `Boolean(document.querySelector('[data-testid="tree-source-record"]'))`);
    await evaluate(`document.querySelectorAll('[data-testid="tree-source-record"] details').forEach(node => { node.open = true; }); true`);
    assert.match(
      await evaluate(`document.querySelector('[data-testid="tree-source-record"]')?.innerText ?? ''`),
      /measurements|readings/i,
    );
    assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="source-record-visualization"]'))`));
    await waitFor("raw source record display control", `Boolean(document.querySelector('[data-testid="button-record-raw"]'))`);
    await click('[data-testid="button-record-raw"]');
    assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="json-source-record"]'))`));
    await waitFor("tree view action restored", `Boolean(document.querySelector('[data-testid="button-record-tree"]'))`);
    await click('[data-testid="button-record-tree"]');
    await click('[data-testid="source-record-visualization"] .dw-visualization-head button');
    await waitFor("raw-record time-series chart", `Boolean(document.querySelector('[data-testid="source-time-chart"]'))`);
    await setValue('[data-testid="select-chart-kind"]', "category");
    await waitFor("source-record category fields", `document.querySelector('[data-testid="select-chart-category-field"]')?.options.length > 0`);
    await setValue('[data-testid="select-chart-category-field"]', await evaluate(`document.querySelector('[data-testid="select-chart-category-field"]')?.options[0]?.value ?? ''`));
    await waitFor("source-record category counts", `Boolean(document.querySelector('[data-testid="source-category-chart"]'))`);
    await click('[data-testid="button-mode-events"]');
    await waitFor("persisted event rows", `Boolean(document.querySelector('[data-testid^="button-select-event-"]'))`);
    assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="select-explorer-sort-by"]'))`));
    const nestedRecordButton = await evaluate(`(() => {
      const row = [...document.querySelectorAll('.dw-event-table tbody tr')].find(item => item.innerText.includes('Browser Milestone 2 Fixture'));
      return row?.querySelector('button[data-testid^="button-select-event-"]')?.getAttribute('data-testid') ?? null;
    })()`);
    assert.ok(nestedRecordButton, "the browser fixture with nested measurement records must be present");
    await click(`[data-testid="${nestedRecordButton}"]`);
    await waitFor("normalized event payload", `Boolean(document.querySelector('[data-testid="json-event-payload"]'))`);
    await waitFor("selected field export controls", `Boolean(document.querySelector('[data-testid="button-export-selected-fields"]'))`);
    const explorerSummary = await evaluate(`document.querySelector('.dw-event-table')?.innerText ?? ''`);
    assert.ok(explorerSummary.trim().length > 20, "the table renders persisted event values and source attribution");
    assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="explorer-quality-report"]'))`));

    const testApi2SourceId = randomUUID();
    await manager.db.insertInto("data_sources").values({
      id: testApi2SourceId,
      source_key: "testapi2-raw-visualisation",
      display_name: "testApi2 raw fixture",
      source_type: "rest_api",
      description: "Disposable ten-record raw-only visualisation fixture.",
      configuration: JSON.stringify({
        kind: "rest_api",
        baseUrl: `http://127.0.0.1:${fixturePort}/fixture/events`,
        sourceTimezone: "Europe/Berlin",
      }),
      enabled: true,
    }).execute();
    for (let index = 0; index < 10; index += 1) {
      const day = index < 5 ? "18" : "19";
      const message = index < 4 ? "Motor overload" : index < 7 ? "Sensor warning" : "Drive temperature high";
      const rawRecord = {
        id: `testApi2-${String(index + 1).padStart(2, "0")}`,
        timestamp: `2025-12-${day}T09:${String(index % 5).padStart(2, "0")}:00`,
        message,
        number: 40 + index,
        nullable: null,
        faultCode: index % 2 ? "F-101" : "F-202",
        machineName: index % 2 ? "Pump A" : "Pump B",
        state: index % 2 === 0,
        cams: index % 2
          ? []
          : [{ cameraId: `cam-${index + 1}`, image: { sequence: index + 1, quality: "original" } }],
      };
      await storeSourceRecord(manager.db, {
        sourceId: testApi2SourceId,
        sourceRecordId: rawRecord.id,
        deduplicationKey: rawRecord.id,
        rawRecord,
        provenance: { connector: "rest_api", fixture: "testApi2", rawOnly: true },
      });
    }
    assert.equal(
      await manager.db.selectFrom("source_records").select(eb => eb.fn.countAll<number>().as("total"))
        .where("source_id", "=", testApi2SourceId).executeTakeFirstOrThrow().then(row => Number(row.total)),
      10,
    );
    assert.equal(
      await manager.db.selectFrom("events").select(eb => eb.fn.countAll<number>().as("total"))
        .where("source_id", "=", testApi2SourceId).executeTakeFirstOrThrow().then(row => Number(row.total)),
      0,
      "raw visualisation must not depend on normalized event rows",
    );

    await evaluate("window.location.href = '/visualisations'; true");
    await waitFor("saved visualisations page", `document.querySelector('h1')?.innerText === 'Visualisations'`);
    await waitFor("raw record mode", `Boolean(document.querySelector('[data-testid="tab-raw-record-visualisations"]'))`);
    await setValue('[data-testid="select-raw-visualisation-source"]', testApi2SourceId);
    await click('[data-testid="button-load-raw-visualisation-data"]');
    await waitFor("ten original raw records loaded", `document.querySelector('[data-testid="raw-visualisation-summary"]')?.innerText.includes('Raw records loaded: 10 / 10')`);
    const testApi2Fields = await evaluate(`document.querySelector('[data-testid="raw-field-catalog"]')?.innerText ?? ''`);
    for (const expectedField of ["timestamp", "message", "number", "nullable", "cams"]) {
      assert.ok(testApi2Fields.includes(expectedField), `testApi2 raw field ${expectedField} should be discoverable`);
    }
    assert.match(testApi2Fields, /null 10/, "observed null value types should be visible");
    assert.match(testApi2Fields, /array 10/, "nested cams arrays should be identified without flattening");
    const timestampFieldKey = await evaluate(`([...document.querySelector('[data-testid="select-raw-visualisation-timestamp"]').options].find(option => option.textContent?.startsWith('timestamp ·'))?.value ?? '')`);
    const numberFieldKey = await evaluate(`([...document.querySelector('[data-testid="select-raw-visualisation-value"]').options].find(option => option.textContent?.startsWith('number ·'))?.value ?? '')`);
    assert.ok(timestampFieldKey);
    assert.ok(numberFieldKey);
    await setValue('[data-testid="select-raw-visualisation-timestamp"]', timestampFieldKey);
    await setValue('[data-testid="select-raw-visualisation-value"]', numberFieldKey);
    await waitFor("raw time series", `Boolean(document.querySelector('[data-testid="raw-time-series-caption"]') && document.querySelector('[data-testid="raw-time-series-caption"]').innerText.includes('10 valid time/value pairs'))`);
    const visualSourceIdentity = await evaluate(`document.querySelector('[data-testid="raw-visualisation-source-identity"]')?.innerText ?? ''`);
    assert.match(visualSourceIdentity, /testApi2/);
    assert.match(visualSourceIdentity, /Europe\/Berlin/);

    await setValue('[data-testid="input-raw-visualisation-from"]', "2025-12-18");
    await setValue('[data-testid="input-raw-visualisation-to"]', "2025-12-18");
    await waitFor("source-timezone date filter", `document.querySelector('[data-testid="raw-filtered-count"]')?.innerText === '5'`);
    await setValue('[data-testid="input-raw-visualisation-from"]', "");
    await setValue('[data-testid="input-raw-visualisation-to"]', "");

    await setValue('[data-testid="select-raw-visualisation-type"]', "frequency");
    const messageFieldKey = await evaluate(`([...document.querySelector('[data-testid="select-raw-visualisation-category"]').options].find(option => option.textContent?.startsWith('message ·'))?.value ?? '')`);
    assert.ok(messageFieldKey);
    await setValue('[data-testid="select-raw-visualisation-category"]', messageFieldKey);
    await waitFor("fault frequency chart", `Boolean(document.querySelector('[data-testid="raw-frequency-chart"]'))`);
    await setValue('[data-testid="select-raw-visualisation-category-filter"]', "Motor overload");
    await waitFor("raw message filter", `document.querySelector('[data-testid="raw-filtered-count"]')?.innerText === '4'`);
    await setValue('[data-testid="input-visualisation-name"]', "testApi2 raw frequency");
    await click('[data-testid="button-save-visualisation"]');
    const rawSavedButton = await waitFor("saved raw visualisation", `([...document.querySelectorAll('[data-testid^="button-open-visualisation-"]')].find(button => button.innerText.includes('testApi2 raw frequency'))?.getAttribute('data-testid') ?? '')`);
    await click(`[data-testid="${rawSavedButton}"]`);
    await waitFor("saved raw query reloaded", `document.querySelector('[data-testid="raw-filtered-count"]')?.innerText === '4' && Boolean(document.querySelector('[data-testid="raw-frequency-chart"]'))`);

    await setValue('[data-testid="select-raw-visualisation-type"]', "distribution");
    const stateFieldKey = await evaluate(`([...document.querySelector('[data-testid="select-raw-visualisation-category"]').options].find(option => option.textContent?.startsWith('state ·'))?.value ?? '')`);
    assert.ok(stateFieldKey);
    await setValue('[data-testid="select-raw-visualisation-category"]', stateFieldKey);
    await waitFor("Boolean state distribution", `document.querySelector('[data-testid="raw-distribution-chart"]')?.querySelectorAll('.dw-category-row').length === 2`);
    await setValue('[data-testid="select-raw-visualisation-type"]', "table");
    await waitFor("raw payload table", `document.querySelectorAll('[data-testid="raw-visualisation-table"] tbody tr').length === 10`);
    await evaluate(`document.querySelectorAll('[data-testid="raw-visualisation-table"] details').forEach(item => { item.open = true; }); true`);
    const rawTable = await evaluate(`document.querySelector('[data-testid="raw-visualisation-table"]')?.innerText ?? ''`);
    assert.match(rawTable, /raw_only/);
    assert.match(rawTable, /cams/);
    assert.match(rawTable, /cameraId/);

    await click('[data-testid="tab-event-visualisations"]');
    assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="button-load-visualisation-data"]'))`));
    assert.equal(await evaluate(`document.querySelector('[data-testid="select-visualisation-type"]')?.options.length`), 4);
    const persistedSample = await evaluate(`fetch('/api/v1/explorer/events?page=1&pageSize=1').then(response => response.json()).then(page => page.items[0] ? { sourceId: page.items[0].source.id, eventType: page.items[0].eventType } : null)`);
    assert.ok(persistedSample, "visualisations must use an already imported event");
    await setValue('[data-testid="select-visualisation-source"]', persistedSample.sourceId);
    await setValue('[data-testid="input-visualisation-event-type"]', persistedSample.eventType);
    await click('[data-testid="button-load-visualisation-data"]');
    await waitFor("visualisation data count", `Boolean(document.querySelector('.dw-chart-foot')?.innerText.match(/Imported events queried: [1-9]/))`);
    await setValue('[data-testid="select-visualisation-type"]', "distribution");
    const categoryPath = await waitFor("imported category fields", `document.querySelector('[data-testid="select-visualisation-category"]')?.options[1]?.value`);
    await setValue('[data-testid="select-visualisation-category"]', categoryPath);
    await waitFor("imported category chart", `Boolean(document.querySelector('[data-testid="category-visualisation"]'))`);
    await setValue('[data-testid="input-visualisation-name"]', "Browser smoke distribution");
    await click('[data-testid="button-save-visualisation"]');
    await waitFor("saved visualisation configuration", `Boolean(document.querySelector('[data-testid^="button-open-visualisation-"]'))`);

    await evaluate("window.location.href = '/help'; true");
    await waitFor("Help & Tutorials page", `Boolean(document.querySelector('[data-testid="page-help"]'))`);
    assert.equal(await evaluate(`document.querySelectorAll('[data-testid^="button-help-select-tutorial-"]').length`), 14);
    assert.equal(await evaluate(`document.querySelectorAll('[data-testid^="card-api-test-"]').length`), 3);
    assert.equal(await evaluate(`document.querySelectorAll('[data-testid="panel-public-api-tests"] input[type="url"]').length`), 0);
    assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="nav-help"]'))`));
    await setValue('[data-testid="input-help-search"]', "daylight-saving");
    await waitFor("searchable timezone help", `Boolean(document.querySelector('[data-testid="article-help-timezone-dst"]'))`);
    await setValue('[data-testid="input-help-search"]', "");
    await click('[data-testid="button-help-next"]');
    await waitFor("tutorial progress saved", `document.querySelector('[data-testid="text-help-progress-count"]')?.innerText === 'STEP 02 OF 42'`);
    await evaluate("window.location.reload(); true");
    await waitFor("tutorial progress resumed", `document.querySelector('[data-testid="text-help-progress-count"]')?.innerText === 'STEP 02 OF 42'`);
    const publicSourceCountBeforeConnection = await manager.db.selectFrom("data_sources")
      .select(eb => eb.fn.countAll<number>().as("total")).executeTakeFirstOrThrow().then(row => Number(row.total));
    await setValue('[data-testid="select-jsonplaceholder-endpoint"]', "posts/1/comments");
    await evaluate(`(() => {
      window.__publicDiscoveryCalls = 0;
      window.__originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, window.location.href);
        if (url.pathname !== '/api/v1/data-sources/discover') return window.__originalFetch(input, init);
        window.__publicDiscoveryCalls += 1;
        window.__publicDiscoveryRequest = JSON.parse(init.body);
        return new Response(JSON.stringify({
          sourceType: 'rest_api',
          sampledPageCount: 1,
          recordPaths: [{ path: '$', recordCount: 1, supported: true }],
          selectedRecordPath: '$',
          fields: [{ path: 'id', valueType: 'number', examples: ['1'] }],
          suggestions: [],
          structures: [],
          preview: [],
          warnings: []
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      return true;
    })()`);
    await click('[data-testid="button-test-connection-jsonplaceholder"]');
    await waitFor("fixed-endpoint connection check", `document.querySelector('[data-testid="result-api-test-jsonplaceholder"]')?.innerText.includes('Connection and bounded discovery succeeded')`);
    const connectionTestResult = await evaluate(`JSON.stringify({
      calls: window.__publicDiscoveryCalls,
      request: window.__publicDiscoveryRequest
    })`);
    const parsedConnectionTest = JSON.parse(connectionTestResult);
    assert.equal(parsedConnectionTest.calls, 1);
    assert.equal(parsedConnectionTest.request.configuration.baseUrl, "https://jsonplaceholder.typicode.com");
    assert.equal(parsedConnectionTest.request.configuration.endpointPath, "posts/1/comments");
    assert.equal(parsedConnectionTest.request.recordPath, "$");
    assert.equal(
      await manager.db.selectFrom("data_sources")
        .select(eb => eb.fn.countAll<number>().as("total")).executeTakeFirstOrThrow().then(row => Number(row.total)),
      publicSourceCountBeforeConnection,
      "a connection-only check must not create a source or import records",
    );
    await waitFor("ingestion action enabled after connection check", `!document.querySelector('[data-testid="button-run-ingestion-jsonplaceholder"]')?.disabled`);
    await evaluate(`(() => {
      const sourceId = '00000000-0000-4000-8000-000000000001';
      const recordId = '00000000-0000-4000-8000-000000000002';
      const source = {
        id: sourceId,
        sourceKey: 'browser_public_api_fixture',
        displayName: 'Browser public API fixture',
        sourceType: 'rest_api',
        description: null,
        configuration: {
          kind: 'rest_api',
          baseUrl: 'https://jsonplaceholder.typicode.com',
          credentialConfigured: false,
          endpointPath: 'posts/1/comments',
          authMode: 'none'
        },
        enabled: true,
        connectionStatus: 'connected',
        ingestionStatus: 'connected',
        lastSuccessfulSyncAt: new Date().toISOString(),
        lastErrorSummary: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      const rawRecord = { postId: 1, id: 1, name: 'Mock public comment', email: 'sample@example.test', body: 'Original API payload' };
      const summary = {
        id: recordId,
        source: { id: sourceId, sourceKey: source.sourceKey, displayName: source.displayName },
        sourceRecordId: 'comment-1',
        deduplicationKey: 'comment-1',
        ingestedAt: new Date().toISOString(),
        processingStatus: 'raw_only',
        normalizedEvent: null,
        fieldCount: 5,
        fieldNames: ['postId', 'id', 'name', 'email', 'body'],
        preview: { postId: '1', id: '1', name: 'Mock public comment', email: 'sample@example.test', body: 'Original API payload' }
      };
      const detail = { ...summary, rawRecord, missingFields: [], provenance: { connector: 'rest_api' } };
      const page = { items: [summary], total: 1, page: 1, pageSize: 100, recognition: null };
      const jsonExport = { total: 1, items: [{ ...summary, rawRecord }] };
      const csv = 'raw_record_json\\n"' + JSON.stringify(rawRecord).replaceAll('"', '""') + '"\\n';
      window.__publicMockRequests = [];
      window.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, window.location.href);
        const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const reply = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
        window.__publicMockRequests.push(method + ' ' + url.pathname);
        if (url.pathname === '/api/v1/data-sources/discover') return reply({
          sourceType: 'rest_api',
          sampledPageCount: 1,
          recordPaths: [{ path: '$', recordCount: 1, supported: true }],
          selectedRecordPath: '$',
          fields: [{ path: 'id', valueType: 'number', examples: ['1'] }],
          suggestions: [],
          structures: [],
          preview: [],
          warnings: []
        });
        if (url.pathname === '/api/v1/data-sources' && method === 'POST') return reply(source);
        if (url.pathname === '/api/v1/data-sources/' + sourceId + '/sync' && method === 'POST') return reply({
          runId: '00000000-0000-4000-8000-000000000003',
          sourceId,
          mappingVersion: null,
          status: 'completed',
          requestSucceeded: true,
          pagesCompleted: 1,
          fetched: 1,
          imported: 1,
          duplicates: 0,
          failed: 0,
          errors: [],
          errorsTruncated: false,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          resumable: false
        });
        if (url.pathname === '/api/v1/explorer/records/export') {
          return new Response(url.searchParams.get('format') === 'csv' ? csv : JSON.stringify(jsonExport), {
            status: 200,
            headers: { 'content-type': url.searchParams.get('format') === 'csv' ? 'text/csv' : 'application/json' }
          });
        }
        if (url.pathname === '/api/v1/explorer/records/' + recordId) return reply(detail);
        if (url.pathname === '/api/v1/explorer/records') return reply(page);
        return window.__originalFetch(input, init);
      };
      return true;
    })()`);
    await click('[data-testid="button-run-ingestion-jsonplaceholder"]');
    await waitFor("public API ingestion workflow", `document.querySelector('[data-testid="result-api-test-jsonplaceholder"]')?.innerText.includes('KuduNS discovery, raw ingestion, source-scoped exploration/search, JSON export, and CSV export all passed')`);
    const ingestedApiResult = await evaluate(`JSON.stringify({
      metrics: document.querySelector('[data-testid="metrics-api-test-jsonplaceholder"]')?.innerText ?? '',
      requests: window.__publicMockRequests
    })`);
    const parsedApiResult = JSON.parse(ingestedApiResult);
    assert.match(parsedApiResult.metrics, /1\s+new raw records/);
    assert.match(parsedApiResult.metrics, /1\s+records retained raw-only/);
    assert.ok(parsedApiResult.requests.includes("POST /api/v1/data-sources"));
    assert.ok(parsedApiResult.requests.some((request: string) => request.endsWith("/sync")));
    assert.ok(parsedApiResult.requests.includes("GET /api/v1/explorer/records/export"));
  },
);
