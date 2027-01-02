import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ErrorInfo,
  type InputHTMLAttributes,
  type ReactNode,
  type RefObject,
  type TextareaHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Check, CheckCircle2, ChevronDown, Copy, Info, Loader2, RefreshCw, Search, X } from "lucide-react";
import type { TaskStatus } from "../api";
import { isTopLayer, pushLayer, releaseLayer } from "../layers";
import { useSpellCheckAttr } from "../preferences";

type Variant = "primary" | "secondary" | "ghost" | "danger" | "soft";
type Size = "sm" | "md" | "lg";

const VARIANTS: Record<Variant, string> = {
  primary: "bg-[var(--action-fill)] text-[color:var(--action-ink)] hover:brightness-95 active:brightness-90 border-[1.5px] border-sticker-ink font-semibold",
  secondary: "bg-card text-fg border border-line-strong hover:bg-hover active:bg-press",
  soft: "bg-accent-soft text-accent-text hover:brightness-95 active:brightness-90 border border-transparent",
  ghost: "text-fg-2 hover:bg-hover hover:text-fg active:bg-press border border-transparent",
  danger: "bg-card text-danger border border-line-strong hover:bg-danger-soft hover:border-danger active:brightness-95",
};
const SIZES: Record<Size, string> = {
  sm: "h-7 px-2.5 text-footnote gap-1.5 rounded-control",
  md: "h-8 px-3 text-callout gap-1.5 rounded-control",
  lg: "h-10 px-4 text-callout gap-2 rounded-container",
};

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  icon,
  className = "",
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size; loading?: boolean; icon?: ReactNode }) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={`inline-flex items-center justify-center font-medium whitespace-nowrap select-none transition-[background-color,border-color,color,opacity,filter,transform,scale] duration-100 ease-out-quint active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none ${VARIANTS[variant]} ${SIZES[size]} ${className}`}
    >
      {loading ? <Loader2 className="size-4 animate-spin shrink-0" /> : icon ? <span className="shrink-0 inline-flex [&>svg]:size-4">{icon}</span> : null}
      {children}
    </button>
  );
}

export function IconButton({
  label,
  children,
  className = "",
  active = false,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button
      {...rest}
      aria-label={label}
      title={label}
      className={`size-8 rounded-chip shrink-0 inline-flex items-center justify-center transition-[background-color,color,transform,scale] duration-100 ease-out-quint active:scale-[0.97] disabled:pointer-events-none [&>svg]:size-4 ${
        active ? "bg-hover text-fg" : "text-fg-3 hover:bg-hover hover:text-fg active:bg-press"
      } ${className}`}
    >
      {children}
    </button>
  );
}

const inputBase =
  "w-full rounded-control border bg-card text-callout text-fg outline-none transition-[border-color,box-shadow] duration-100 placeholder:text-fg-4 focus:border-accent focus:shadow-[var(--ring)] disabled:opacity-60";

function FieldShell({
  id,
  label,
  labelAction,
  hint,
  error,
  optional,
  children,
}: {
  id: string;
  label?: string;
  labelAction?: ReactNode;
  hint?: ReactNode;
  error?: string;
  optional?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      {label && (
        <div className="flex items-center gap-1.5">
          <label htmlFor={id} className="flex items-center gap-1.5 text-footnote font-medium text-fg-2">
            {label}
            {optional && <span className="text-fg-4 font-normal">Optional</span>}
          </label>
          {labelAction}
        </div>
      )}
      {children}
      {error ? (
        <p className="flex items-center gap-1.5 text-footnote text-danger animate-fade-in">
          <AlertCircle className="size-3.5 shrink-0" />
          {error}
        </p>
      ) : hint ? (
        <p className="text-footnote text-fg-3 leading-snug">{hint}</p>
      ) : null}
    </div>
  );
}

