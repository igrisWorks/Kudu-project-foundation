import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { Link, useLocation, useParams } from "wouter";
import type { ApplicationUpdateInput, EventDetail, ExplorerEventQuery, ExplorerRecordQuery, ExplorerRecordSummary, NamespaceMachineSummary } from "@kudu/shared";
import { downloadExplorerEvents, downloadExplorerRecords, listAllNamespaceMachines, listExplorerEvents, listExplorerRecords, updateApplication } from "../../api";
import { discoverRawFields, formatSourceTimestamp, numericValue, parseSourceTimestamp, rawFieldValue, type RawVisualRecord } from "../raw-visualisation";
import "./namespace-dashboard.css";

type Mode = "records" | "events";
type RecordQuery = ExplorerRecordQuery & { machineId?: string; applicationId?: string; includeRawPayload: boolean };
type EventQuery = ExplorerEventQuery & { machineId?: string; applicationId?: string };
const PAGE_SIZE = 30;
const messageOf = (error: unknown) => error instanceof Error ? error.message : "The request could not be completed.";
const showTime = (value: string | null | undefined) => {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" }).format(date) + " UTC";
};
function scalar(value: unknown) {
  return value === null ? "null" : typeof value === "object" ? JSON.stringify(value) : String(value);
}
function SkeletonRows() {
  return <div className="md-skeleton" aria-busy="true" aria-label="Loading machine data" data-testid="loading-dashboard">{[0, 1, 2, 3].map(n => <i key={n} />)}</div>;
}
function Pager({ page, total, onChange }: { page: number; total: number; onChange: (page: number) => void }) {
  const max = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return <div className="md-pager" aria-label="Result pages"><span>{total.toLocaleString()} results · page {page} of {max}</span><div><button className="button" type="button" disabled={page <= 1} onClick={() => onChange(page - 1)} data-testid="button-dashboard-previous">Previous</button><button className="button" type="button" disabled={page >= max} onClick={() => onChange(page + 1)} data-testid="button-dashboard-next">Next</button></div></div>;
}

