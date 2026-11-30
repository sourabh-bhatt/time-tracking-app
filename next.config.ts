import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Emit a self-contained server bundle for the Ubuntu/Docker deployment
  // (.next/standalone/server.js). Desktop builds ship index.html/renderer.js
  // and never use .next, so this does not affect the Electron app.
  output: "standalone",
  // Keep Next tracing/build resolution inside the Electron app folder.
  outputFileTracingRoot: process.cwd(),
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