export function Field({
  label,
  labelAction,
  hint,
  error,
  trailing,
  leading,
  optional,
  className = "",
  spellCheck,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, "children"> & {
  label?: string;
  labelAction?: ReactNode;
  hint?: ReactNode;
  error?: string;
  trailing?: ReactNode;
  leading?: ReactNode;
  optional?: boolean;
}) {
  const auto = useId();
  const id = rest.id ?? auto;
  const resolvedSpellCheck = useSpellCheckAttr(spellCheck);
  return (
    <FieldShell id={id} label={label} labelAction={labelAction} hint={hint} error={error} optional={optional}>
      <div className="relative">
        {leading && <div className="absolute inset-y-0 left-3 flex items-center text-fg-3 [&>svg]:size-4">{leading}</div>}
        <input
          {...rest}
          id={id}
          spellCheck={resolvedSpellCheck}
          aria-invalid={error ? true : undefined}
          className={`${inputBase} h-9 ${leading ? "pl-9" : "pl-3"} ${trailing ? "pr-10" : "pr-3"} ${
            error ? "border-danger" : "border-line-strong hover:border-fg-4"
          } ${className}`}
        />
        {trailing && <div className="absolute inset-y-0 right-1.5 flex items-center">{trailing}</div>}
      </div>
    </FieldShell>
  );
}

export function TextArea({
  label,
  hint,
  error,
  optional,
  className = "",
  spellCheck,
  ...rest
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "children"> & { label?: string; hint?: ReactNode; error?: string; optional?: boolean }) {
  const auto = useId();
  const id = rest.id ?? auto;
  const resolvedSpellCheck = useSpellCheckAttr(spellCheck);
  return (
    <FieldShell id={id} label={label} hint={hint} error={error} optional={optional}>
      <textarea
        {...rest}
        id={id}
        spellCheck={resolvedSpellCheck}
        className={`${inputBase} px-3 py-2.5 leading-relaxed resize-none ${error ? "border-danger" : "border-line-strong hover:border-fg-4"} ${className}`}
      />
    </FieldShell>
  );
}

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  icon?: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
}

const FOCUSABLE_SELECTOR =
  'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** Computes viewport-safe fixed coordinates for a portaled popover, flipping upward when near the bottom edge. */
export function useFloatingPosition(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  floatingRef: RefObject<HTMLElement | null>,
  opts: { align?: "left" | "right"; minWidth?: number; width?: number; maxHeight?: number } = {},
) {
  const [style, setStyle] = useState<CSSProperties>({ position: "fixed", visibility: "hidden", top: 0, left: 0 });
  const { align = "left", minWidth, width, maxHeight = 300 } = opts;

  const update = useCallback(() => {
    const tr = triggerRef.current;
    if (!tr) return;
    const rect = tr.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const pad = 8;
    const gap = 6;
    const flRect = floatingRef.current?.getBoundingClientRect();
    const maxAvailWidth = Math.max(160, vw - pad * 2);
    const resolvedWidth = Math.min(maxAvailWidth, width ?? Math.min(320, Math.max(minWidth ?? rect.width, flRect?.width ?? rect.width)));
    const estHeight = Math.min(maxHeight, flRect?.height || 240);

    const spaceBelow = Math.max(0, vh - rect.bottom - pad - gap);
    const spaceAbove = Math.max(0, rect.top - pad - gap);
    const placeAbove = spaceBelow < estHeight && spaceAbove > spaceBelow;
    const availHeight = Math.max(120, Math.min(maxHeight, placeAbove ? spaceAbove : spaceBelow));

    let left = align === "right" ? rect.right - resolvedWidth : rect.left;
    left = Math.max(pad, Math.min(left, vw - resolvedWidth - pad));

    const next: CSSProperties = {
      position: "fixed",
      left,
      minWidth: Math.min(maxAvailWidth, width ?? Math.max(rect.width, minWidth ?? 0)),
      width: width ? Math.min(maxAvailWidth, width) : undefined,
      maxWidth: `min(320px, calc(100vw - ${pad * 2}px))`,
      maxHeight: availHeight,
      visibility: "visible",
    };
    if (placeAbove) {
      next.bottom = Math.max(pad, vh - rect.top + gap);
    } else {
      next.top = Math.max(pad, Math.min(vh - pad - 48, rect.bottom + gap));
    }
    setStyle(next);
  }, [triggerRef, floatingRef, align, minWidth, width, maxHeight]);

  useLayoutEffect(() => {
    if (!open) return;
    update();
    const raf = window.requestAnimationFrame(update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, update]);

  return style;
}

/** Custom accessible portal-backed dropdown select; replaces native <select> across the UI. */
export function Select<T extends string = string>({
  label,
  hint,
  optional,
  value,
  onChange,
  options,
  placeholder = "Select…",
  searchable = false,
  searchPlaceholder = "Search…",
  size = "md",
  disabled = false,
  align = "left",
  ariaLabel,
  className = "",
  menuWidth,
  inlineValue,
}: {
  label?: string;
  hint?: ReactNode;
  optional?: boolean;
  value: T;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  size?: "sm" | "md";
  disabled?: boolean;
  align?: "left" | "right";
  ariaLabel?: string;
  className?: string;
  menuWidth?: number;
  inlineValue?: ReactNode;
}) {
  const id = useId();
  const spellCheck = useSpellCheckAttr();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const selected = useMemo(() => options.find((o) => o.value === value), [options, value]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => o.label.toLowerCase().includes(q) || (o.description ?? "").toLowerCase().includes(q));
  }, [options, query]);

  const floatingStyle = useFloatingPosition(open, triggerRef, menuRef, { align, width: menuWidth, maxHeight: 300 });

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const selIdx = filtered.findIndex((o) => o.value === value && !o.disabled);
    setActiveIdx(selIdx >= 0 ? selIdx : 0);
    if (searchable) {
      window.setTimeout(() => searchRef.current?.focus(), 0);
    }
  }, [open, searchable]);

  useEffect(() => {
    setActiveIdx((idx) => (filtered.length === 0 ? 0 : Math.min(idx, filtered.length - 1)));
  }, [filtered.length]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[activeIdx]?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIdx]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
      } else if (e.key === "Home") {
        e.preventDefault();
        setActiveIdx(0);
      } else if (e.key === "End") {
        e.preventDefault();
        setActiveIdx(Math.max(0, filtered.length - 1));
      } else if (e.key === "Enter" && filtered[activeIdx] && !filtered[activeIdx].disabled) {
        e.preventDefault();
        onChange(filtered[activeIdx].value);
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, filtered, activeIdx, onChange]);

  const heightCls = size === "sm" ? "h-8 px-2.5 text-callout rounded-control" : "h-9 px-3 text-callout rounded-control";

  const trigger = (
    <div className={`relative ${className}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
        className={inlineValue ? "max-w-full h-8 px-1.5 -mx-1.5 inline-flex gap-1.5 items-center rounded-control text-callout hover:bg-hover aria-expanded:bg-subtle disabled:cursor-default" : `w-full ${heightCls} border bg-card shadow-[var(--shadow-xs)] flex items-center gap-2 text-left transition-[border-color,box-shadow,background-color] duration-100 disabled:opacity-55 ${
          open ? "border-accent shadow-[var(--ring)]" : "border-line-strong hover:border-fg-4"
        }`}
      >
        {inlineValue ?? (
          <>
            {selected?.icon && <span className="shrink-0 flex items-center [&>svg]:size-4">{selected.icon}</span>}
            <span className={`min-w-0 flex-1 truncate ${selected ? "text-fg font-medium" : "text-fg-4"}`}>
              {selected ? selected.label : placeholder}
            </span>
          </>
        )}
        <ChevronDown className={`size-3.5 text-fg-3 shrink-0 transition-transform duration-100 ${open ? "rotate-180" : ""}`} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel ?? label ?? "Options"}
            style={floatingStyle}
            className="z-50 bg-card border border-line rounded-container shadow-lg p-1 animate-pop-in"
          >
            {searchable && (
              <div className="relative px-1 pb-1.5">
                <Search className="size-3.5 text-fg-4 absolute left-3 top-[9px] pointer-events-none" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={searchPlaceholder}
                  spellCheck={spellCheck}
                  className="w-full h-8 pl-7 pr-2.5 rounded-chip bg-subtle border border-line text-footnote text-fg outline-none placeholder:text-fg-4 focus:border-accent"
                />
              </div>
            )}
            <div className="max-h-[240px] overflow-y-auto scroll-thin space-y-0.5">
              {filtered.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-footnote text-fg-3">No matches</div>
              ) : (
                filtered.map((opt, idx) => {
                  const isSelected = opt.value === value;
                  const isActive = idx === activeIdx;
                  return (
                    <button
                      key={opt.value || "__empty__"}
                      ref={(el) => {
                        optionRefs.current[idx] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={opt.disabled}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => {
                        onChange(opt.value);
                        setOpen(false);
                        triggerRef.current?.focus();
                      }}
                      className={`w-full px-2 py-1.5 rounded-chip flex items-center gap-2 text-left transition-colors disabled:opacity-45 disabled:pointer-events-none ${
                        isActive ? "bg-hover" : "hover:bg-hover"
                      }`}
                    >
                      {opt.icon && <span className="size-[18px] shrink-0 flex items-center justify-center text-fg-3 [&>svg]:size-3.5">{opt.icon}</span>}
                      <span className="min-w-0 flex-1">
                        <span className={`block truncate text-footnote leading-[18px] ${isSelected ? "font-semibold text-fg" : "text-fg"}`}>{opt.label}</span>
                        {opt.description && <span className="block truncate text-caption text-fg-3 leading-tight">{opt.description}</span>}
                      </span>
                      {opt.trailing && <span className="shrink-0 text-caption text-fg-4">{opt.trailing}</span>}
                      <span className="size-4 shrink-0 flex items-center justify-center text-accent">{isSelected && <Check className="size-3.5" />}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );

  if (!label && !hint) return trigger;
  return (
    <FieldShell id={id} label={label} hint={hint} optional={optional}>
      {trigger}
    </FieldShell>
  );
}

/** Custom searchable multi-select checklist for picking members/items inside dialogs. */
export function MultiSelectList<T extends string = string>({
  label,
  hint,
  optional,
  values,
  onChange,
  options,
  emptyText = "No items available.",
  searchPlaceholder = "Filter…",
}: {
  label?: string;
  hint?: ReactNode;
  optional?: boolean;
  values: T[];
  onChange: (next: T[]) => void;
  options: SelectOption<T>[];
  emptyText?: string;
  searchPlaceholder?: string;
}) {
  const id = useId();
  const spellCheck = useSpellCheckAttr();
  const [q, setQ] = useState("");
  const selected = useMemo(() => new Set(values), [values]);
  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return options;
    return options.filter((o) => o.label.toLowerCase().includes(term) || (o.description ?? "").toLowerCase().includes(term));
  }, [options, q]);

  function toggle(v: T) {
    if (selected.has(v)) onChange(values.filter((x) => x !== v));
    else onChange([...values, v]);
  }

  return (
    <FieldShell id={id} label={label} hint={hint} optional={optional}>
      <div className="rounded-container border border-line-strong bg-card overflow-hidden">
        {options.length > 5 && (
          <div className="relative px-2.5 py-2 border-b border-line">
            <Search className="size-3.5 text-fg-4 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={searchPlaceholder}
              spellCheck={spellCheck}
              className="w-full h-7 pl-6 pr-2 rounded-chip bg-subtle text-footnote text-fg outline-none placeholder:text-fg-4"
            />
          </div>
        )}
        <div className="max-h-[180px] overflow-y-auto scroll-thin p-1 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="px-3 py-4 text-center text-footnote text-fg-3">{options.length === 0 ? emptyText : "No matches"}</div>
          ) : (
            filtered.map((opt) => {
              const checked = selected.has(opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={opt.disabled}
                  onClick={() => toggle(opt.value)}
                  className={`w-full px-2.5 py-1.5 rounded-chip flex items-center gap-2.5 text-left transition-colors ${
                    checked ? "bg-accent-soft/70" : "hover:bg-subtle"
                  }`}
                >
                  <span
                    aria-hidden
                    className={`size-4 rounded-chip border flex items-center justify-center shrink-0 transition-colors ${
                      checked ? "bg-accent border-accent text-accent-fg" : "border-line-strong bg-card"
                    }`}
                  >
                    {checked && <Check className="size-3 stroke-[2.5]" />}
                  </span>
                  {opt.icon && <span className="shrink-0 flex items-center">{opt.icon}</span>}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-callout font-medium text-fg leading-5">{opt.label}</span>
                    {opt.description && <span className="block truncate text-caption text-fg-3 leading-tight">{opt.description}</span>}
                  </span>
                  {opt.trailing && <span className="shrink-0 text-caption text-fg-4">{opt.trailing}</span>}
                </button>
              );
            })
          )}
        </div>
      </div>
    </FieldShell>
  );
}

export function Skeleton({ className = "", nav = false }: { className?: string; nav?: boolean }) {
  return <span aria-hidden className={`${nav ? "nav-skeleton" : "skeleton"} block ${className}`} />;
}

export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon?: ReactNode;
  title: string;
  body?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="h-full min-h-[280px] flex flex-col items-center justify-center text-center px-6 py-10">
      {icon && (
        <div className="size-11 rounded-container bg-subtle border border-line text-fg-3 flex items-center justify-center mb-4 [&>svg]:size-5">
          {icon}
        </div>
      )}
      <div className="font-display text-headline font-semibold text-fg">{title}</div>
      {body && <div className="mt-1.5 text-callout text-fg-3 max-w-[380px] leading-relaxed">{body}</div>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

/** Inline error state with retry, keeping failures visible in place instead of showing false empty states. */
export function ErrorState({
  title = "Something went wrong",
  message,
  onRetry,
  retryLabel = "Try again",
  compact = false,
}: {
  title?: string;
  message?: string;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
}) {
  return (
    <div
      role="alert"
      className={`h-full flex flex-col items-center justify-center text-center px-6 ${compact ? "min-h-[160px] py-6" : "min-h-[260px] py-10"}`}
    >
      <div className="size-10 rounded-container bg-danger-soft border border-danger/20 text-danger flex items-center justify-center mb-3">
        <AlertCircle className="size-5" />
      </div>
      <div className="text-subhead font-semibold text-fg">{title}</div>
      {message && <div className="mt-1 text-callout text-fg-3 max-w-[380px] leading-relaxed break-words">{message}</div>}
      {onRetry && (
        <div className="mt-4">
          <Button size="sm" variant="secondary" icon={<RefreshCw />} onClick={onRetry}>
            {retryLabel}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Catches unexpected render exceptions so a single pane failure never whitescreens the whole app. */
export class ErrorBoundary extends Component<
  { children: ReactNode; resetKey?: string; label?: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Keep error handling silent to avoid leaking message or prompt context into console logs.
  }

  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <ErrorState
          title={this.props.label ? `Unable to render ${this.props.label}` : "Unable to render view"}
          message={this.state.error.message || "An unexpected UI error occurred."}
          retryLabel="Reload view"
          onRetry={() => this.setState({ error: null })}
        />
      );
    }
    return this.props.children;
  }
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  full = false,
  ariaLabel,
  itemClassName = "",
}: {
  value: T;
  options: { value: T; label: ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
  full?: boolean;
  ariaLabel?: string;
  itemClassName?: string;
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className={`inline-flex items-center p-[2px] rounded-control bg-subtle border border-line ${full ? "w-full" : ""}`}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            aria-selected={active}
            className={`${full ? "flex-1 min-w-0" : "shrink-0"} h-7 px-2.5 rounded-chip text-footnote whitespace-nowrap inline-flex items-center justify-center gap-1.5 transition-[background-color,color,border-color] duration-100 disabled:opacity-40 [&>svg]:size-3.5 ${
              active ? "bg-card text-fg font-medium border border-line-strong" : "border border-transparent text-fg-3 hover:text-fg"
            } ${itemClassName}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** Flat underline tabs aligned flush with a 52px ViewHeader bottom border. */
export function HeaderTabs<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: ReactNode; disabled?: boolean }[];
  onChange: (v: T) => void;
}) {
  return (
    <div role="tablist" className="h-full inline-flex items-stretch gap-1">
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            aria-selected={active}
            className={`relative px-2.5 text-callout whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-colors duration-100 disabled:opacity-40 [&>svg]:size-3.5 ${
              active ? "text-fg font-semibold" : "text-fg-3 font-medium hover:text-fg"
            }`}
          >
            {o.label}
            {active && <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] bg-accent" />}
          </button>
        );
      })}
    </div>
  );
}

