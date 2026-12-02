import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { Link } from "wouter";
import type { AssetCreateInput, AssetDetail, ApplicationCreateInput, ApplicationRecord, NamespaceMachineSummary } from "@kudu/shared";
import { createApplication, createAsset, listAllNamespaceMachines } from "../../api";
import "./namespace-dashboard.css";

const formatDate = (value: string | null | undefined) => {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
};
const errorText = (error: unknown) => error instanceof Error ? error.message : "The request could not be completed.";

function SkeletonList() {
  return <div className="ns-skeleton-list" aria-label="Loading machine namespace" aria-busy="true" data-testid="loading-namespace">
    {[0, 1, 2].map(item => <div className="ns-skeleton-row" key={item}><i /><span /><b /></div>)}
  </div>;
}

export default function NamespacePage() {
  const [items, setItems] = useState<NamespaceMachineSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [filter, setFilter] = useState("");
  const [dialog, setDialog] = useState<"machine" | "application" | "">("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [machineForm, setMachineForm] = useState({ assetKey: "", name: "", description: "" });
  const [appForm, setAppForm] = useState({ machineAssetId: "", applicationKey: "", name: "", description: "" });

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const response = await listAllNamespaceMachines();
      setItems(response);
      setSelectedId(current => response.some(row => row.machine.id === current) ? current : response[0]?.machine.id ?? "");
    } catch (error) {
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const visibleItems = useMemo(() => {
    const needle = filter.trim().toLocaleLowerCase();
    if (!needle) return items;
    return items.filter(({ machine, applications }) =>
      [machine.name, machine.assetKey, machine.description ?? "", ...applications.flatMap(({ application, sources }) =>
        [application.name, application.applicationKey, ...sources.flatMap(source => [source.displayName, source.sourceKey])])].some(value => value.toLocaleLowerCase().includes(needle)));
  }, [filter, items]);
  const selected = items.find(item => item.machine.id === selectedId) ?? null;

  const submitMachine = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true); setSaveError("");
    try {
      const input: AssetCreateInput = { ...machineForm, assetType: "machine" };
      const created: AssetDetail = await createAsset(input);
      setDialog("");
      setMachineForm({ assetKey: "", name: "", description: "" });
      await load();
      setSelectedId(created.id);
    } catch (error) { setSaveError(errorText(error)); }
    finally { setSaving(false); }
  };
  const submitApplication = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true); setSaveError("");
    try {
      const input: ApplicationCreateInput = { ...appForm };
      const created: ApplicationRecord = await createApplication(input);
      setDialog("");
      setAppForm({ machineAssetId: "", applicationKey: "", name: "", description: "" });
      await load();
      setSelectedId(created.machineAssetId);
    } catch (error) { setSaveError(errorText(error)); }
    finally { setSaving(false); }
  };
  const openApplicationForm = () => {
    setAppForm(current => ({ ...current, machineAssetId: selectedId || items[0]?.machine.id || "" }));
    setSaveError("");
    setDialog("application");
  };
  const openMachineForm = () => { setSaveError(""); setDialog("machine"); };

  return <main className="page-main ns-page">
    <div className="ns-masthead">
      <div>
        <div className="eyebrow"><span className="eyebrow-line" />MACHINE CONTEXT / NAMESPACE</div>
        <h1>One machine. Every source.</h1>
        <p>Trace applications and records to the systems that produced them. Nothing is merged by assumption.</p>
      </div>
      <button type="button" className="button button-primary" onClick={openMachineForm} data-testid="button-create-machine">Add machine <span aria-hidden="true">+</span></button>
    </div>
    <div className="ns-summary-strip" aria-label="Namespace totals" data-testid="namespace-summary">
      <div><span>Machines</span><strong>{loading ? "—" : items.length}</strong></div>
      <div><span>Applications</span><strong>{loading ? "—" : items.reduce((sum, item) => sum + item.applicationCount, 0)}</strong></div>
      <div><span>Connected sources</span><strong>{loading ? "—" : items.reduce((sum, item) => sum + item.sourceCount, 0)}</strong></div>
      <div className="ns-summary-note"><span>TRACEABILITY RULE</span><p>Values remain attributed to their application and source.</p></div>
    </div>
    <div className="ns-browser">
      <section className="ns-machine-column" aria-labelledby="ns-machine-heading">
        <div className="ns-section-head">
          <div><span className="ns-overline">01 / REGISTER</span><h2 id="ns-machine-heading">Machines</h2></div>
          <button type="button" className="ns-icon-button" aria-label="Reload machine namespace" onClick={() => void load()} disabled={loading} data-testid="button-refresh-namespace">↻</button>
        </div>
        <label className="ns-search-label" htmlFor="ns-search">Filter namespace</label>
        <input id="ns-search" type="search" placeholder="Machine, application or source" value={filter} onChange={event => setFilter(event.target.value)} data-testid="input-namespace-search" />
        {loadError && <div className="ns-alert" role="alert" data-testid="error-namespace"><div><strong>Namespace unavailable</strong><p>{loadError}</p></div><button className="button" type="button" onClick={() => void load()} data-testid="button-retry-namespace">Retry</button></div>}
        {loading ? <SkeletonList /> : loadError ? null : visibleItems.length === 0 ? <div className="ns-empty" data-testid="empty-namespace">
          <span className="ns-empty-mark">M / 0</span><h3>{items.length ? "No matching machines" : "No machines registered"}</h3>
          <p>{items.length ? "Try another key, application name, or source." : "Create a machine to establish a traceable namespace. No sample records are shown."}</p>
          {!items.length && <button className="button button-primary" type="button" onClick={openMachineForm} data-testid="button-create-first-machine">Create first machine</button>}
        </div> : <div className="ns-machine-list">
          {visibleItems.map((entry, index) => <button className={`ns-machine-card ${selectedId === entry.machine.id ? "is-selected" : ""}`} type="button" key={entry.machine.id} onClick={() => setSelectedId(entry.machine.id)} aria-pressed={selectedId === entry.machine.id} data-testid={`button-select-machine-${entry.machine.id}`}>
            <span className="ns-card-index">{String(index + 1).padStart(2, "0")}</span>
            <span className="ns-card-copy"><code>{entry.machine.assetKey}</code><strong>{entry.machine.name}</strong><small>{entry.applicationCount} applications <i>·</i> {entry.sourceCount} sources</small></span>
            <span className="ns-card-arrow" aria-hidden="true">↗</span>
          </button>)}
        </div>}
      </section>
      <section className="ns-inspector" aria-label={selected ? `Details for ${selected.machine.name}` : "Machine namespace details"}>
        {selected ? <>
          <div className="ns-inspector-top">
            <div className="ns-overline">SELECTED MACHINE <span className="ns-live-marker"><i /> REGISTERED</span></div>
            <h2 data-testid="text-selected-machine">{selected.machine.name}</h2>
            <code>{selected.machine.assetKey}</code>
            {selected.machine.description && <p>{selected.machine.description}</p>}
            <div className="ns-inspector-actions">
              <Link className="button button-primary" href={`/machines/${encodeURIComponent(selected.machine.id)}/dashboard`} data-testid={`link-machine-dashboard-${selected.machine.id}`}>Open machine dashboard <span aria-hidden="true">→</span></Link>
              <button className="button" type="button" onClick={openApplicationForm} data-testid="button-create-application">Add application</button>
            </div>
          </div>
          <div className="ns-facts">
            <div><span>Raw records</span><strong>{selected.rawRecordCount.toLocaleString()}</strong></div>
            <div><span>Normalized events</span><strong>{selected.normalizedEventCount.toLocaleString()}</strong></div>
            <div><span>Last successful sync</span><strong>{formatDate(selected.latestSuccessfulSyncAt)}</strong></div>
          </div>
          <div className="ns-tree-heading"><span className="ns-overline">APPLICATION / SOURCE LINEAGE</span><span>{selected.applications.length} entries</span></div>
          {selected.applications.length ? <div className="ns-lineage">
            {selected.applications.map(({ application, sources }) => <article className="ns-application" key={application.id} data-testid={`application-lineage-${application.id}`}>
              <div className="ns-app-heading"><div><code>{application.applicationKey}</code><h3>{application.name}</h3></div><span className="ns-source-count">{sources.length} {sources.length === 1 ? "source" : "sources"}</span></div>
              {application.description && <p className="ns-app-description">{application.description}</p>}
              {sources.length ? <div className="ns-source-list">{sources.map(source => <div className="ns-source-row" key={source.id} data-testid={`source-lineage-${source.id}`}>
                <span className={`ns-source-state ${source.enabled ? "enabled" : "disabled"}`} aria-label={source.enabled ? "Enabled" : "Disabled"} />
                <span className="ns-source-details"><strong>{source.displayName}</strong><code>{source.sourceKey} / {source.sourceType.replaceAll("_", " ")}</code></span>
                <span className="ns-source-status">{source.connectionStatus.replaceAll("_", " ")}<small>{source.rawRecordCount.toLocaleString()} raw · {source.normalizedEventCount.toLocaleString()} events</small></span>
              </div>)}</div> : <p className="ns-no-sources">No sources assigned to this application.</p>}
            </article>)}
          </div> : <div className="ns-empty-inline"><p>No applications are registered for this machine yet.</p><button type="button" className="button" onClick={openApplicationForm} data-testid="button-add-first-application">Add an application</button></div>}
        </> : <div className="ns-inspector-empty"><span className="ns-empty-mark">→</span><h2>Select a machine</h2><p>Choose a registered machine to inspect its application and source lineage.</p></div>}
      </section>
    </div>

    {dialog && <div className="ns-modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !saving) setDialog(""); }}>
      <section className="ns-modal" role="dialog" aria-modal="true" aria-labelledby="ns-dialog-title" data-testid={`dialog-create-${dialog}`}>
        <div className="ns-modal-heading"><div><span className="ns-overline">NAMESPACE / NEW ENTRY</span><h2 id="ns-dialog-title">{dialog === "machine" ? "Register a machine" : "Add an application"}</h2></div><button type="button" className="ns-icon-button" aria-label="Close dialog" disabled={saving} onClick={() => setDialog("")} data-testid="button-close-create-dialog">×</button></div>
        {saveError && <div className="ns-alert" role="alert" data-testid="error-create-namespace"><div><strong>Could not save entry</strong><p>{saveError}</p></div></div>}
        {dialog === "machine" ? <form onSubmit={event => void submitMachine(event)} className="ns-form">
          <label>Machine key<input required maxLength={120} value={machineForm.assetKey} onChange={event => setMachineForm({ ...machineForm, assetKey: event.target.value })} placeholder="Unique registry key" data-testid="input-machine-key" /></label>
          <label>Machine name<input required maxLength={180} value={machineForm.name} onChange={event => setMachineForm({ ...machineForm, name: event.target.value })} placeholder="Name used by operators" data-testid="input-machine-name" /></label>
          <label>Description <span className="ns-optional">OPTIONAL</span><textarea maxLength={2000} value={machineForm.description} onChange={event => setMachineForm({ ...machineForm, description: event.target.value })} data-testid="input-machine-description" /></label>
          <div className="ns-form-actions"><button type="button" className="button" onClick={() => setDialog("")} disabled={saving} data-testid="button-cancel-machine">Cancel</button><button type="submit" className="button button-primary" disabled={saving} data-testid="button-submit-machine">{saving ? "Registering…" : "Register machine"}</button></div>
        </form> : <form onSubmit={event => void submitApplication(event)} className="ns-form">
          <label>Machine<select required value={appForm.machineAssetId} onChange={event => setAppForm({ ...appForm, machineAssetId: event.target.value })} data-testid="select-application-machine"><option value="">Choose machine</option>{items.map(item => <option key={item.machine.id} value={item.machine.id}>{item.machine.name} · {item.machine.assetKey}</option>)}</select></label>
          <label>Application key<input required maxLength={120} value={appForm.applicationKey} onChange={event => setAppForm({ ...appForm, applicationKey: event.target.value })} placeholder="Unique within this machine" data-testid="input-application-key" /></label>
          <label>Application name<input required maxLength={180} value={appForm.name} onChange={event => setAppForm({ ...appForm, name: event.target.value })} data-testid="input-application-name" /></label>
          <label>Description <span className="ns-optional">OPTIONAL</span><textarea maxLength={2000} value={appForm.description} onChange={event => setAppForm({ ...appForm, description: event.target.value })} data-testid="input-application-description" /></label>
          <div className="ns-form-actions"><button type="button" className="button" onClick={() => setDialog("")} disabled={saving} data-testid="button-cancel-application">Cancel</button><button type="submit" className="button button-primary" disabled={saving || !items.length} data-testid="button-submit-application">{saving ? "Adding…" : "Add application"}</button></div>
        </form>}
      </section>
    </div>}
  </main>;
}
