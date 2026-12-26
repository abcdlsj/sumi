export type SpaceAccent = "flame" | "gold" | "rose" | "iris" | "sky";

/** Swatches shown in pickers; the full light/dark palettes live in index.css under [data-accent]. */
export const SPACE_ACCENTS: { value: SpaceAccent; label: string; swatch: string; fg: string }[] = [
  { value: "flame", label: "Flame", swatch: "#f0602f", fg: "#ffffff" },
  { value: "gold", label: "Gold", swatch: "#e8b42d", fg: "#1c1b19" },
  { value: "rose", label: "Rose", swatch: "#e0457b", fg: "#ffffff" },
  { value: "iris", label: "Iris", swatch: "#6c5ce7", fg: "#ffffff" },
  { value: "sky", label: "Sky", swatch: "#2f80ed", fg: "#ffffff" },
];

export function accentSwatch(accent?: string): string {
  return (SPACE_ACCENTS.find((a) => a.value === accent) ?? SPACE_ACCENTS[0]).swatch;
}

export function accentForeground(accent?: string): string {
  return (SPACE_ACCENTS.find((a) => a.value === accent) ?? SPACE_ACCENTS[0]).fg;
}

/** Puts the active Space's accent on <html> so portals (dialogs, toasts) share it. */
export function applyAccent(accent?: string): void {
  const root = document.documentElement;
  if (accent && accent !== "flame" && SPACE_ACCENTS.some((a) => a.value === accent)) root.dataset.accent = accent;
  else delete root.dataset.accent;
}

// Only the switcher varies repeated accents. Sort IDs so switching or reordering never recolors the rail.
type TileSpace = { id: string; accent?: string };
export function spaceTileColors(spaces: readonly TileSpace[], current?: TileSpace) {
  const tiles = new Map<string, { background: string; color: string }>();
  const counts = new Map<string, number>();
  const list = current && !spaces.some((s) => s.id === current.id) ? [...spaces, current] : [...spaces];
  for (const space of list.sort((a, b) => a.id.localeCompare(b.id))) {
    const accent = current?.id === space.id ? current.accent : space.accent;
    const base = accentSwatch(accent);
    const index = counts.get(base) ?? 0;
    counts.set(base, index + 1);
    // Mix in a nearby warm, cool, or deeper tint, keeping the chosen accent dominant.
    const tints = ["#ffce52", "#aa225c", "#752f10", "#fff2db", "#5249bd", "#007e77"];
    const tint = tints[(index - 1) % tints.length];
    const mix = 34 + (Math.floor((index - 1) / tints.length) * 13) % 34;
    tiles.set(space.id, {
      background: index === 0 ? base : `color-mix(in srgb, ${base}, ${tint} ${mix}%)`,
      color: index > 0 && (tint === "#fff2db" || tint === "#ffce52") ? "#171515" : accentForeground(accent),
    });
  }
  return tiles;
}
