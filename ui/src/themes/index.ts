import type { Theme } from "../theme";
import { amber } from "./amber";
import { cobalt } from "./cobalt";
import { matrix } from "./matrix";
import { slate } from "./slate";

/** Every installed theme. The first one is the default. */
export const themes: Theme[] = [matrix, amber, cobalt, slate];

export function getTheme(id: string | null): Theme {
  return themes.find((t) => t.id === id) ?? themes[0];
}
