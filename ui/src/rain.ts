import type { Theme } from "./theme";

interface Column {
  y: number;
  speed: number;
  last: number;
  glyph: string;
}

/** Falling-glyph background. Drawn on one canvas behind the whole window. */
export class Rain {
  private ctx: CanvasRenderingContext2D;
  private columns: Column[] = [];
  private width = 0;
  private height = 0;
  private current = 0.3;
  private target = 0.3;
  private head: string;

  constructor(
    private canvas: HTMLCanvasElement,
    private theme: Theme,
  ) {
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.head = theme.colors.bright;
    this.resize();
    window.addEventListener("resize", () => this.resize());
  }

  /** Start over in the current theme's colours and glyphs. */
  repaint(): void {
    this.head = this.theme.colors.bright;
    this.resize();
  }

  /** How fast the rain falls (1 = full speed) and the colour of the leading glyph. */
  set(intensity: number, headColor: string): void {
    this.target = intensity;
    this.head = headColor;
  }

  private pick(): string {
    const glyphs = this.theme.rain.glyphs;
    return glyphs[(Math.random() * glyphs.length) | 0];
  }

  private resize(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = window.innerWidth;
    this.height = window.innerHeight;
    this.canvas.width = Math.floor(this.width * dpr);
    this.canvas.height = Math.floor(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.fillStyle = this.theme.colors.bg;
    this.ctx.fillRect(0, 0, this.width, this.height);

    const size = this.theme.rain.fontSize;
    const count = Math.ceil(this.width / size);
    const rows = Math.ceil(this.height / size);
    this.columns = Array.from({ length: count }, () => ({
      y: -Math.random() * rows,
      speed: 0.35 + Math.random() * 0.65,
      last: -1,
      glyph: this.pick(),
    }));
  }

  step(): void {
    const { ctx, theme } = this;
    const size = theme.rain.fontSize;
    this.current += (this.target - this.current) * 0.06;

    // Fade what is already there, so each glyph leaves a trail.
    ctx.globalAlpha = 0.07;
    ctx.fillStyle = theme.colors.bg;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.globalAlpha = 1;

    ctx.font = `${size}px ${theme.terminal.fontFamily}`;
    ctx.textBaseline = "top";

    for (let i = 0; i < this.columns.length; i++) {
      const col = this.columns[i];
      col.y += col.speed * this.current;
      const row = Math.floor(col.y);
      if (row === col.last) continue;

      const x = i * size;
      if (col.last >= 0) {
        // The old leading glyph becomes part of the trail.
        ctx.fillStyle = theme.colors.bg;
        ctx.fillRect(x, col.last * size, size, size);
        ctx.fillStyle = theme.colors.fg;
        ctx.fillText(col.glyph, x, col.last * size);
      }
      col.glyph = this.pick();
      if (row >= 0) {
        ctx.fillStyle = this.head;
        ctx.fillText(col.glyph, x, row * size);
      }
      col.last = row;

      if (row * size > this.height && Math.random() > 0.9) {
        col.y = -Math.random() * 12;
        col.last = -1;
        col.speed = 0.35 + Math.random() * 0.65;
      }
    }
  }
}
