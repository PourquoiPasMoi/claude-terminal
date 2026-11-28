import type { Theme } from "../theme";
import { matrix } from "./matrix";

/** Every installed theme. The first one is the default. */
export const themes: Theme[] = [matrix];

export function getTheme(id: string | null): Theme {
  return themes.find((t) => t.id === id) ?? themes[0];
}
