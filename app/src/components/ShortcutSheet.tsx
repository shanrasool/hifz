import { KEYMAP } from "../keys";

export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  return (
    <div className="scrim" style={{ paddingTop: "6vh" }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" style={{ width: "min(1180px, calc(100vw - 32px))", maxHeight: "86vh" }} role="dialog" aria-label="Keyboard shortcuts" tabIndex={-1}
        ref={(el) => el?.focus()} onKeyDown={(e) => { if (e.key === "Escape" || e.key === "?") { e.preventDefault(); onClose(); } }}>
        <div className="modal-head" style={{ padding: "14px 16px" }}>
          <span style={{ fontSize: 14 }}>Keyboard-first</span>
          <span className="muted" style={{ fontWeight: 400, fontFamily: "var(--sans)" }}>Single keys work when no field or terminal is focused; ⌘ combos work everywhere.</span>
          <span className="grow" /><kbd>esc</kbd>
        </div>
        <div className="modal-body" style={{ padding: 16 }}>
          <div className="sheet">
            {KEYMAP.map((s) => (
              <section key={s.title}>
                <h2>{s.title}</h2>
                {s.rows.map(([label, key]) => <div key={label} className="rowk"><span className="grow">{label}</span><kbd>{key}</kbd></div>)}
              </section>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
