import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import { TooltipHost } from "./components/TooltipHost";
import { ToastProvider } from "./components/ui";
import { installMobileViewportSync } from "./mobile";
import { capturePairingFromURL } from "./pairing";
import { applySpellCheck, applyTypographyPreferences } from "./preferences";
import {
  captureShellFromURL,
  installContextMenuGuard,
  installDesktopBrowserGuards,
  installExternalLinkHandler,
  installWindowCloseHandler,
  signalDesktopWindowReady,
} from "./shell";
import { applyTheme } from "./theme";
import { consumeStartupHandoff } from "./updateHandoff";
import "@fontsource-variable/space-grotesk";
import "@fontsource/space-mono/400.css";
import "@fontsource/space-mono/700.css";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  },
});

captureShellFromURL();
void consumeStartupHandoff();
capturePairingFromURL();
applyTheme();
applyTypographyPreferences();
applySpellCheck();
installContextMenuGuard();
installExternalLinkHandler();
installWindowCloseHandler();
installDesktopBrowserGuards();
installMobileViewportSync();

// Gate focus rings by input modality: pointer clicks stay quiet, keyboard navigation stays crisp.
window.addEventListener("pointerdown", () => {
  document.documentElement.dataset.inputModality = "pointer";
}, { capture: true, passive: true });
window.addEventListener("keydown", (e) => {
  if (e.key === "Tab" || e.key.startsWith("Arrow") || e.key === "Enter" || e.key === "Escape" || e.key === " ") {
    document.documentElement.dataset.inputModality = "keyboard";
  }
}, { capture: true });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <App />
        <TooltipHost />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
signalDesktopWindowReady();
