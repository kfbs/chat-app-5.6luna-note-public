import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";

const useDocker = process.argv.includes("--docker");
const dockerEnv = { ...process.env, ADMIN_PASSWORD: "verify-only-admin-password-9f4e" };
function run(command, args, label) {
  console.log(`\n=== ${label} ===`);
  const result = spawnSync(command, args, { stdio: "inherit", shell: false, env: command === "docker" ? dockerEnv : process.env });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label}: exit code ${result.status}`);
}

function capture(command, args, label) {
  const result = spawnSync(command, args, { encoding: "utf8", shell: false, env: command === "docker" ? dockerEnv : process.env });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label}: exit code ${result.status}\n${result.stderr}`);
  return result.stdout.trim();
}

function verifyContainerSecurityConfig() {
  console.log("\n=== container security configuration ===");
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const compose = readFileSync("docker-compose.yml", "utf8").replaceAll("\r\n", "\n");
  const dockerignore = readFileSync(".dockerignore", "utf8").replaceAll("\r\n", "\n");
  const checks = [
    [dockerfile, "USER node", "Dockerfile must run as the non-root node user"],
    [dockerfile, "VOLUME [\"/data\"]", "Dockerfile must declare the persistent data volume"],
    [compose, "read_only: true", "Compose must use a read-only root filesystem"],
    [compose, "cap_drop:\n      - ALL", "Compose must drop all Linux capabilities"],
    [compose, "no-new-privileges:true", "Compose must disable privilege escalation"],
    [compose, "tmpfs:\n      - /tmp:size=64m,noexec,nosuid", "Compose /tmp must be noexec and nosuid"],
    [compose, "${LUNA_NOTE_BIND_ADDRESS:-0.0.0.0}:3001:3000", "Compose must keep the host bind address configurable"],
    [dockerignore, ".env\n", ".dockerignore must exclude .env files"],
    [dockerignore, ".aws\n", ".dockerignore must exclude AWS credential files"],
    [dockerignore, ".codex\n", ".dockerignore must exclude local Codex data"],
    [dockerignore, ".agents\n", ".dockerignore must exclude local agent data"]
  ];
  for (const [content, expected, message] of checks) {
    if (!content.includes(expected)) throw new Error(message);
  }
  console.log("Dockerfile and Compose security settings passed.");
}

async function verifyDocker() {
  try {
    const serverVersion = capture("docker", ["version", "--format", "{{.Server.Version}}"], "check Docker daemon");
    console.log(`Docker daemon: ${serverVersion}`);
  } catch (error) {
    throw new Error(`Docker daemon is unavailable or inaccessible. Start Docker Desktop and verify Docker API permissions. ${error.message}`);
  }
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
  verifyContainerSecurityConfig();
  run("docker", ["compose", "config"], "docker compose config");
  if (useDocker) await verifyDocker();
  console.log(`\nVerification passed${useDocker ? " including Docker smoke test" : ""}.`);
} catch (error) {
  console.error(`\nVerification failed: ${error.message}`);
  process.exitCode = 1;
}