export default function MachineDashboardPage() {
  const params = useParams<{ id: string }>();
  const machineId = params.id;
  const [, setLocation] = useLocation();
  const [namespace, setNamespace] = useState<NamespaceMachineSummary[]>([]);
  const [namespaceError, setNamespaceError] = useState("");
  const [mode, setMode] = useState<Mode>("records");
  const [applicationId, setApplicationId] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [records, setRecords] = useState<ExplorerRecordSummary[]>([]);
  const [recordTotal, setRecordTotal] = useState(0);
  const [events, setEvents] = useState<EventDetail[]>([]);
  const [eventTotal, setEventTotal] = useState(0);
  const [recordPage, setRecordPage] = useState(1);
  const [eventPage, setEventPage] = useState(1);
  const [recordLoading, setRecordLoading] = useState(true);
  const [eventLoading, setEventLoading] = useState(false);
  const [recordError, setRecordError] = useState("");
  const [eventError, setEventError] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [exporting, setExporting] = useState("");
  const [expandedRecord, setExpandedRecord] = useState("");
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState({ name: "", description: "", machineAssetId: "" });
  const [editError, setEditError] = useState("");
  const [saving, setSaving] = useState(false);
  const [chartField, setChartField] = useState("");
  const [chartTime, setChartTime] = useState("");
  const [chartKind, setChartKind] = useState<"time" | "frequency">("time");

  const machine = namespace.find(item => item.machine.id === machineId) ?? null;
  const application = machine?.applications.find(item => item.application.id === applicationId)?.application ?? null;
  const sources = useMemo(() => machine?.applications
    .filter(item => !applicationId || item.application.id === applicationId)
    .flatMap(item => item.sources) ?? [], [machine, applicationId]);

  const loadNamespace = useCallback(async () => {
    setNamespaceError("");
    try {
      const result = await listAllNamespaceMachines();
      setNamespace(result);
      if (!result.some(item => item.machine.id === machineId)) setNamespaceError("This machine is not present in the namespace registry.");
    } catch (error) { setNamespaceError(messageOf(error)); }
  }, [machineId]);
  useEffect(() => { void loadNamespace(); }, [loadNamespace]);

  const currentRecordQuery: RecordQuery = {
    machineId, ...(applicationId ? { applicationId } : {}), ...(sourceId ? { sourceId } : {}),
    ...(searchDraft.trim() ? { search: searchDraft.trim() } : {}),
    ...(sourceId && chartTime && chartKind === "time" ? {
      timestampField: chartTime,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    } : {}),
    page: recordPage, pageSize: PAGE_SIZE, sortBy: "ingestedAt", sortDirection: "desc", includeRawPayload: true,
  };
  const currentEventQuery: EventQuery = {
    machineId, ...(applicationId ? { applicationId } : {}), ...(sourceId ? { sourceId } : {}),
    ...(searchDraft.trim() ? { search: searchDraft.trim() } : {}),
    ...(from ? { from } : {}), ...(to ? { to } : {}),
    page: eventPage, pageSize: PAGE_SIZE, sortBy: "occurredAt", sortDirection: "desc",
  };
  const loadRecords = useCallback(async () => {
    setRecordLoading(true); setRecordError("");
    try {
      const result = await listExplorerRecords(currentRecordQuery);
      setRecords(result.items);
      setRecordTotal(result.total);
      setExpandedRecord(current => result.items.some(record => record.id === current) ? current : "");
    } catch (error) { setRecordError(messageOf(error)); setRecords([]); setRecordTotal(0); }
    finally { setRecordLoading(false); }
  }, [machineId, applicationId, sourceId, searchDraft, recordPage, chartTime, chartKind, from, to]);
  const loadEvents = useCallback(async () => {
    setEventLoading(true); setEventError("");
    try {
      const result = await listExplorerEvents(currentEventQuery);
      setEvents(result.items); setEventTotal(result.total);
    } catch (error) { setEventError(messageOf(error)); setEvents([]); setEventTotal(0); }
    finally { setEventLoading(false); }
  }, [machineId, applicationId, sourceId, searchDraft, eventPage, from, to]);
  useEffect(() => { if (mode === "records") void loadRecords(); }, [mode, loadRecords]);
  useEffect(() => { if (mode === "events") void loadEvents(); }, [mode, loadEvents]);

  const selectedSource = sources.find(source => source.id === sourceId);
  const sourceRecords = useMemo<RawVisualRecord[]>(() => sourceId ? records
    .filter(record => record.source.id === sourceId && record.rawRecord)
    .map(record => ({
      id: record.id,
      source: record.source,
      sourceRecordId: record.sourceRecordId,
      ingestedAt: record.ingestedAt,
      processingStatus: record.processingStatus,
      rawRecord: record.rawRecord as Record<string, unknown>,
    })) : [], [records, sourceId]);
  const discoveredFields = useMemo(() => discoverRawFields(sourceRecords), [sourceRecords]);
  const numericFields = useMemo(() => discoveredFields.filter(field => (field.typeCounts.number ?? 0) > 0), [discoveredFields]);
  const categoryFields = useMemo(() => discoveredFields.filter(field =>
    (field.typeCounts.string ?? 0) + (field.typeCounts.boolean ?? 0) + (field.typeCounts.number ?? 0) > 0,
  ), [discoveredFields]);
  const timestampFields = useMemo(() => discoveredFields.filter(field =>
    field.values.some(value => parseSourceTimestamp(value, selectedSource?.sourceTimezone ?? undefined) !== null),
  ), [discoveredFields, selectedSource?.sourceTimezone]);
  useEffect(() => {
    const activeFields = chartKind === "time" ? numericFields : categoryFields;
    if (!activeFields.some(field => field.key === chartField)) setChartField(activeFields[0]?.key ?? "");
    if (!timestampFields.some(field => field.key === chartTime)) setChartTime("");
  }, [numericFields, categoryFields, timestampFields, chartField, chartTime, chartKind]);
  const chartPoints = useMemo(() => sourceRecords.map(record => {
    const timeField = timestampFields.find(field => field.key === chartTime);
    const valueField = numericFields.find(field => field.key === chartField);
    const time = timeField
      ? parseSourceTimestamp(rawFieldValue(record, timeField.path), selectedSource?.sourceTimezone ?? undefined)
      : null;
    const y = valueField ? numericValue(rawFieldValue(record, valueField.path)) : null;
    return { record, time, y };
  }).filter(point => point.time !== null && point.y !== null).sort((a, b) => (a.time ?? 0) - (b.time ?? 0)), [sourceRecords, chartField, chartTime, timestampFields, numericFields, selectedSource?.sourceTimezone]);
  const chartGeometry = useMemo(() => {
    if (!chartPoints.length) return null;
    const minX = chartPoints[0].time!, maxX = chartPoints[chartPoints.length - 1].time!;
    const vals = chartPoints.map(point => point.y as number);
    const minY = Math.min(...vals), maxY = Math.max(...vals);
    return chartPoints.map((point, index) => ({
      ...point,
      cx: 28 + (chartPoints.length < 2 || maxX === minX ? 0.5 : ((point.time ?? minX) - minX) / (maxX - minX)) * 544,
      cy: 150 - (maxY === minY ? 0.5 : ((point.y as number) - minY) / (maxY - minY)) * 116,
      index,
    }));
  }, [chartPoints]);
  const chartPolyline = chartGeometry?.map(point => `${point.cx},${point.cy}`).join(" ") ?? "";
  const categoryCounts = useMemo(() => {
    const field = categoryFields.find(item => item.key === chartField);
    if (!field) return [];
    const counts = new Map<string, number>();
    for (const record of sourceRecords) {
      const value = rawFieldValue(record, field.path);
      if (value === null || value === undefined || typeof value === "object") continue;
      const label = String(value);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 15);
  }, [categoryFields, chartField, sourceRecords]);

  const selectApplication = (value: string) => { setApplicationId(value); setSourceId(""); setRecordPage(1); setEventPage(1); };
  const selectSource = (value: string) => { setSourceId(value); setChartTime(""); setRecordPage(1); setEventPage(1); };
  const exportCurrent = async (format: "json" | "csv" | "xlsx") => {
    setExporting(format); setRecordError(""); setEventError("");
    try {
      if (mode === "records") await downloadExplorerRecords(format, currentRecordQuery);
      else await downloadExplorerEvents(format, currentEventQuery);
    } catch (error) {
      if (mode === "records") setRecordError(messageOf(error)); else setEventError(messageOf(error));
    } finally { setExporting(""); }
  };
  const openEdit = () => {
    if (!application || !machine) return;
    setEditForm({ name: application.name, description: application.description ?? "", machineAssetId: machine.machine.id });
    setEditError(""); setEditOpen(true);
  };
  const submitEdit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!application) return;
    setSaving(true); setEditError("");
    try {
      const input: ApplicationUpdateInput = { name: editForm.name, description: editForm.description, machineAssetId: editForm.machineAssetId };
      await updateApplication(application.id, input);
      setEditOpen(false);
      if (editForm.machineAssetId !== machine?.machine.id) {
        setLocation(`/machines/${encodeURIComponent(editForm.machineAssetId)}/dashboard`);
      } else {
        await loadNamespace();
      }
    } catch (error) { setEditError(messageOf(error)); }
    finally { setSaving(false); }
  };

  return <main className="page-main md-page">
    <div className="md-topline"><Link href="/namespace" className="md-back-link" data-testid="link-dashboard-namespace">← Namespace</Link><span className="md-context-label">MACHINE OPERATIONS / UNIFIED VIEW</span></div>
    {namespaceError ? <section className="md-state md-error-state" role="alert" data-testid="error-dashboard-namespace"><span className="ns-overline">MACHINE CONTEXT</span><h1>Dashboard unavailable</h1><p>{namespaceError}</p><button type="button" className="button" onClick={() => void loadNamespace()} data-testid="button-retry-dashboard-namespace">Retry</button></section> : !machine ? <section className="md-state" aria-busy="true" data-testid="loading-dashboard-machine"><span className="ns-overline">MACHINE CONTEXT</span><h1>Loading machine record…</h1><div className="md-state-line" /></section> : <>
      <header className="md-machine-head">
        <div className="md-machine-title"><div className="eyebrow"><span className="eyebrow-line" />MACHINE / {machine.machine.assetKey}</div><h1 data-testid="text-dashboard-machine-name">{machine.machine.name}</h1><p>{machine.machine.description || "Machine-level view across registered applications and their attributed sources."}</p></div>
        <label className="md-machine-picker"><span>Machine</span><select value={machineId} onChange={event => setLocation(`/machines/${encodeURIComponent(event.target.value)}/dashboard`)} data-testid="select-dashboard-machine">{namespace.map(item => <option key={item.machine.id} value={item.machine.id}>{item.machine.name} · {item.machine.assetKey}</option>)}</select></label>
      </header>
      <section className="md-metrics" aria-label="Machine summary" data-testid="dashboard-machine-summary">
        <div className="md-metric md-metric-primary"><span>RAW RECORDS</span><strong>{machine.rawRecordCount.toLocaleString()}</strong><small>Original source payloads</small></div>
        <div className="md-metric"><span>NORMALIZED EVENTS</span><strong>{machine.normalizedEventCount.toLocaleString()}</strong><small>Mapped event records</small></div>
        <div className="md-metric"><span>APPLICATIONS</span><strong>{machine.applicationCount}</strong><small>{machine.sourceCount} attributed sources</small></div>
        <div className="md-metric md-metric-sync"><span>LAST SUCCESSFUL SYNC</span><strong>{showTime(machine.latestSuccessfulSyncAt)}</strong><small>Across registered sources</small></div>
      </section>
      <section className="md-provenance-note"><span className="md-note-index">!</span><p><strong>Source values stay separate.</strong> Records, events, and charts retain their source attribution. No same-named fields or units are combined across sources.</p><span className="md-note-tail">PROVENANCE FIRST</span></section>
      <div className="md-workspace">
        <section className="md-explorer" aria-labelledby="md-data-title">
          <div className="md-section-heading"><div><span className="ns-overline">02 / MACHINE DATA</span><h2 id="md-data-title">Records &amp; events</h2></div><div className="md-export-group" aria-label="Export current view">
            {(["json", "csv", "xlsx"] as const).map(format => <button type="button" key={format} className="md-export-button" disabled={Boolean(exporting)} onClick={() => void exportCurrent(format)} data-testid={`button-dashboard-export-${format}`}>{exporting === format ? "Working…" : format.toUpperCase()}</button>)}
          </div></div>
          <div className="md-mode-switch" role="group" aria-label="Choose data type"><button type="button" aria-pressed={mode === "records"} className={mode === "records" ? "active" : ""} onClick={() => setMode("records")} data-testid="button-dashboard-records">Source records</button><button type="button" aria-pressed={mode === "events"} className={mode === "events" ? "active" : ""} onClick={() => setMode("events")} data-testid="button-dashboard-events">Normalized events</button></div>
          <div className="md-filters">
            <label className="md-search-field">Search records and events<input type="search" value={searchDraft} onChange={event => { setSearchDraft(event.target.value); setRecordPage(1); setEventPage(1); }} placeholder="Source record, event type or payload" data-testid="input-dashboard-search" /></label>
            <label>Application<select value={applicationId} onChange={event => selectApplication(event.target.value)} data-testid="select-dashboard-application"><option value="">All applications</option>{machine.applications.map(item => <option key={item.application.id} value={item.application.id}>{item.application.name} · {item.application.applicationKey}</option>)}</select></label>
            <label>Source<select value={sourceId} onChange={event => selectSource(event.target.value)} data-testid="select-dashboard-source"><option value="">All sources</option>{sources.map(source => <option key={source.id} value={source.id}>{source.displayName} · {source.sourceKey}</option>)}</select></label>
             {mode === "events" && <><label>Occurred from · UTC<input type="datetime-local" value={from} onChange={event => { setFrom(event.target.value); setEventPage(1); }} data-testid="input-dashboard-from" /></label><label>Occurred to · UTC<input type="datetime-local" value={to} onChange={event => { setTo(event.target.value); setEventPage(1); }} data-testid="input-dashboard-to" /></label></>}
             {mode === "records" && sourceId && chartKind === "time" && chartTime && <><label>Source time from<input type="datetime-local" value={from} onChange={event => { setFrom(event.target.value); setRecordPage(1); }} data-testid="input-dashboard-record-from" /></label><label>Source time to<input type="datetime-local" value={to} onChange={event => { setTo(event.target.value); setRecordPage(1); }} data-testid="input-dashboard-record-to" /></label></>}
          </div>
           <p className="md-filter-context" data-testid="text-dashboard-filter-context">Scope: {application?.name ?? "all applications"} / {sources.find(source => source.id === sourceId)?.displayName ?? "all sources"}{mode === "records" ? ` · raw payload requested${sourceId && chartTime && chartKind === "time" ? ` · selected original timestamp uses ${selectedSource?.sourceTimezone ?? "explicit offsets only"}` : ""}` : " · time filters apply to event occurrence"}.</p>
          {mode === "records" ? <div className="md-results">
            {recordError && <div className="ns-alert" role="alert" data-testid="error-dashboard-records"><div><strong>Source records could not be loaded</strong><p>{recordError}</p></div><button className="button" type="button" onClick={() => void loadRecords()} data-testid="button-retry-dashboard-records">Retry</button></div>}
            {recordLoading ? <SkeletonRows /> : recordError ? null : records.length === 0 ? <div className="md-empty" data-testid="empty-dashboard-records"><span className="ns-empty-mark">RAW / 0</span><h3>No source records in this scope</h3><p>Records without normalized event mappings remain visible here when returned by the record query.</p></div> : <div className="md-record-list">
              {records.map(record => <article className="md-record" key={record.id} data-testid={`row-dashboard-record-${record.id}`}>
                <button type="button" className="md-record-summary" aria-expanded={expandedRecord === record.id} onClick={() => setExpandedRecord(current => current === record.id ? "" : record.id)} data-testid={`button-expand-record-${record.id}`}>
                  <span className="md-record-status" data-status={record.processingStatus}>{record.processingStatus.replaceAll("_", " ")}</span><span className="md-record-main"><code>{record.source.sourceKey} · {record.sourceRecordId ?? record.id}</code><strong>{record.source.displayName}</strong></span><span className="md-record-date">{showTime(record.ingestedAt)}</span><span className="md-record-arrow" aria-hidden="true">{expandedRecord === record.id ? "−" : "+"}</span>
                </button>
                <div className="md-record-meta"><span>{record.fieldCount} fields</span><span>{record.normalizedEvent ? `Mapped · ${record.normalizedEvent.eventType}` : "No normalized event mapping"}</span></div>
                {expandedRecord === record.id && <div className="md-record-payload"><div className="md-payload-heading"><span>RAW SOURCE PAYLOAD</span><code>{record.source.displayName} / {record.source.sourceKey}</code></div><pre data-testid={`payload-dashboard-record-${record.id}`}>{JSON.stringify(record.rawRecord ?? record.preview, null, 2)}</pre></div>}
              </article>)}
              <Pager page={recordPage} total={recordTotal} onChange={setRecordPage} />
            </div>}
          </div> : <div className="md-results">
            {eventError && <div className="ns-alert" role="alert" data-testid="error-dashboard-events"><div><strong>Normalized events could not be loaded</strong><p>{eventError}</p></div><button className="button" type="button" onClick={() => void loadEvents()} data-testid="button-retry-dashboard-events">Retry</button></div>}
            {eventLoading ? <SkeletonRows /> : eventError ? null : events.length === 0 ? <div className="md-empty" data-testid="empty-dashboard-events"><span className="ns-empty-mark">EVENT / 0</span><h3>No normalized events in this scope</h3><p>Raw-only records are available in Source records and are not hidden by missing event mappings.</p></div> : <div className="md-event-list">
              {events.map(event => <article className="md-event" key={event.id} data-testid={`row-dashboard-event-${event.id}`}>
                <div className="md-event-time"><time>{showTime(event.occurredAt)}</time><span>OCCURRED · UTC</span></div>
                <div className="md-event-copy"><strong>{event.eventType}</strong><span>{event.source.displayName} <code>{event.source.sourceKey}</code></span><small>Source record · {event.sourceRecordId ?? "Not provided"}</small></div>
                <details className="md-event-details"><summary data-testid={`button-expand-event-${event.id}`}>Payload</summary><pre>{JSON.stringify(event.payload, null, 2)}</pre></details>
              </article>)}
              <Pager page={eventPage} total={eventTotal} onChange={setEventPage} />
            </div>}
          </div>}
        </section>

        <aside className="md-side-column">
          <section className="md-chart-panel" aria-labelledby="md-chart-title">
            <div className="md-chart-head"><span className="ns-overline">03 / SOURCE VISUALISATION</span><h2 id="md-chart-title">Raw source values</h2><p>One source, one observed payload path. No unit conversion, event mapping, or cross-source aggregation.</p></div>
            {!sourceId ? <div className="md-chart-prompt" data-testid="chart-source-required"><span>SELECT SOURCE</span><p>Choose a source in the filters to inspect numeric values from its returned raw records.</p></div> : <>
              <div className="md-chart-selectors">
                <label>View<select value={chartKind} onChange={event => setChartKind(event.target.value as "time" | "frequency")} data-testid="select-chart-kind"><option value="time">Time series</option><option value="frequency">Category / state frequency</option></select></label>
                <label>Payload field<select value={chartField} onChange={event => setChartField(event.target.value)} data-testid="select-chart-field"><option value="">Choose an observed field</option>{(chartKind === "time" ? numericFields : categoryFields).map(field => <option value={field.key} key={field.key}>{field.label}</option>)}</select></label>
                {chartKind === "time" && <label>Original timestamp field<select value={chartTime} onChange={event => { setChartTime(event.target.value); setRecordPage(1); }} data-testid="select-chart-timestamp"><option value="">Choose a source timestamp</option>{timestampFields.map(field => <option value={field.key} key={field.key}>{field.label}</option>)}</select></label>}
              </div>
              <div className="md-chart-attribution"><span>Source</span><strong>{selectedSource?.displayName}</strong><code>{selectedSource?.sourceKey} / {chartField ? discoveredFields.find(field => field.key === chartField)?.label : "No field selected"}</code></div>
              {chartKind === "time" ? chartGeometry?.length && chartTime ? <div className="md-chart-wrap" role="img" aria-label={`${chartGeometry.length} values of ${chartField} from ${selectedSource?.displayName}`} data-testid="chart-record-trend">
                <svg viewBox="0 0 600 190" preserveAspectRatio="none" aria-hidden="true"><path className="md-chart-grid" d="M28 34H572M28 92H572M28 150H572" /><polyline className="md-chart-line" points={chartPolyline} />{chartGeometry.map(point => <circle key={point.record.id} cx={point.cx} cy={point.cy} r="3.5"><title>{formatSourceTimestamp(point.time!, selectedSource?.sourceTimezone ?? undefined)} · {scalar(point.y)}</title></circle>)}</svg>
                <div className="md-chart-axis"><span>{formatSourceTimestamp(chartGeometry[0].time!, selectedSource?.sourceTimezone ?? undefined)}</span><span>{formatSourceTimestamp(chartGeometry[chartGeometry.length - 1].time!, selectedSource?.sourceTimezone ?? undefined)}</span></div>
                <div className="md-chart-range"><span>{Math.min(...chartGeometry.map(point => point.y as number))}</span><strong>{chartGeometry.length} returned values</strong><span>{Math.max(...chartGeometry.map(point => point.y as number))}</span></div>
              </div> : <div className="md-chart-empty" data-testid="empty-chart-records"><span>NO PLOTTABLE VALUES</span><p>{!chartTime ? "Choose an original timestamp field. Ingestion time is never used as an occurrence time." : numericFields.length ? "Choose an observed numeric field with usable values in the returned records." : "The selected source returned no numeric raw fields on this page. No inferred measurements are shown."}</p></div>
                : categoryCounts.length ? <div className="md-frequency-list" data-testid="chart-category-frequency">{categoryCounts.map(([label, count]) => <div className="md-frequency-row" key={label}><span title={label}>{label}</span><i><b style={{ width: `${Math.max(3, count / Math.max(...categoryCounts.map(([, value]) => value)) * 100)}%` }} /></i><strong>{count}</strong></div>)}</div> : <div className="md-chart-empty" data-testid="empty-chart-frequency"><span>NO CATEGORY COUNTS</span><p>Select a string, Boolean, or numeric field with observed values.</p></div>}
              <p className="md-chart-footnote">Charts use only the current page of raw records. Time series use the selected original timestamp field and source timezone; invalid or DST-ambiguous local times are excluded. Values are not assigned units.</p>
            </>}
          </section>
          <section className="md-application-panel" aria-labelledby="md-app-title">
            <div className="md-app-panel-head"><div><span className="ns-overline">04 / APPLICATION CONTEXT</span><h2 id="md-app-title">{application?.name ?? "Applications"}</h2></div>{application && <button type="button" className="md-edit-button" onClick={openEdit} data-testid="button-edit-dashboard-application">Edit</button>}</div>
            {application ? <><code className="md-app-key">{application.applicationKey}</code><p>{application.description || "No application description recorded."}</p><div className="md-app-source-count">{sources.length} sources in current application</div></> : <><p>Select an application to see its source context.</p>{machine.applications.map(item => <button className="md-app-choice" type="button" key={item.application.id} onClick={() => selectApplication(item.application.id)} data-testid={`button-choose-application-${item.application.id}`}><span><strong>{item.application.name}</strong><code>{item.application.applicationKey}</code></span><b>{item.sources.length}</b></button>)}</>}
            <Link className="md-all-sources-link" href="/data-sources" data-testid="link-dashboard-data-sources">Manage registered sources <span aria-hidden="true">→</span></Link>
          </section>
        </aside>
      </div>
    </>}
    {editOpen && application && <div className="ns-modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !saving) setEditOpen(false); }}>
      <section className="ns-modal" role="dialog" aria-modal="true" aria-labelledby="md-edit-title" data-testid="dialog-edit-application">
        <div className="ns-modal-heading"><div><span className="ns-overline">APPLICATION / UPDATE</span><h2 id="md-edit-title">Edit application</h2></div><button type="button" className="ns-icon-button" aria-label="Close dialog" onClick={() => setEditOpen(false)} disabled={saving} data-testid="button-close-edit-application">×</button></div>
        {editError && <div role="alert" className="ns-alert" data-testid="error-edit-application"><p>{editError}</p></div>}
        <form className="ns-form" onSubmit={event => void submitEdit(event)}>
          <label>Application name<input required maxLength={160} value={editForm.name} onChange={event => setEditForm({ ...editForm, name: event.target.value })} data-testid="input-edit-application-name" /></label>
          <label>Description<textarea maxLength={2000} value={editForm.description} onChange={event => setEditForm({ ...editForm, description: event.target.value })} data-testid="input-edit-application-description" /></label>
          <label>Machine association<select value={editForm.machineAssetId} onChange={event => setEditForm({ ...editForm, machineAssetId: event.target.value })} data-testid="select-edit-application-machine">{namespace.map(item => <option key={item.machine.id} value={item.machine.id}>{item.machine.name} · {item.machine.assetKey}</option>)}</select></label>
          <div className="ns-form-actions"><button type="button" className="button" onClick={() => setEditOpen(false)} disabled={saving} data-testid="button-cancel-edit-application">Cancel</button><button type="submit" className="button button-primary" disabled={saving} data-testid="button-submit-edit-application">{saving ? "Saving…" : "Save changes"}</button></div>
        </form>
      </section>
    </div>}
  </main>;
}
