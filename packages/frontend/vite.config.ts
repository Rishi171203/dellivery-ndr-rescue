import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { loadEnv } from "vite";

const packageDirectory = fileURLToPath(new URL(".", import.meta.url));
const workspaceRoot = resolve(packageDirectory, "../..");

export default defineConfig(({ mode }) => {
  const environment = loadEnv(mode, workspaceRoot, "");
  const apiTarget = environment.VITE_DEV_API_URL ?? "http://127.0.0.1:3000";
  return {
    envDir: workspaceRoot,
    plugins: [react()],
    server: {
      host: "0.0.0.0",
      proxy: {
        "/api": apiTarget,
        "/healthz": apiTarget
      }
    },
    preview: {
      host: "0.0.0.0"
    }
  };
});
