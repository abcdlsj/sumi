import { createContext, useContext, useMemo, type ReactNode } from "react";
import { resumeLabel, type BootstrapData, type Member, type MemberKind, type RetiredMember, type RuntimeState } from "../api";

type PresetTone = "." | "B" | "S" | "H" | "E";

export interface AvatarPreset {
  seed: string;
  name: string;
  palette: Record<PresetTone, string>;
  rows: readonly string[];
}

/** Curated 8x8 horizontally symmetric pixel creatures, selectable via dice shuffle. */
export const AVATAR_PRESETS: readonly AvatarPreset[] = [
  {
    seed: "preset:sprout",
    name: "Sprout",
    palette: { ".": "#3d4822", B: "#c9e265", S: "#a7c442", H: "#e6f5a3", E: "#171515" },
    rows: [
      "........",
      "..B..B..",
      "..B..B..",
      "..BBBB..",
      ".BEBBEB.",
      ".BBBBBB.",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:ember",
    name: "Ember",
    palette: { ".": "#4a2318", B: "#ff7a45", S: "#d95626", H: "#ffd8be", E: "#171515" },
    rows: [
      "........",
      ".B....B.",
      ".BH..HB.",
      ".BBBBBB.",
      ".BEBBEB.",
      "..BHHB..",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:mochi",
    name: "Mochi",
    palette: { ".": "#32243d", B: "#f7dcb9", S: "#d9b791", H: "#f29485", E: "#171515" },
    rows: [
      "........",
      ".B....B.",
      ".BBBBBB.",
      ".BEBBEB.",
      ".HBBBBH.",
      ".BBBBBB.",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:pip",
    name: "Pip",
    palette: { ".": "#1c2d4a", B: "#72d6ff", S: "#49aee0", H: "#ffe066", E: "#171515" },
    rows: [
      "........",
      "...HH...",
      "...BB...",
      ".BBBBBB.",
      ".BEBBEB.",
      ".BBBBBB.",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:moss",
    name: "Moss",
    palette: { ".": "#193b32", B: "#6ee3b4", S: "#46b88c", H: "#c8fae4", E: "#171515" },
    rows: [
      "........",
      ".BB..BB.",
      ".BE..EB.",
      ".BBBBBB.",
      ".BHHHHB.",
      ".BBBBBB.",
      ".S....S.",
      "........",
    ],
  },
  {
    seed: "preset:yuzu",
    name: "Yuzu",
    palette: { ".": "#473517", B: "#ffd147", S: "#e0a922", H: "#f06a2f", E: "#171515" },
    rows: [
      "........",
      "...BB...",
      "..BBBB..",
      ".BEBBEB.",
      ".BBHHBB.",
      "..BBBB..",
      "..H..H..",
      "........",
    ],
  },
  {
    seed: "preset:octo",
    name: "Octo",
    palette: { ".": "#1e273d", B: "#a69eff", S: "#7c72e6", H: "#d4d0ff", E: "#171515" },
    rows: [
      "........",
      "..BBBB..",
      ".BBHHBB.",
      ".BEBBEB.",
      ".BBBBBB.",
      ".BBBBBB.",
      ".S.SS.S.",
      "........",
    ],
  },
  {
    seed: "preset:peko",
    name: "Peko",
    palette: { ".": "#462230", B: "#ff9ebb", S: "#db7495", H: "#ffe0ea", E: "#171515" },
    rows: [
      "........",
      ".BB..BB.",
      ".B.BB.B.",
      "..BBBB..",
      ".BEBBEB.",
      ".BBHHBB.",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:kumo",
    name: "Kumo",
    palette: { ".": "#232633", B: "#f2f0e8", S: "#c7c3b7", H: "#ff8c73", E: "#171515" },
    rows: [
      "........",
      "..BBBB..",
      ".BBBBBB.",
      ".BEBBEB.",
      ".HBBBBH.",
      ".BBBBBB.",
      ".S.SS.S.",
      "........",
    ],
  },
  {
    seed: "preset:taro",
    name: "Taro",
    palette: { ".": "#331e3d", B: "#c89eff", S: "#9c6fe0", H: "#ffd866", E: "#171515" },
    rows: [
      "........",
      ".H....H.",
      "..BBBB..",
      ".BBBBBB.",
      ".BEBBEB.",
      ".BBBBBB.",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:fern",
    name: "Fern",
    palette: { ".": "#223626", B: "#8fd175", S: "#5da348", H: "#f2e5bd", E: "#171515" },
    rows: [
      "........",
      ".S.SS.S.",
      ".BBBBBB.",
      ".BHHHHB.",
      ".BEHHEB.",
      ".BHHHHB.",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:spark",
    name: "Spark",
    palette: { ".": "#1b2947", B: "#f5ec64", S: "#d4c435", H: "#ff7a45", E: "#171515" },
    rows: [
      "........",
      ".S....S.",
      "..BBBB..",
      ".BEBBEB.",
      ".HBBBBH.",
      "..BBBB..",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:coral",
    name: "Coral",
    palette: { ".": "#471e22", B: "#ff6b6b", S: "#d44646", H: "#ffad87", E: "#171515" },
    rows: [
      "........",
      ".H....H.",
      ".H.BB.H.",
      ".BBBBBB.",
      ".BEBBEB.",
      "..BBBB..",
      ".S.SS.S.",
      "........",
    ],
  },
  {
    seed: "preset:pebble",
    name: "Pebble",
    palette: { ".": "#2d2c29", B: "#ded5c8", S: "#aba193", H: "#ff7a45", E: "#171515" },
    rows: [
      "........",
      "...HH...",
      ".BBBBBB.",
      "SBEBBEBS",
      ".BBBBBB.",
      ".BBSSBB.",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:axol",
    name: "Axol",
    palette: { ".": "#16383b", B: "#6be8d5", S: "#41baa8", H: "#ff8fa3", E: "#171515" },
    rows: [
      "........",
      "........",
      "H.BBBB.H",
      ".BEBBEB.",
      "HBBBBBBH",
      "..BBBB..",
      "..S..S..",
      "........",
    ],
  },
  {
    seed: "preset:acorn",
    name: "Acorn",
    palette: { ".": "#3b281c", B: "#e8ad72", S: "#9c5c30", H: "#c47d43", E: "#171515" },
    rows: [
      "...SS...",
      ".SHHHHS.",
      ".SSSSSS.",
      ".BBBBBB.",
      ".BEBBEB.",
      "..BBBB..",
      "...SS...",
      "........",
    ],
  },
];

const AVATAR_PRESET_MAP = new Map<string, AvatarPreset>(AVATAR_PRESETS.map((p) => [p.seed, p]));

const PRESET_FG_TONES: readonly Exclude<PresetTone, ".">[] = ["B", "S", "H", "E"];

function resolveAvatarPreset(seed: string): { rows: readonly string[]; palette: Record<PresetTone, string> } | null {
  const direct = AVATAR_PRESET_MAP.get(seed);
  if (direct) return { rows: direct.rows, palette: direct.palette };
  if (!seed.startsWith("preset:")) return null;
  const parts = seed.split(":");
  if (parts.length !== 3) return null;
  const shape = AVATAR_PRESET_MAP.get(`preset:${parts[1]}`);
  const color = AVATAR_PRESET_MAP.get(`preset:${parts[2]}`);
  if (!shape || !color) return null;
  return { rows: shape.rows, palette: color.palette };
}

export function isPresetAvatarSeed(seed?: string): boolean {
  return Boolean(seed && resolveAvatarPreset(seed));
}

function presetPaths(resolved: { rows: readonly string[]; palette: Record<PresetTone, string> }): { bg: string; paths: { fill: string; d: string }[] } {
  const paths = PRESET_FG_TONES.map((tone) => {
    let d = "";
    resolved.rows.forEach((row, y) => {
      for (let x = 0; x < row.length; x++) {
        if (row[x] === tone) d += `M${x} ${y}h1v1h-1z`;
      }
    });
    return { fill: resolved.palette[tone], d };
  }).filter((p) => p.d);
  return { bg: resolved.palette["."], paths };
}

/**
 * Picks a curated shape + palette combination at random (16 × 16 = 256 variants),
 * avoiding `excludeSeed` and its shape so every dice click visibly changes the creature.
 */
export function pickRandomAvatarPreset(excludeSeed?: string): string {
  const excludeShape = excludeSeed?.startsWith("preset:") ? `preset:${excludeSeed.split(":")[1]}` : undefined;
  const shapePool = excludeShape ? AVATAR_PRESETS.filter((p) => p.seed !== excludeShape) : AVATAR_PRESETS;
  const shapes = shapePool.length > 0 ? shapePool : AVATAR_PRESETS;
  const shape = shapes[Math.floor(Math.random() * shapes.length)];
  const color = AVATAR_PRESETS[Math.floor(Math.random() * AVATAR_PRESETS.length)];
  const candidate = shape.seed === color.seed ? shape.seed : `${shape.seed}:${color.seed.slice("preset:".length)}`;
  if (candidate === excludeSeed) {
    const alt = AVATAR_PRESETS.find((p) => p.seed !== color.seed) ?? color;
    return `${shape.seed}:${alt.seed.slice("preset:".length)}`;
  }
  return candidate;
}

/**
 * Keeps the current preset shape while switching to a different random palette
 * from the curated preset pool so every roll visibly changes the color scheme.
 */
export function pickRandomAvatarPalette(currentSeed?: string): string {
  if (!currentSeed || !currentSeed.startsWith("preset:")) {
    return pickRandomAvatarPreset(currentSeed);
  }
  const parts = currentSeed.split(":");
  const shapeKey = parts[1];
  const shapeSeed = `preset:${shapeKey}`;
  if (!AVATAR_PRESET_MAP.has(shapeSeed)) {
    return pickRandomAvatarPreset(currentSeed);
  }
  const currentColorKey = parts.length === 3 ? parts[2] : shapeKey;
  const colorPool = AVATAR_PRESETS.filter((p) => p.seed !== `preset:${currentColorKey}`);
  const palette = colorPool[Math.floor(Math.random() * colorPool.length)] ?? AVATAR_PRESETS[0];
  return palette.seed === shapeSeed ? shapeSeed : `${shapeSeed}:${palette.seed.slice("preset:".length)}`;
}

interface AvatarIdentityContextValue {
  seeds: ReadonlyMap<string, string>;
  retiredIDs: ReadonlySet<string>;
}

const AvatarSeedContext = createContext<AvatarIdentityContextValue>({
  seeds: new Map(),
  retiredIDs: new Set(),
});

/** Broadcasts each agent's persisted `avatar_seed` and retired member IDs so every MemberAvatar resolves identity without prop drilling. */
export function AvatarSeedProvider({
  members,
  retiredMembers = [],
  children,
}: {
  members: Member[];
  retiredMembers?: RetiredMember[];
  children: ReactNode;
}) {
  const value = useMemo<AvatarIdentityContextValue>(() => {
    const seeds = new Map<string, string>();
    const retiredIDs = new Set<string>();
    for (const member of members) {
      if (member.kind === "agent" && member.agent?.avatar_seed) {
        seeds.set(member.id, member.agent.avatar_seed);
      }
    }
    for (const member of retiredMembers) {
      retiredIDs.add(member.id);
      if (member.kind === "agent" && member.avatar_seed) {
        seeds.set(member.id, member.avatar_seed);
      }
    }
    return { seeds, retiredIDs };
  }, [members, retiredMembers]);
  return <AvatarSeedContext.Provider value={value}>{children}</AvatarSeedContext.Provider>;
}

function fnv(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Curated hues; the muddy and violet ranges between them are skipped. */
const HUES = [6, 22, 36, 50, 72, 96, 124, 150, 172, 190, 208, 224];

/** Cell tones: 0 empty, 1 body, 2 highlight, 3 eye, 4 accent. */
export type SpriteCell = 0 | 1 | 2 | 3 | 4;

/**
 * 8x8 mirrored sprite: a contiguous body silhouette with eyes, plus optional antenna,
 * highlight band, arms and legs. Deterministic per seed; the left half is drawn and mirrored.
 */
export function agentSprite(seed: string): { cells: SpriteCell[][]; hue: number } {
  const rnd = mulberry32(fnv(seed || "?"));
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const hue = pick(HUES);
  const g: SpriteCell[][] = Array.from({ length: 8 }, () => [0, 0, 0, 0]);
  const top = rnd() < 0.5 ? 1 : 2;
  const bottom = rnd() < 0.6 ? 6 : 5;
  const widths: number[] = [];
  let w = 2 + Math.floor(rnd() * 2) + (rnd() < 0.25 ? 1 : 0);
  for (let y = top; y <= bottom; y++) {
    if (y > top) w = Math.max(2, Math.min(4, w + pick([-1, 0, 0, 0, 1])));
    widths[y] = w;
    for (let x = 4 - w; x < 4; x++) g[y][x] = 1;
  }
  if (widths[top] === 4 && rnd() < 0.6) g[top][0] = 0;
  const ey = top + (widths[top] >= 3 && rnd() < 0.5 ? 0 : 1);
  const we = widths[ey];
  g[ey][we >= 4 ? pick([1, 2, 2]) : we === 3 ? 2 : 3] = 3;
  const by = Math.min(bottom, ey + 2);
  if (rnd() < 0.55) {
    for (let x = 4 - widths[by] + 1; x < 4; x++) if (g[by][x] === 1) g[by][x] = 2;
  } else if (rnd() < 0.5) g[by][3] = 2;
  if (top === 2) {
    if (rnd() < 0.7) {
      const ax = pick([2, 3]);
      g[0][ax] = 4;
      g[1][ax] = 1;
    } else g[1][3] = 4;
  }
  if (rnd() < 0.4) {
    const ay = Math.min(bottom, ey + 1 + Math.floor(rnd() * 2));
    const x = 4 - widths[ay] - 1;
    if (x >= 0) g[ay][x] = 1;
  }
  if (bottom < 7) {
    const lw = widths[bottom];
    const lx = pick([4 - lw, 4 - lw + 1].filter((x) => x < 3));
    if (lx !== undefined && rnd() < 0.75) g[bottom + 1][lx] = 1;
  }
  return { cells: g.map((row) => [...row, ...[...row].reverse()]), hue };
}

/** Whole-pixel sizes: 8n plus two 1.5px edges, so every sprite cell lands on an integer grid. */
const SIZES = { xxs: 15, xs: 19, sm: 27, md: 35, lg: 43, xl: 59 } as const;
export type AvatarSize = keyof typeof SIZES;

const SPRITE_TONES: { cell: SpriteCell; fill: string }[] = [
  { cell: 1, fill: "var(--sprite-body)" },
  { cell: 2, fill: "var(--sprite-hi)" },
  { cell: 3, fill: "var(--sprite-eye)" },
  { cell: 4, fill: "var(--sprite-accent)" },
];

/** One path per tone keeps a sprite at four DOM nodes instead of one per cell. */
function spritePaths(cells: SpriteCell[][]): { fill: string; d: string }[] {
  return SPRITE_TONES.map(({ cell, fill }) => {
    let d = "";
    cells.forEach((row, y) => row.forEach((v, x) => {
      if (v === cell) d += `M${x} ${y}h1v1h-1z`;
    }));
    return { fill, d };
  }).filter((p) => p.d);
}

export function PixelAvatar({ seed, size = "md", label, retired = false }: { seed: string; size?: AvatarSize; label?: string; retired?: boolean }) {
  const px = SIZES[size];
  const preset = resolveAvatarPreset(seed);
  const rendered = useMemo(() => {
    if (preset) {
      const { bg, paths } = presetPaths(preset);
      return { kind: "preset" as const, bg, paths };
    }
    const sprite = agentSprite(seed);
    return { kind: "procedural" as const, paths: spritePaths(sprite.cells), hue: sprite.hue };
  }, [preset, seed]);

  if (rendered.kind === "preset") {
    return (
      <span
        role="img"
        aria-label={label}
        data-avatar-seed={seed}
        data-avatar-retired={retired ? "true" : undefined}
        className={`avatar-tile${retired ? " avatar-retired" : ""}`}
        style={{ width: px, height: px, background: rendered.bg }}
      >
        <svg viewBox="0 0 8 8" aria-hidden shapeRendering="crispEdges" className="block size-full">
          <rect x="0" y="0" width="8" height="8" fill={rendered.bg} />
          {rendered.paths.map((p) => (
            <path key={p.fill} d={p.d} fill={p.fill} />
          ))}
        </svg>
      </span>
    );
  }

  // Yellows and greens read brighter at equal lightness, so darken them in light mode.
  const l = rendered.hue >= 30 && rendered.hue <= 110 ? "40%" : "50%";
  return (
    <span
      role="img"
      aria-label={label}
      data-avatar-seed={seed}
      data-avatar-retired={retired ? "true" : undefined}
      className={`avatar-tile agent-sprite${retired ? " avatar-retired" : ""}`}
      style={{ width: px, height: px, ["--sprite-h" as string]: rendered.hue, ["--sprite-l" as string]: l }}
    >
      <svg viewBox="0 0 8 8" aria-hidden shapeRendering="crispEdges" className="block size-full">
        {rendered.paths.map((p) => (
          <path key={p.fill} d={p.d} fill={p.fill} />
        ))}
      </svg>
    </span>
  );
}

function initial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : "?";
}

/** One ink letter on a pastel tile; the hue is seeded by the member id, not the name. */
export function HumanAvatar({ seed, name, size = "md", retired = false }: { seed: string; name: string; size?: AvatarSize; retired?: boolean }) {
  const px = SIZES[size];
  const hue = HUES[fnv(seed || name) % HUES.length];
  return (
    <span
      role="img"
      aria-label={retired ? `${name} (retired)` : name}
      data-avatar-retired={retired ? "true" : undefined}
      className={`avatar-tile human-avatar${retired ? " avatar-retired" : ""}`}
      style={{
        width: px,
        height: px,
        fontSize: Math.max(9, Math.round(px * 0.46)),
        ["--avatar-h" as string]: hue,
      }}
    >
      {initial(name)}
    </span>
  );
}

const STATE_LABEL: Record<RuntimeState, string> = {
  idle: "Idle",
  working: "Working",
  error: "Error",
  offline: "Offline",
  paused: "Paused",
};

export function stateLabel(state?: RuntimeState): string {
  return STATE_LABEL[state ?? "offline"];
}

const STATE_FILL: Record<RuntimeState, string> = {
  idle: "var(--dot-online)",
  working: "var(--dot-busy)",
  error: "var(--dot-error)",
  offline: "var(--dot-offline)",
  paused: "var(--dot-offline)",
};

/** Square pixel status indicator with an ink edge; `ring` cuts it out against the surface behind it. It never animates. */
export function StatusDot({ state, ring = "var(--panel)", size = 8 }: { state?: RuntimeState; ring?: string; size?: number }) {
  const s = state ?? "offline";
  return (
    <span
      title={stateLabel(s)}
      className="block shrink-0 box-border"
      style={{
        width: size,
        height: size,
        borderRadius: size <= 7 ? 1.5 : 2,
        background: STATE_FILL[s],
        border: `${size <= 9 ? 1 : 1.5}px solid var(--sticker-ink)`,
        boxShadow: ring === "transparent" ? undefined : `0 0 0 2px ${ring}`,
      }}
    />
  );
}

/** Dot size and corner offset per avatar step; one corner holds one badge. */
const DOT_PLACEMENT: Record<AvatarSize, [number, number]> = {
  xxs: [6, -1],
  xs: [7, -2],
  sm: [9, -3],
  md: [11, -4],
  lg: [12, -4],
  xl: [15, -5],
};

export function MemberAvatar({
  id,
  name,
  kind,
  size = "md",
  state,
  ring,
  avatarSeed,
  retired,
}: {
  id: string;
  name: string;
  kind: MemberKind;
  size?: AvatarSize;
  state?: RuntimeState;
  ring?: string;
  avatarSeed?: string;
  retired?: boolean;
}) {
  const { seeds, retiredIDs } = useContext(AvatarSeedContext);
  const isRetired = retired ?? retiredIDs.has(id);
  const resolvedSeed = kind === "agent" ? avatarSeed || seeds.get(id) || id : id;
  const avatar =
    kind === "agent" ? (
      <PixelAvatar
        seed={resolvedSeed}
        size={size}
        label={isRetired ? `${name} (retired agent)` : `${name} (agent)`}
        retired={isRetired}
      />
    ) : (
      <HumanAvatar seed={id} name={name} size={size} retired={isRetired} />
    );
  if (kind !== "agent" || state === undefined || isRetired) return avatar;
  const [dot, offset] = DOT_PLACEMENT[size];
  return (
    <span className="relative inline-flex shrink-0">
      {avatar}
      <span className="absolute" style={{ right: offset, bottom: offset }}>
        <StatusDot state={state} ring={ring} size={dot} />
      </span>
    </span>
  );
}

export interface FocusInfo {
  label: string;
  convID?: string;
  taskID?: string;
}

/** Resolves what a working agent is attending to, using only data the viewer can already see. */
export function agentFocus(boot: BootstrapData, agent: Member): FocusInfo | null {
  const focus = agent.agent?.focus_conversation_id;
  if (!focus || agent.agent?.runtime_state !== "working") return null;
  const task = boot.tasks.find((t) => t.conversation_id === focus);
  if (task) return { label: `#${task.number} ${task.title}`, taskID: task.id };
  const conv = boot.conversations.find((c) => c.id === focus);
  if (conv?.kind === "dm") {
    return { label: conv.peer_member_id === agent.id ? "your DM" : `DM with ${conv.peer_display_name}`, convID: conv.id };
  }
  if (conv) return { label: `#${conv.slug}`, convID: conv.id };
  return { label: "a private conversation" };
}

export function agentStatusText(boot: BootstrapData, agent: Member): string {
  const st = agent.agent?.runtime_state ?? "offline";
  if (st === "working") {
    const f = agentFocus(boot, agent);
    return f ? `Working in ${f.label}` : "Working";
  }
  if (st === "error") return agent.agent?.last_error_code ? `Error · ${agent.agent.last_error_code}` : "Error";
  if (st === "paused") return resumeLabel(agent.agent?.resume_at);
  if (st === "offline") return "Offline";
  return "Idle";
}