export function Badge({
  tone = "neutral",
  children,
  className = "",
}: {
  tone?: "neutral" | "accent" | "warm" | "work" | "online" | "busy" | "danger";
  children: ReactNode;
  className?: string;
}) {
  const tones = {
    neutral: "bg-subtle text-fg-2 border-line",
    accent: "bg-accent-soft text-accent-text border-transparent",
    warm: "bg-warm-soft text-warm border-transparent",
    work: "bg-work-soft text-work border-transparent",
    online: "bg-online-soft text-online border-transparent",
    busy: "bg-busy-soft text-busy border-transparent",
    danger: "bg-danger-soft text-danger border-transparent",
  };
  return (
    <span className={`inline-flex items-center gap-1 h-[22px] px-2 rounded-chip border text-caption font-medium whitespace-nowrap shrink-0 [&>svg]:size-3 ${tones[tone]} ${className}`}>
      {children}
    </span>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      icon={copied ? <Check className="text-work" /> : <Copy />}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? "Copied" : label}
    </Button>
  );
}

export function Modal({
  open,
  onClose,
  children,
  width = 480,
  label,
  title,
  description,
  shouldRestoreFocus,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  label: string;
  title?: string;
  description?: ReactNode;
  shouldRestoreFocus?: () => boolean;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const shouldRestoreFocusRef = useRef(shouldRestoreFocus);
  shouldRestoreFocusRef.current = shouldRestoreFocus;
  const prevOpenRef = useRef(false);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  if (open && !prevOpenRef.current) {
    prevFocusRef.current = typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  prevOpenRef.current = open;

  useEffect(() => {
    if (!open) return;
    const token = pushLayer(() => onCloseRef.current());
    const prevFocus = prevFocusRef.current;

    const onKey = (e: KeyboardEvent) => {
      if (!isTopLayer(token)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      releaseLayer(token);
      const allowRestore = shouldRestoreFocusRef.current ? shouldRestoreFocusRef.current() : true;
      const active = document.activeElement;
      const focusMovedElsewhere =
        active instanceof HTMLElement &&
        active !== document.body &&
        (!dialogRef.current || !dialogRef.current.contains(active));
      if (allowRestore && !focusMovedElsewhere && prevFocus && document.contains(prevFocus)) {
        prevFocus.focus();
      }
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-40 flex items-center sm:items-start justify-center sm:pt-[10vh] p-3 sm:px-4">
      <div className="absolute inset-0 bg-black/45 dark:bg-black/65 animate-fade-in" onClick={onClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        style={{ maxWidth: width }}
        className="relative w-full max-h-[calc(100dvh-24px)] sm:max-h-[80vh] flex flex-col bg-panel border border-line rounded-dialog shadow-lg animate-pop-in"
      >
        {title ? (
          <div className="px-4 sm:px-6 pt-4 sm:pt-5 pb-1 flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 className="font-display text-headline font-semibold text-fg leading-tight">{title}</h2>
              {description && <p className="mt-1 text-callout text-fg-3 leading-relaxed">{description}</p>}
            </div>
            <IconButton label="Close dialog" onClick={onClose} className="-mr-2 -mt-1">
              <X />
            </IconButton>
          </div>
        ) : (
          <IconButton label="Close dialog" onClick={onClose} className="absolute top-3 right-3 z-10">
            <X />
          </IconButton>
        )}
        <div className="overflow-y-auto scroll-thin">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

type ToastItem = { id: number; tone: "error" | "info" | "success"; text: string };
const ToastContext = createContext<(text: string, tone?: ToastItem["tone"]) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextID = useRef(1);
  const push = useCallback((text: string, tone: ToastItem["tone"] = "info") => {
    const id = nextID.current++;
    setItems((prev) => [...prev.slice(-2), { id, tone, text }]);
    window.setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== id)), 4500);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="fixed bottom-5 right-5 z-50 flex flex-col items-end gap-2 pointer-events-none">
        {items.map((t) => (
          <div
            key={t.id}
            role="status"
            className="pointer-events-auto max-w-[420px] pl-3 pr-4 py-2.5 rounded-container bg-card border border-line shadow-lg text-footnote text-fg flex items-start gap-2.5 animate-rise-in"
          >
            {t.tone === "error" ? (
              <AlertCircle className="size-4 text-danger shrink-0 mt-0.5" />
            ) : t.tone === "success" ? (
              <CheckCircle2 className="size-4 text-work shrink-0 mt-0.5" />
            ) : (
              <Info className="size-4 text-fg-3 shrink-0 mt-0.5" />
            )}
            <span className="leading-snug">{t.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

/** Wraps an async action with busy state and turns failures into a toast. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await fn();
        return true;
      } catch (err) {
        toast(err instanceof Error ? err.message : "Something went wrong", "error");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [toast],
  );
  return useMemo(() => ({ busy, run }), [busy, run]);
}

/** Portal-backed anchored menu; auto-flips near viewport edges and closes on outside click or Escape. */
export function Menu({
  trigger,
  children,
  align = "right",
  width = 220,
  className = "",
  onOpenChange,
}: {
  trigger: (open: boolean, toggle: () => void) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: "left" | "right";
  width?: number;
  className?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpenState] = useState(false);
  const setOpen = useCallback((next: boolean) => {
    if (open === next) return;
    setOpenState(next);
    onOpenChange?.(next);
  }, [open, onOpenChange]);
  const triggerWrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const floatingStyle = useFloatingPosition(open, triggerWrapRef, menuRef, { align, width, maxHeight: 360 });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerWrapRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, setOpen]);

  return (
    <div ref={triggerWrapRef} className={`relative ${className}`.trim()}>
      {trigger(open, () => setOpen(!open))}
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={floatingStyle}
            className="z-50 bg-card border border-line rounded-container shadow-lg p-1 animate-pop-in max-h-[360px] overflow-y-auto scroll-thin"
          >
            {children(() => setOpen(false))}
          </div>,
          document.body,
        )}
    </div>
  );
}

export function MenuItem({
  onSelect,
  active,
  icon,
  children,
  hint,
  title,
  tone = "default",
}: {
  onSelect: () => void;
  active?: boolean;
  icon?: ReactNode;
  children: ReactNode;
  hint?: ReactNode;
  title?: string;
  tone?: "default" | "danger";
}) {
  const selectable = active !== undefined;
  const danger = tone === "danger";
  return (
    <button
      type="button"
      role={selectable ? "menuitemradio" : "menuitem"}
      aria-checked={selectable ? active : undefined}
      title={title}
      onClick={onSelect}
      className={`w-full px-2 py-1.5 rounded-chip text-left flex items-start gap-2 transition-colors ${
        danger ? "text-danger hover:bg-danger-soft" : "text-fg hover:bg-hover"
      }`}
    >
      {icon != null && (
        <span
          className={`size-[18px] shrink-0 flex items-center justify-center [&>svg]:size-3.5 ${
            danger ? "text-danger" : "text-fg-3"
          }`}
        >
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-footnote leading-[18px] ${danger ? "text-danger" : "text-fg"}`}>{children}</span>
        {hint && <span className="block text-caption text-fg-3 leading-snug mt-0.5">{hint}</span>}
      </span>
      {selectable && <span className="size-[18px] shrink-0 flex items-center justify-center text-accent">{active && <Check className="size-3.5" />}</span>}
    </button>
  );
}

export function SumiMark({ size = 32 }: { size?: number }) {
  return (
    <span
      style={{
        width: size,
        height: size,
        borderRadius: Math.max(6, Math.round(size * 0.22)),
        background: "var(--accent)",
      }}
      className="inline-flex items-center justify-center shrink-0 select-none overflow-hidden"
    >
      <svg viewBox="100 100 824 824" width={size} height={size} aria-hidden>
        <g transform="translate(512 512) rotate(-8)">
          <path
            d="M 88.86 -11.83 A 20.00 20.00 0 0 1 104.99 -20.00 L 214.00 -20.00 A 46.00 46.00 0 0 1 260.00 26.00 L 260.00 214.00 A 20.00 20.00 0 0 1 240.00 234.00 L 2.00 234.00 A 46.00 46.00 0 0 1 -44.00 188.00 L -44.00 76.36 A 20.00 20.00 0 0 1 -26.62 56.53 A 171.00 171.00 0 0 0 88.86 -11.83 Z"
            fill="#FFEBE2"
          />
          <path
            d="M -139.00 -234.00 L -49.00 -234.00 A 121.00 121.00 0 0 1 72.00 -113.00 A 121.00 121.00 0 0 1 -49.00 8.00 L -238.00 8.00 A 22.00 22.00 0 0 1 -260.00 -14.00 L -260.00 -113.00 A 121.00 121.00 0 0 1 -139.00 -234.00 Z"
            fill="#FFFBF4"
          />
        </g>
      </svg>
    </span>
  );
}

const STATUS_META: Record<TaskStatus, { label: string; color: string }> = {
  todo: { label: "Todo", color: "var(--text-3)" },
  in_progress: { label: "Doing", color: "var(--work)" },
  in_review: { label: "Review", color: "var(--review)" },
  done: { label: "Done", color: "var(--online)" },
  closed: { label: "Closed", color: "var(--text-4)" },
};

export function taskStatusLabel(s: TaskStatus) {
  return STATUS_META[s].label;
}

export function TaskStatusIcon({ status, size = 16 }: { status: TaskStatus; size?: number }) {
  const c = STATUS_META[status].color;
  const r = 6.5;
  const circ = 2 * Math.PI * 3.25;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" className="shrink-0" aria-label={STATUS_META[status].label}>
      {status === "todo" && <circle cx="8" cy="8" r={r} fill="none" stroke={c} strokeWidth="1.5" strokeDasharray="2.4 2" />}
      {(status === "in_progress" || status === "in_review") && (
        <>
          <circle cx="8" cy="8" r={r} fill="none" stroke={c} strokeWidth="1.5" />
          <circle
            cx="8"
            cy="8"
            r="3.25"
            fill="none"
            stroke={c}
            strokeWidth="6.5"
            strokeDasharray={`${circ * (status === "in_progress" ? 0.5 : 0.75)} ${circ}`}
            transform="rotate(-90 8 8)"
          />
        </>
      )}
      {status === "done" && (
        <>
          <circle cx="8" cy="8" r="7.25" fill={c} />
          <path d="M5 8.2l2 2 4-4.2" fill="none" stroke="var(--card)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {status === "closed" && (
        <>
          <circle cx="8" cy="8" r="7.25" fill={c} />
          <path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="white" strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}
