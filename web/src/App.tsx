import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "./api";
import { DesktopServerTrigger } from "./components/DesktopServer";
import { WorkbenchSkeleton } from "./components/Skeletons";
import { ErrorBoundary, ErrorState } from "./components/ui";
import { Workbench } from "./components/Workbench";
import { clearLastLocation, readLastSpace, writeLastSpace } from "./preferences";
import { isDesktopShell } from "./shell";
import { clearStartupHandoff, subscribeStartupHandoff } from "./updateHandoff";

const Onboarding = lazy(() => import("./components/Onboarding").then((m) => ({ default: m.Onboarding })));

type Setup = { slug: string; step: "computer" | "agent" } | null;

export function App() {
  const qc = useQueryClient();
  const [selectedSlug, setSelectedSlug] = useState<string>("");
  // Post-signup steps that run before the Workbench opens.
  const [setup, setSetup] = useState<Setup>(null);
  const [openPeer, setOpenPeer] = useState<string>("");

  const meQ = useQuery({
    queryKey: ["me"],
    queryFn: () => api.me(),
    refetchInterval: 30_000,
    retry: (count, err) => !(err instanceof ApiError && err.status === 401) && count < 2,
  });

  const user = meQ.isSuccess ? meQ.data.user : null;
  const spaces = meQ.isSuccess ? meQ.data.spaces : [];
  const savedSlug = readLastSpace();
  const validSelected = selectedSlug && spaces.some((s) => s.slug === selectedSlug) ? selectedSlug : "";
  const activeSlug =
    validSelected ||
    (savedSlug && spaces.some((s) => s.slug === savedSlug) ? savedSlug : "") ||
    spaces[0]?.slug ||
    "";

  useEffect(() => {
    if (user && activeSlug && !setup) {
      writeLastSpace(activeSlug);
    }
  }, [user, activeSlug, setup]);

  useEffect(() => {
    return subscribeStartupHandoff((h) => {
      if (h.space_slug) {
        setSelectedSlug(h.space_slug);
      }
    });
  }, []);

  if (meQ.isLoading) return <WorkbenchSkeleton />;

  const isUnauth = meQ.error instanceof ApiError && meQ.error.status === 401;
  if (meQ.isError && !isUnauth) {
    return (
      <div className="relative h-full bg-bg flex flex-col items-center justify-center gap-4 px-6">
        {isDesktopShell() && <div aria-hidden className="fixed inset-x-0 top-0 h-[52px] z-20 titlebar-drag" />}
        <ErrorState
          title="Couldn't reach Sumi server"
          message={meQ.error instanceof Error ? meQ.error.message : "Check that the server is running and try again."}
          onRetry={() => void meQ.refetch()}
        />
        <DesktopServerTrigger variant="pill" />
      </div>
    );
  }

  function logout() {
    clearLastLocation();
    void api.logout().then(() => {
      setSelectedSlug("");
      setOpenPeer("");
      setSetup(null);
      qc.clear();
      void qc.invalidateQueries({ queryKey: ["me"] });
    });
  }

  if (!user || !activeSlug || setup) {
    const step = !user ? "account" : setup ? setup.step : "space";
    return (
      <ErrorBoundary label="onboarding">
        <Suspense fallback={null}>
          <Onboarding
          step={step}
          user={user}
          spaceSlug={setup?.slug ?? activeSlug}
          onAuthenticated={() => void qc.invalidateQueries({ queryKey: ["me"] })}
          onSpaceCreated={(slug) => {
            setSelectedSlug(slug);
            writeLastSpace(slug);
            setSetup({ slug, step: "computer" });
            void qc.invalidateQueries({ queryKey: ["me"] });
          }}
          onComputerDone={() => setSetup((s) => (s ? { ...s, step: "agent" } : s))}
          onFinish={(agentID) => {
            setOpenPeer(agentID ?? "");
            setSetup(null);
          }}
          onLogout={logout}
        />
        </Suspense>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary resetKey={activeSlug} label="workspace">
      <div className="h-full">
        <Workbench
          key={activeSlug}
          spaceSlug={activeSlug}
          spaces={spaces}
          onSwitchSpace={(slug) => {
            clearStartupHandoff();
            setOpenPeer("");
            setSelectedSlug(slug);
            writeLastSpace(slug);
            void qc.invalidateQueries({ queryKey: ["me"] });
          }}
          onSpaceCreated={(slug) => {
            setOpenPeer("");
            setSelectedSlug(slug);
            writeLastSpace(slug);
            void qc.invalidateQueries({ queryKey: ["me"] });
          }}
          onSpaceDeleted={(deletedSlug) => {
            setOpenPeer("");
            const remaining = spaces.filter((s) => s.slug !== deletedSlug);
            const next = remaining[0]?.slug ?? "";
            setSelectedSlug(next);
            if (next) writeLastSpace(next);
            else clearLastLocation();
            qc.removeQueries({ queryKey: ["bootstrap", deletedSlug] });
            void qc.invalidateQueries({ queryKey: ["me"] });
          }}
          initialPeerID={openPeer}
          onLogout={logout}
        />
      </div>
    </ErrorBoundary>
  );
}
