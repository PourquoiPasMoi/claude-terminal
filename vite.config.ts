import { defineConfig } from "vite";

// Tauri expects a fixed dev port and serves the built files from ../dist.
export default defineConfig({
  root: "ui",
  clearScreen: false,
  server: { port: 1431, strictPort: true },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    // The app, and the game's own window..
    rollupOptions: { input: { main: "ui/index.html", runner: "ui/runner.html" } },
  },
});
