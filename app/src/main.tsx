import "@fontsource/ibm-plex-sans/latin-400.css";
import "@fontsource/ibm-plex-sans/latin-500.css";
import "@fontsource/ibm-plex-sans/latin-600.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/ibm-plex-mono/latin-600.css";
import "./styles.css";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { connect, type Api } from "./api/client";
import { StoreProvider } from "./store";
import { App } from "./App";

function Root() {
  const [api, setApi] = useState<Api | null>(null);
  const [gen, setGen] = useState(0);
  const reconnect = useCallback(() => connect().then((a) => { setApi(a); setGen((g) => g + 1); }), []);
  useEffect(() => { void reconnect(); }, [reconnect]);
  if (!api) return <div className="empty" style={{ paddingTop: "30vh" }}>connecting to hifz daemon…</div>;
  return (
    <StoreProvider key={gen} api={api}>
      <App onReconnect={() => void reconnect()} />
    </StoreProvider>
  );
}

// No StrictMode: its double-mount would hand buffered PTY output to a terminal that is immediately disposed.
createRoot(document.getElementById("root")!).render(<Root />);
