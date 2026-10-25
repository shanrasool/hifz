import { useEffect, useState } from "react";
import type { DelegationPolicy, ModelsInfo, ModelTask, PermissionMode } from "../types";
import { HttpError } from "../api/client";
import { useStore } from "../store";
import { AGENT_IDS } from "../ui";

const TASKS: { task: ModelTask; label: string; hint: string }[] = [
  { task: "search", label: "Search / ask", hint: "agent loop behind ⌘K ask" },
  { task: "capture", label: "Capture", hint: "extracts inbox candidates from transcripts" },
  { task: "embed", label: "Embed", hint: "vectors for hybrid search" },
];
const MODES: PermissionMode[] = ["default", "plan", "accept-edits", "auto"];

export function Settings({ onShowKeys }: { onShowKeys: () => void }) {
  const { api, fail, toast, health, connected } = useStore();
  const [models, setModels] = useState<ModelsInfo | null>(null);
  const [pol, setPol] = useState<DelegationPolicy | null>(null);
  const [polErr, setPolErr] = useState("");

  useEffect(() => {
    api.models().then(setModels).catch(fail);
    api.delegation().then(setPol).catch((e) => setPolErr(e instanceof HttpError && e.status === 404 ? "This daemon has no delegation endpoint yet — edit [delegation] in $HIFZ_HOME/config.toml." : String(e instanceof Error ? e.message : e)));
  }, [api, fail]);

  const choose = (task: ModelTask, value: string) => {
    const [provider, ...rest] = value.split("\u0000");
    const choice = { provider, model: rest.join("") };
    api.setModel(task, choice).then((c) => { setModels((m) => (m ? { ...m, tasks: { ...m.tasks, [task]: c } } : m)); toast(`${task} → ${c.provider}/${c.model}`); }).catch(fail);
  };
  const savePol = (p: DelegationPolicy) => { setPol(p); api.setDelegation(p).then(() => toast("delegation policy saved")).catch(fail); };

  return (
    <div className="page">
      <div className="row mono" style={{ font: "600 12px var(--mono)" }}><span>SETTINGS</span><span className="grow" /><button className="btn" onClick={onShowKeys}>Keyboard shortcuts <span className="muted">?</span></button></div>
      <div className="settings-grid">
        <section className="panel">
          <div className="panel-head"><span>MODELS</span><span className="sub">per task · from /v1/models</span></div>
          <div className="inner">
            {!models ? <div className="muted">loading…</div> : TASKS.map(({ task, label, hint }) => {
              const cur = models.tasks[task];
              return (
                <label key={task} className="col" style={{ gap: 4 }}>
                  <span className="row"><span className="label">{label}</span><span className="dim mono" style={{ fontSize: 11 }}>{hint}</span></span>
                  <select className="field" value={`${cur.provider}\u0000${cur.model}`} onChange={(e) => choose(task, e.target.value)}>
                    {models.providers.map((p) => (
                      <optgroup key={p.id} label={`${p.label}${p.available ? "" : " — unavailable"}`}>
                        {p.models.map((m) => <option key={m.id} value={`${p.id}\u0000${m.id}`} disabled={!p.available}>{m.label}{m.local ? " · local" : ""}</option>)}
                      </optgroup>
                    ))}
                    {!models.providers.some((p) => p.id === cur.provider && p.models.some((m) => m.id === cur.model)) && <option value={`${cur.provider}\u0000${cur.model}`}>{cur.provider}/{cur.model}</option>}
                  </select>
                </label>
              );
            })}
            {models && models.providers.filter((p) => !p.available).map((p) => <div key={p.id} className="mono danger" style={{ fontSize: 11 }}>{p.label}: {p.error ?? "unavailable"}</div>)}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head"><span>DELEGATION</span><span className="sub">agents launching agents</span></div>
          <div className="inner">
            {polErr && <div className="muted mono" style={{ fontSize: 12 }}>{polErr}</div>}
            {pol && <>
              <div className="row">
                <label className="col grow" style={{ gap: 4 }}><span className="label">max depth</span>
                  <input className="field" type="number" min={0} max={5} value={pol.maxDepth} onChange={(e) => savePol({ ...pol, maxDepth: Math.max(0, Math.min(5, Number(e.target.value) || 0)) })} /></label>
                <label className="col grow" style={{ gap: 4 }}><span className="label">default mode</span>
                  <select className="field" value={pol.defaultMode} onChange={(e) => savePol({ ...pol, defaultMode: e.target.value as PermissionMode })}>{MODES.map((m) => <option key={m}>{m}</option>)}</select></label>
              </div>
              <label className="row" style={{ fontSize: 12 }}>
                <input type="checkbox" checked={pol.autoRequiresApproval} disabled />
                <span>auto mode always needs approval in the app</span>
                <span className="dim mono" style={{ fontSize: 11 }}>change in config.toml</span>
                {!pol.autoRequiresApproval && <span className="danger mono" style={{ fontSize: 11 }}>unsafe</span>}
              </label>
              <div className="col" style={{ gap: 6 }}>
                <span className="label">pre-approved pairs</span>
                {pol.allow.length === 0 && <span className="dim mono" style={{ fontSize: 11 }}>none — every non-default launch asks</span>}
                {pol.allow.map((a, i) => (
                  <div key={i} className="row mono" style={{ fontSize: 12 }}>
                    <span>{a.from}</span><span className="muted">→</span><span>{a.to}</span><span className="muted">· {a.mode}{a.sameProject ? " · same project" : ""}</span><span className="grow" />
                    <button className="btn danger" onClick={() => savePol({ ...pol, allow: pol.allow.filter((_, j) => j !== i) })}>remove</button>
                  </div>
                ))}
                <AddPair onAdd={(p) => savePol({ ...pol, allow: [...pol.allow, p] })} />
              </div>
            </>}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head"><span>DAEMON</span></div>
          <div className="inner kv">
            <span>mode</span><span className={api.mode === "mock" ? "danger" : "accent"}>{api.mode === "mock" ? "mock data (daemon unreachable)" : "live"}</span>
            <span>events</span><span>{connected ? "connected" : "disconnected"}</span>
            <span>version</span><span>{health?.version ?? "—"}</span>
            <span>uptime</span><span>{health ? `${Math.round(health.uptimeMs / 60000)}m` : "—"}</span>
            <span>index</span><span>{health ? `${health.counts.memories} memories · ${health.counts.docs} docs · ${health.counts.chunks} chunks` : "—"}</span>
          </div>
        </section>
      </div>
    </div>
  );
}

