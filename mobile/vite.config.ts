import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The build output is served by the CinemaCast backend at /mobile/.
export default defineConfig({
  plugins: [react()],
  base: "/mobile/",
  build: {
    outDir: "../backend/static/mobile",
    emptyOutDir: true,
    target: "es2020",
    sourcemap: false,
  },
  server: { port: 5174, host: "127.0.0.1" },
});
