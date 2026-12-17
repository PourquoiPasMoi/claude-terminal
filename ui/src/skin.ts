import { pref } from "./prefs";

/**
 * The designs: the original themed terminal, the calm Studio layout, or
 * Noir (Studio's layout in near-black, with a framed composer and a step timeline).
 */
export type Skin = "classic" | "studio" | "noir";

/**
 * The design chosen in Settings > Appearance. It is read once at start-up:
 * switching designs restarts the app. "?skin=studio" or "?skin=noir" in the address wins
 * (handy for previews in a browser).
 */
export function skin(): Skin {
  const asked = new URLSearchParams(location.search).get("skin");
  const value = asked ?? pref("skin", "classic");
  return value === "studio" || value === "noir" ? value : "classic";
}
