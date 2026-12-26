import { expect, it } from "vitest";
import { accentSwatch, spaceTileColors } from "./accent";

it("separates repeated accents without changing color on reorder or space switches", () => {
  const spaces = ["z", "c", "b", "a"].map((id) => ({ id, accent: "flame" }));
  const tiles = spaceTileColors(spaces, spaces[0]);
  expect(new Set(Array.from(tiles.values(), (tile) => tile.background)).size).toBe(4);
  expect(spaceTileColors([...spaces].reverse(), spaces[2])).toEqual(tiles);
  expect(spaces.every((space) => space.accent === "flame")).toBe(true);
  const changed = spaceTileColors(spaces, { id: "z", accent: "sky" });
  expect(changed.get("z")?.background).toBe(accentSwatch("sky"));
});
