import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const token = "local-smoke-token-only";
const children = [];
let stage = "build artifacts";

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port assigned");
  await new Promise((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
  return address.port;
}

function start(command, args, env = process.env, cwd = root) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: "ignore",
    windowsHide: true
  });
  children.push(child);
  return child;
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      return response;
    } catch {
      await delay(250);
    }
  }
  throw new Error("Service did not become available");
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolveExit) => child.once("exit", resolveExit)),
    delay(3_000)
  ]);
}

try {
  await access(resolve(root, "packages/backend/dist/index.js"));
  await access(resolve(root, "packages/frontend/dist/index.html"));
  const apiPort = await freePort();
  let webPort = await freePort();
  while (webPort === apiPort) webPort = await freePort();
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const fixture = "fixtures/demo-ndr-events.jsonl";

  const backend = start(process.execPath, ["packages/backend/dist/index.js"], {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(apiPort),
    DATABASE_URL: "",
    TMS_MODE: "simulator",
    SIMULATOR_FIXTURE_PATH: fixture,
    OPS_API_TOKEN: token,
    OPS_OPERATOR_ID: "smoke-operator",
    OUTREACH_WORKER_ENABLED: "false"
  });
  const frontend = start(
    process.execPath,
    [
      resolve(root, "node_modules/vite/bin/vite.js"),
      "preview",
      "--host",
      "127.0.0.1",
      "--port",
      String(webPort),
      "--strictPort"
    ],
    process.env,
    resolve(root, "packages/frontend")
  );
  stage = "health and readiness";
  const health = await waitFor(`${apiBase}/healthz`);
  if (!health.ok || (await health.json()).status !== "ok") {
    throw new Error("Health check failed");
  }
  const ready = await fetch(`${apiBase}/readyz`);
  if (!ready.ok || (await ready.json()).status !== "ready") {
    throw new Error("Readiness check failed");
  }
  stage = "frontend";
  const staticResponse = await waitFor(`http://127.0.0.1:${webPort}/`);
  if (!staticResponse.ok || !(await staticResponse.text()).includes("<html")) {
    throw new Error("Frontend availability check failed");
  }

  stage = "operator authentication and dashboard API";
  const unauthorized = await fetch(`${apiBase}/api/ops/brands`);
  if (unauthorized.status !== 401) throw new Error("Authentication check failed");
  const dashboardApi = await fetch(`${apiBase}/api/ops/brands`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!dashboardApi.ok) throw new Error("Dashboard API check failed");

  stage = "evaluator conversation creation";
  const created = await fetch(`${apiBase}/api/eval/conversations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      awb: "DEMO-AWB-001",
      tms_api_key: "synthetic-smoke-key"
    })
  });
  if (!created.ok) throw new Error("Evaluator conversation creation failed");
  const conversation = await created.json();
  stage = "simulator recovery";
  const messageResponse = await fetch(
    `${apiBase}/api/eval/conversations/${conversation.conversation_id}/messages`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Please try again tomorrow morning" })
    }
  );
  if (!messageResponse.ok) throw new Error("Evaluator message submission failed");
  const message = await messageResponse.json();
  if (!JSON.stringify(message).toLowerCase().includes("simulator")) {
    throw new Error("Simulator recovery flow was not confirmed");
  }

  console.log(
    "Smoke passed: health, readiness, frontend, evaluator create/message, authenticated dashboard API, and simulator recovery."
  );
} catch {
  console.error(`Smoke failed during ${stage}. Check build output and local port availability.`);
  process.exitCode = 1;
} finally {
  await Promise.all(children.reverse().map(stop));
}
