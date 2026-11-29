import { applyGlobalPreferences, getPreferences } from "./lib/preferences";
import { resolveLocale, setLocale, storedLocale } from "./lib/i18n";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { setupTunnelReturn } from "./lib/tunnel-return";

// Before anything renders: #root is empty until createRoot below, so applying
// the cached display/accessibility preferences here means no page can paint
// in the wrong text size, contrast or motion setting first.
applyGlobalPreferences(getPreferences());

const container = document.getElementById("root");
if (!container) throw new Error("#root missing from index.html");

function render(): void {
  createRoot(container!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

// The first paint should already speak the viewer's language, so the catalog is
// awaited (it is one small file, and English needs no fetch at all). A failure
// to load it just renders in English.
setLocale(storedLocale() ?? resolveLocale(getPreferences().language)).then(render, render);

// After render, fire and forget: never on the path to first paint.
setupTunnelReturn();
