import { pref } from "./prefs";

/** The two designs: the original themed terminal, or the calm Studio layout. */
export type Skin = "classic" | "studio";

/**
 * The design chosen in Settings > Appearance. It is read once at start-up:
 * switching designs restarts the app. "?skin=studio" in the address wins
 * (handy for previews in a browser).
 */
export function skin(): Skin {
  const asked = new URLSearchParams(location.search).get("skin");
  const value = asked ?? pref("skin", "classic");
  return value === "studio" ? "studio" : "classic";
}