function AddPair({ onAdd }: { onAdd: (p: DelegationPolicy["allow"][number]) => void }) {
  const [p, setP] = useState({ from: "claude", to: "codex", mode: "accept-edits" as PermissionMode, sameProject: true });
  const sel = "field";
  return (
    <div className="row wrap">
      <select className={sel} style={{ width: "auto" }} value={p.from} onChange={(e) => setP({ ...p, from: e.target.value })}>{AGENT_IDS.map((a) => <option key={a}>{a}</option>)}</select>
      <span className="muted">→</span>
      <select className={sel} style={{ width: "auto" }} value={p.to} onChange={(e) => setP({ ...p, to: e.target.value })}>{AGENT_IDS.map((a) => <option key={a}>{a}</option>)}</select>
      <select className={sel} style={{ width: "auto" }} value={p.mode} onChange={(e) => setP({ ...p, mode: e.target.value as PermissionMode })}>{MODES.filter((m) => m !== "auto").map((m) => <option key={m}>{m}</option>)}</select>
      <label className="row mono" style={{ fontSize: 11 }}><input type="checkbox" checked={p.sameProject} onChange={(e) => setP({ ...p, sameProject: e.target.checked })} />same project</label>
      <button className="btn accent" onClick={() => onAdd(p)}>add</button>
    </div>
  );
}
