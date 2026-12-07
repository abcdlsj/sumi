import { useState, type FormEvent, type ReactNode } from "react";
import { AtSign, Check, Eye, EyeOff, Globe, Laptop, Lock, Mail, User as UserIcon } from "lucide-react";
import { api, ApiError, sanitizeDisplayName, slugInput, slugify, type User } from "../api";
import { readPendingPairing } from "../pairing";
import { isDesktopShell } from "../shell";
import { agentSprite, PixelAvatar } from "./Avatar";
import { DesktopServerTrigger, useDesktopServer } from "./DesktopServer";
import { AgentStep, ComputerStep, StepHeading } from "./Setup";
import { Button, Field, Segmented, SumiMark } from "./ui";

export type OnboardingStep = "account" | "space" | "computer" | "agent";
const STEPS: { key: OnboardingStep; label: string; hint: string }[] = [
  { key: "account", label: "Account", hint: "Sign in or register" },
  { key: "space", label: "Space", hint: "Where your team works" },
  { key: "computer", label: "Computer", hint: "Where agents run" },
  { key: "agent", label: "First agent", hint: "Your first teammate" },
];

function Stepper({ current }: { current: OnboardingStep }) {
  const idx = STEPS.findIndex((s) => s.key === current);
  return (
    <ol className="space-y-1" aria-label="Setup progress">
      {STEPS.map((s, i) => {
        const done = i < idx;
        const active = i === idx;
        const isLast = i === STEPS.length - 1;
        return (
          <li
            key={s.key}
            className={`relative flex items-center gap-3 px-3 -mx-3 py-2 rounded-container transition-colors ${
              active ? "bg-nav-hover/70" : ""
            }`}
            aria-current={active ? "step" : undefined}
          >
            {!isLast && (
              <span
                aria-hidden
                className={`absolute left-[25px] top-[38px] w-px h-[18px] ${
                  done ? "bg-accent/60" : "bg-nav-line"
                }`}
              />
            )}
            <span
              className={`relative z-10 size-7 rounded-control text-footnote font-semibold flex items-center justify-center shrink-0 transition-colors duration-150 ${
                done
                  ? "bg-accent text-accent-fg"
                  : active
                    ? "bg-nav-fg-strong text-nav shadow-sm"
                    : "bg-nav-fill text-nav-fg-3 border border-nav-line"
              }`}
            >
              {done ? <Check className="size-3.5" /> : i + 1}
            </span>
            <span className="min-w-0">
              <span
                className={`block text-callout leading-5 ${
                  active ? "text-nav-fg-strong font-medium" : done ? "text-nav-fg" : "text-nav-fg-3"
                }`}
              >
                {s.label}
              </span>
              <span className="block text-footnote text-nav-fg-3">{s.hint}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Six random seeds whose sprites all have different hues, so the row reads as a varied crew. */
function crewSeeds(): string[] {
  const seeds: string[] = [];
  const hues = new Set<number>();
  for (let i = 0; seeds.length < 6 && i < 200; i++) {
    const seed = Math.random().toString(36).slice(2);
    const { hue } = agentSprite(seed);
    if (hues.has(hue)) continue;
    hues.add(hue);
    seeds.push(seed);
  }
  return seeds;
}

function BrandPanel({ step, desktop }: { step: OnboardingStep; desktop: boolean }) {
  const [seeds] = useState(crewSeeds);
  return (
    <aside
      className={`hidden lg:flex w-[416px] shrink-0 bg-nav text-nav-fg border-r border-[var(--nav-edge)] flex-col justify-between px-10 pb-9 ${
        desktop ? "pt-[72px]" : "pt-10"
      } relative overflow-hidden`}
    >
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(circle at 14% 8%, color-mix(in srgb, var(--accent) 14%, transparent), transparent 52%)",
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-[0.06]"
        style={{
          backgroundImage: "radial-gradient(currentColor 1px, transparent 1px)",
          backgroundSize: "20px 20px",
        }}
      />
      <div className="relative">
        <div className="flex items-center gap-3">
          <SumiMark size={34} />
          <div className="flex items-baseline gap-2">
            <span className="text-title font-semibold tracking-tight text-nav-fg-strong">Sumi</span>
            <span className="text-caption font-mono text-nav-fg-3">workspace</span>
          </div>
        </div>
        <h2 className="mt-7 font-display text-[28px] leading-[1.18] font-semibold tracking-[-0.025em] text-nav-fg-strong">
          One workspace for people
          <br />
          and persistent agents.
        </h2>
        <p className="mt-3.5 text-callout text-nav-fg-2 leading-[1.55] max-w-[330px]">
          Agents keep their memory, pick up tasks, and reply in channels and DMs like any teammate.
        </p>
        <div
          className="mt-7 rounded-xl border border-nav-line bg-nav-fill/65 p-4 shadow-sm"
          aria-hidden
        >
          <div className="flex items-center justify-between text-caption font-mono text-nav-fg-3 mb-3">
            <span className="inline-flex items-center gap-1.5 text-nav-fg-2">
              <span className="size-1.5 rounded-full bg-online" />
              Always-on crew
            </span>
            <span>6 agents</span>
          </div>
          <div className="grid grid-cols-6 gap-2">
            {seeds.map((s, i) => (
              <span
                key={s}
                className="animate-rise-in flex items-center justify-center p-1 rounded-control bg-nav/70 border border-nav-line/70"
                style={{ animationDelay: `${i * 55}ms` }}
              >
                <PixelAvatar seed={s} size="md" />
              </span>
            ))}
          </div>
          <div className="mt-3 pt-2.5 border-t border-nav-line/70 flex items-center gap-1.5 text-caption font-mono text-nav-fg-3">
            <span className="px-1.5 py-0.5 rounded bg-nav/60 text-nav-fg-2">Memory</span>
            <span className="px-1.5 py-0.5 rounded bg-nav/60 text-nav-fg-2">Tasks</span>
            <span className="px-1.5 py-0.5 rounded bg-nav/60 text-nav-fg-2">Channels</span>
          </div>
        </div>
      </div>
      <div className="relative space-y-5">
        <Stepper current={step} />
        {desktop && (
          <div className="pt-4 border-t border-nav-line flex items-center justify-between gap-2">
            <DesktopServerTrigger variant="pill" surface="nav" />
          </div>
        )}
      </div>
    </aside>
  );
}

function MobileHeader({ desktop }: { desktop: boolean }) {
  return (
    <header
      className={`lg:hidden shrink-0 border-b border-line bg-panel ${desktop ? "" : "pt-safe"}`}
    >
      <div
        className={`h-[52px] px-5 flex items-center justify-between gap-3 ${
          desktop ? "pl-[84px] titlebar-drag" : ""
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <SumiMark size={26} />
          <span className="text-subhead font-semibold text-fg tracking-tight">Sumi</span>
        </div>
        <div className="titlebar-no-drag shrink-0">
          <DesktopServerTrigger variant="pill" surface="page" />
        </div>
      </div>
    </header>
  );
}

function MobileStepProgress({ step, className = "" }: { step: OnboardingStep; className?: string }) {
  const idx = STEPS.findIndex((s) => s.key === step);
  const meta = STEPS[idx] ?? STEPS[0];
  return (
    <div className={`space-y-2.5 ${className}`}>
      <div className="flex items-center justify-between text-caption font-mono text-fg-3 uppercase tracking-wider">
        <span>
          Step {idx + 1} of {STEPS.length}
        </span>
        <span>{meta.label}</span>
      </div>
      <div className="flex gap-1.5">
        {STEPS.map((s, i) => (
          <span
            key={s.key}
            className={`h-1 flex-1 rounded-full transition-colors ${i <= idx ? "bg-accent" : "bg-line-strong"}`}
          />
        ))}
      </div>
    </div>
  );
}

function MobileAccountFooter() {
  const iosBridge = typeof window !== "undefined" ? window.__SUMI_IOS__ : undefined;
  const hostLabel =
    iosBridge?.serverLabel ||
    (typeof window !== "undefined" ? window.location.host : "");

  return (
    <footer className="sm:hidden mt-auto pt-8">
      <div className="border-t border-line pt-4 space-y-2">
        <p className="text-footnote text-fg-3 leading-relaxed">
          One workspace for people and persistent agents.
        </p>
        {hostLabel && (
          <div className="flex items-center justify-between gap-3 text-caption">
            <span className="font-mono text-fg-4 truncate">{hostLabel}</span>
            {iosBridge && (
              <button
                type="button"
                onClick={() => iosBridge.openServerPicker()}
                className="text-fg-2 font-medium hover:text-fg shrink-0"
              >
                Switch server
              </button>
            )}
          </div>
        )}
      </div>
    </footer>
  );
}

function fieldError(err: unknown): { field?: "email" | "password" | "display_name" | "slug"; text: string } {
  const text = err instanceof Error ? err.message : "Something went wrong";
  const lower = text.toLowerCase();
  if (err instanceof ApiError && err.status === 401) return { field: "password", text: "Email or password is incorrect." };
  if (lower.includes("password")) return { field: "password", text };
  if (lower.includes("display_name")) return { field: "display_name", text };
  if (lower.includes("email")) return { field: "email", text };
  if (lower.includes("slug")) return { field: "slug", text };
  return { text };
}

function FormError({ text }: { text: string }) {
  return <div className="px-3.5 py-2.5 rounded-container bg-danger-soft text-danger text-callout animate-fade-in">{text}</div>;
}

function AccountStep({
  onAuthenticated,
  remoteLabel,
}: {
  onAuthenticated: () => void;
  remoteLabel?: string;
}) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState<ReturnType<typeof fieldError> | null>(null);
  const [busy, setBusy] = useState(false);
  const pairing = readPendingPairing();
  const isRemote = Boolean(remoteLabel);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "register") await api.register(email.trim(), password, sanitizeDisplayName(displayName) || "me");
      else await api.login(email.trim(), password);
      onAuthenticated();
    } catch (err) {
      setError(fieldError(err));
      setBusy(false);
    }
  }

  const errFor = (f: string) => (error?.field === f ? error.text : undefined);

  return (
    <form onSubmit={submit} className="space-y-5">
      {pairing && (
        <div className="px-3.5 py-2.5 rounded-container bg-accent-soft text-accent-text text-callout flex items-center gap-2.5">
          <Laptop className="size-4 shrink-0" />
          This computer is ready to connect. Sign in, then confirm it.
        </div>
      )}
      <div>
        <h1 className="text-[26px] leading-[1.2] sm:text-display font-semibold text-fg tracking-tight">
          {isRemote
            ? mode === "login"
              ? "Sign in to remote server"
              : "Create remote account"
            : mode === "login"
              ? "Welcome back"
              : "Create your account"}
        </h1>
        <p className="mt-1.5 text-callout sm:text-subhead text-fg-3">
          {isRemote
            ? mode === "login"
              ? `Access your spaces and agents on ${remoteLabel}.`
              : `Register a new account on ${remoteLabel}.`
            : mode === "login"
              ? "Sign in to continue to your spaces."
              : "Takes a minute. No email verification needed."}
        </p>
      </div>
      <Segmented
        full
        value={mode}
        onChange={(m) => {
          setMode(m);
          setError(null);
        }}
        itemClassName="h-9 sm:h-7 text-callout sm:text-footnote"
        options={[
          { value: "login", label: "Sign in" },
          { value: "register", label: "Create account" },
        ]}
      />
      <Field
        label="Email"
        type="email"
        autoComplete="email"
        autoFocus
        leading={<Mail />}
        value={email}
        placeholder="you@example.com"
        className="h-11 sm:h-9"
        onChange={(e) => {
          setEmail(e.target.value);
          if (!nameTouched) setDisplayName(sanitizeDisplayName(e.target.value.split("@")[0] ?? ""));
        }}
        error={errFor("email")}
        required
      />
      {mode === "register" && (
        <div className="animate-rise-in">
          <Field
            label="Display name"
            autoComplete="nickname"
            leading={<AtSign />}
            value={displayName}
            className="h-11 sm:h-9"
            onChange={(e) => {
              setNameTouched(true);
              setDisplayName(e.target.value);
            }}
            onBlur={() => setDisplayName(sanitizeDisplayName(displayName))}
            hint="How teammates @mention you. Letters, digits and underscores."
            error={errFor("display_name")}
            required
          />
        </div>
      )}
      <Field
        label="Password"
        type={showPw ? "text" : "password"}
        autoComplete={mode === "login" ? "current-password" : "new-password"}
        leading={<Lock />}
        value={password}
        className="h-11 sm:h-9"
        onChange={(e) => setPassword(e.target.value)}
        minLength={8}
        hint={mode === "register" ? "At least 8 characters." : undefined}
        error={errFor("password")}
        required
        trailing={
          <button
            type="button"
            onClick={() => setShowPw((v) => !v)}
            aria-label={showPw ? "Hide password" : "Show password"}
            className="size-8 sm:size-7 rounded-container text-fg-3 hover:text-fg hover:bg-hover flex items-center justify-center"
          >
            {showPw ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </button>
        }
      />
      {error && !error.field && <FormError text={error.text} />}
      <div className="pt-1">
        <Button type="submit" size="lg" loading={busy} className="w-full h-11 sm:h-10">
          {mode === "login" ? "Sign in" : "Create account"}
        </Button>
      </div>
    </form>
  );
}

function SpaceStep({ user, onCreated }: { user: User; onCreated: (slug: string) => void }) {
  const [name, setName] = useState(`${user.display_name}'s Studio`);
  const [slug, setSlug] = useState(slugify(`${user.display_name} studio`));
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState<ReturnType<typeof fieldError> | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await api.createSpace(slugify(slug), name.trim());
      onCreated(res.space.slug);
    } catch (err) {
      setError(fieldError(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-6">
      <StepHeading
        icon={<UserIcon />}
        title="Create a space"
        body="A space holds your channels, tasks, agents and computers. You can invite people later."
      />
      <div className="flex items-center gap-3.5 p-4 rounded-container border border-line bg-subtle">
        <span className="size-12 rounded-container bg-accent text-accent-fg text-title font-semibold flex items-center justify-center shrink-0">
          {(name.trim()[0] ?? "S").toUpperCase()}
        </span>
        <div className="min-w-0">
          <div className="text-subhead font-semibold text-fg truncate">{name.trim() || "Untitled space"}</div>
          <div className="text-footnote text-fg-3 font-mono truncate">/{slug || "…"}</div>
        </div>
      </div>
      <Field
        label="Name"
        autoFocus
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          if (!slugTouched) setSlug(slugify(e.target.value));
        }}
        required
      />
      <Field
        label="Address"
        value={slug}
        onChange={(e) => {
          setSlugTouched(true);
          setSlug(slugInput(e.target.value));
        }}
        className="font-mono"
        hint="Lowercase letters, digits and hyphens."
        error={error?.field === "slug" ? error.text : undefined}
        required
      />
      {error && error.field !== "slug" && <FormError text={error.text} />}
      <Button type="submit" size="lg" loading={busy} disabled={!slug || !name.trim()} className="w-full">
        Create space
      </Button>
    </form>
  );
}

function RemoteSignInView({
  desktop,
  label,
  serverUrl,
  onAuthenticated,
}: {
  desktop: boolean;
  label: string;
  serverUrl: string;
  onAuthenticated: () => void;
}) {
  return (
    <div className="relative h-full flex flex-col bg-panel sm:bg-bg overflow-hidden">
      <div
        aria-hidden
        className="hidden sm:block pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(ellipse 68% 42% at 50% 0%, color-mix(in srgb, var(--accent) 9%, transparent), transparent 68%)",
        }}
      />
      <header className={`relative z-20 shrink-0 border-b border-line/70 bg-panel sm:bg-bg/80 backdrop-blur-sm ${desktop ? "" : "pt-safe"}`}>
        <div
          className={`h-[52px] flex items-center justify-between px-5 ${
            desktop ? "pl-[84px] titlebar-drag" : ""
          }`}
        >
          <div className="flex items-center gap-2.5">
            <SumiMark size={24} />
            <span className="text-callout font-semibold tracking-tight text-fg">Sumi</span>
          </div>
          <div className="titlebar-no-drag">
            <DesktopServerTrigger variant="pill" surface="page" />
          </div>
        </div>
      </header>
      <main className="relative z-10 flex-1 min-h-0 overflow-y-auto scroll-thin">
        <div className="min-h-full flex flex-col sm:items-center sm:justify-center px-5 pt-7 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-10">
          <div className="w-full sm:max-w-[432px] animate-rise-in">
            <div className="sm:rounded-xl sm:border sm:border-line-strong sm:bg-card sm:p-8 sm:shadow-sm">
              <div className="mb-5 sm:mb-6 flex items-center justify-between gap-2 px-3 py-2 rounded-container bg-subtle border border-line">
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Globe className="size-3.5 text-accent shrink-0" />
                  <span className="text-caption font-medium text-fg-2 shrink-0">Remote server</span>
                </span>
                <span className="text-caption font-mono text-fg-3 truncate" title={serverUrl}>
                  {label}
                </span>
              </div>
              <AccountStep onAuthenticated={onAuthenticated} remoteLabel={label} />
            </div>
            <p className="mt-6 sm:mt-5 text-left sm:text-center text-footnote text-fg-3">
              Connected to <span className="font-mono text-fg-2">{label}</span>. Switch back to Local anytime from the top right.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}

export function Onboarding({
  step,
  user,
  spaceSlug,
  onAuthenticated,
  onSpaceCreated,
  onComputerDone,
  onFinish,
  onLogout,
}: {
  step: OnboardingStep;
  user: User | null;
  spaceSlug: string;
  onAuthenticated: () => void;
  onSpaceCreated: (slug: string) => void;
  onComputerDone: () => void;
  onFinish: (agentMemberID?: string) => void;
  onLogout: () => void;
}) {
  const desktop = isDesktopShell();
  const { bridge, isLocal, label, currentUrl } = useDesktopServer();
  const isRemoteAccount = step === "account" && Boolean(bridge && !isLocal);

  if (isRemoteAccount) {
    return (
      <RemoteSignInView
        desktop={desktop}
        label={label}
        serverUrl={currentUrl}
        onAuthenticated={onAuthenticated}
      />
    );
  }

  const stepIndex = STEPS.findIndex((s) => s.key === step);
  const currentMeta = STEPS[stepIndex] ?? STEPS[0];
  let body: ReactNode = null;
  if (step === "account") body = <AccountStep onAuthenticated={onAuthenticated} />;
  if (step === "space" && user) body = <SpaceStep user={user} onCreated={onSpaceCreated} />;
  if (step === "computer") body = <ComputerStep spaceSlug={spaceSlug} onNext={onComputerDone} />;
  if (step === "agent") body = <AgentStep spaceSlug={spaceSlug} onDone={(a) => onFinish(a.id)} onSkip={() => onFinish()} />;

  return (
    <div className="relative h-full flex flex-col lg:flex-row bg-panel sm:bg-bg">
      {desktop && <div aria-hidden className="hidden lg:block fixed inset-x-0 top-0 h-[52px] z-20 titlebar-drag" />}
      <BrandPanel step={step} desktop={desktop} />
      <MobileHeader desktop={desktop} />
      <main className="relative flex-1 min-w-0 min-h-0 overflow-y-auto scroll-thin">
        <div
          className={`min-h-full flex flex-col px-5 pt-7 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-10 ${
            desktop ? "sm:pt-10 lg:pt-[68px]" : "sm:pt-10"
          }`}
        >
          <div className="flex-1 flex flex-col sm:items-center sm:justify-center">
            <div className="w-full sm:max-w-[480px]">
              {step !== "account" && <MobileStepProgress step={step} className="sm:hidden mb-6" />}
              <MobileStepProgress step={step} className="hidden sm:block lg:hidden mb-5" />
              <div
                key={step}
                className="animate-rise-in sm:rounded-xl sm:border sm:border-line sm:bg-card sm:p-8 sm:shadow-sm"
              >
                <div className="hidden sm:flex mb-5 items-center justify-between text-caption font-mono text-fg-3 uppercase tracking-wider">
                  <span>
                    Step {stepIndex + 1} of {STEPS.length}
                  </span>
                  <span>{currentMeta.label}</span>
                </div>
                {body}
              </div>
            </div>
            {step === "account" && !user && <MobileAccountFooter />}
          </div>
          {user && (
            <div className="text-center text-footnote text-fg-3 pt-8 mt-auto sm:mt-0">
              Signed in as <span className="text-fg-2 font-medium">{user.email}</span>
              <span className="mx-2 text-fg-4">·</span>
              <button onClick={onLogout} className="hover:text-fg underline decoration-line-strong underline-offset-2">
                Sign out
              </button>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
