import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";

const useDocker = process.argv.includes("--docker");
function run(command, args, label) {
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(command, args, { stdio: "inherit", shell: false });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label}: exit code ${result.status}`);
}

function capture(command, args, label) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: false });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label}: exit code ${result.status}\n${result.stderr}`);
  return result.stdout.trim();
}

async function verifyDocker() {
  run("docker", ["compose", "up", "-d", "--build"], "docker compose build and up");
  const containerId = capture("docker", ["compose", "ps", "-q", "luna-note"], "locate luna-note container");
  if (!containerId) throw new Error("luna-note container was not created");

  const deadline = Date.now() + 30_000;
  let health = "unknown";
  while (Date.now() < deadline) {
    health = capture("docker", ["inspect", "--format", "{{.State.Health.Status}}", containerId], "read Docker health");
    if (health === "healthy") break;
    await delay(1_000);
  }
  if (health !== "healthy") throw new Error(`Docker healthcheck did not become healthy: ${health}`);

  const response = await fetch("http://127.0.0.1:3001/api/health");
  const body = await response.text();
  if (!response.ok || body !== '{"status":"ok","service":"luna-note"}') {
    throw new Error(`HTTP healthcheck failed: ${response.status} ${body}`);
  }
  console.log("Docker healthcheck and HTTP health endpoint passed.");
}

try {
  run(process.execPath, ["--test"], "npm test");
  run(process.execPath, ["--check", "src/app.js"], "node --check src/app.js");
  run(process.execPath, ["--check", "src/server.js"], "node --check src/server.js");
  run("git", ["diff", "--check"], "git diff --check");
  run("docker", ["compose", "config"], "docker compose config");
  if (useDocker) await verifyDocker();
  console.log(`\nVerification passed${useDocker ? " including Docker smoke test" : ""}.`);
} catch (error) {
  console.error(`\nVerification failed: ${error.message}`);
  process.exitCode = 1;
}
