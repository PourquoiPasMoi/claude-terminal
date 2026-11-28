import type { Theme } from "./theme";

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/**
 * Start-up sequence: a few status lines, then the logo decoding out of noise.
 * Any key or click skips it. Resolves when the overlay is gone.
 */
export async function playBoot(theme: Theme, cwd: string): Promise<void> {
  const overlay = document.getElementById("boot")!;
  const log = document.getElementById("boot-log")!;
  const logo = document.getElementById("boot-logo")!;
  const sub = document.getElementById("boot-sub")!;

  let skipped = false;
  const skip = () => {
    skipped = true;
  };
  window.addEventListener("keydown", skip, { once: true });
  overlay.addEventListener("pointerdown", skip, { once: true });
  const pause = (ms: number) => (skipped ? Promise.resolve() : sleep(ms));

  for (const template of theme.bootLines) {
    const line = `> ${template.replace("{cwd}", cwd)} `;
    const dots = ".".repeat(Math.max(3, 46 - line.length));
    for (let i = 1; i <= line.length && !skipped; i += 3) {
      log.textContent = log.textContent!.replace(/[^\n]*$/, "") + line.slice(0, i);
      await pause(12);
    }
    log.textContent = log.textContent!.replace(/[^\n]*$/, "") + line + dots;
    await pause(110);
    log.textContent += " OK\n";
  }

  // Logo: every cell starts as a random glyph and settles left to right.
  const rows = theme.logo;
  const width = Math.max(...rows.map((r) => r.length));
  const glyphs = theme.rain.glyphs;
  const frames = 18;
  for (let frame = 0; frame <= frames && !skipped; frame++) {
    const settled = (frame / frames) * (width + 8);
    logo.textContent = rows
      .map((row) =>
        Array.from(row.padEnd(width), (ch, x) => {
          if (x < settled - Math.random() * 8) return ch;
          return ch === " " ? " " : glyphs[(Math.random() * glyphs.length) | 0];
        }).join(""),
      )
      .join("\n");
    await pause(38);
  }
  logo.textContent = rows.join("\n");
  sub.textContent = theme.tagline;
  await pause(520);

  overlay.classList.add("gone");
  window.removeEventListener("keydown", skip);
  await sleep(380);
  overlay.remove();
}
