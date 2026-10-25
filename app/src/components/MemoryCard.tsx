import type { MemoryWithChain } from "../types";
import { ago } from "../ui";

export function MemoryCard({ m, full = false, onOpen }: { m: MemoryWithChain; full?: boolean; onOpen?: (id: string) => void }) {
  return (
    <div className="memcard">
      <div className="head">{m.id} · {m.kind} · {m.project === "*" ? "global" : m.project}{m.area ? `/${m.area}` : ""}{m.status !== "active" ? ` · ${m.status}` : ""}</div>
      <div className="body">{m.body}</div>
      {m.chain.length > 0 && (
        <div className="chain">
          supersedes {m.chain.map((c, i) => (
            <span key={c.id}>{i > 0 && " ← "}<span style={{ cursor: onOpen ? "pointer" : undefined }} onClick={() => onOpen?.(c.id)}>{c.id}</span></span>
          ))}
        </div>
      )}
      {full && (
        <>
          <div className="kv" style={{ marginTop: 6 }}>
            <span>key</span><span>{m.key || "—"}</span>
            <span>updated</span><span>{m.updated} ({ago(m.updated)} ago)</span>
            <span>created</span><span>{m.created}</span>
            <span>source</span><span>{[m.source.agent, m.source.via, m.source.session].filter(Boolean).join(" · ") || "—"}</span>
            <span>tags</span><span>{m.tags.join(", ") || "—"}</span>
            <span>links</span><span style={{ overflowWrap: "anywhere" }}>{m.links.join("  ") || "—"}</span>
          </div>
          {m.chain.length > 0 && (
            <div className="col" style={{ gap: 6, marginTop: 6 }}>
              <div className="label">History</div>
              {m.chain.map((c) => (
                <div key={c.id} style={{ fontSize: 12, color: "var(--muted)", lineHeight: 1.45, cursor: onOpen ? "pointer" : undefined }} onClick={() => onOpen?.(c.id)}>
                  <span className="mono" style={{ color: "var(--text-2)" }}>{c.id}</span> <span className="mono dim">{c.status} · {ago(c.updated)} ago</span><br />{c.body}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
