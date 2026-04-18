#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { exec as execCb } from "child_process";

// ── Configuration ──────────────────────────────────────────────────────────────
const PVE_HOST = process.env.PVE_HOST;
const PVE_TOKEN = process.env.PVE_TOKEN_ID;
const PVE_SECRET = process.env.PVE_TOKEN_SECRET;
const PVE_PORT = parseInt(process.env.PVE_PORT || "8006", 10);

const SWARM_LEADER = process.env.SWARM_LEADER;

const STORJ_NODES = JSON.parse(process.env.STORJ_NODES || "[]");

const PIHOLE_URL = process.env.PIHOLE_URL;
const PIHOLE_PASSWORD = process.env.PIHOLE_PASSWORD || "";

const OLLAMA_URL = (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/+$/, "");

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

// ── Helpers ────────────────────────────────────────────────────────────────────

function fmt(bytes) {
  if (!bytes || bytes === 0) return "0B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)}${u[i]}`;
}

function uptime(s) {
  if (!s) return "0s";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return d > 0 ? `${d}d${h}h` : `${h}h`;
}

async function fetchJSON(url, opts = {}) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000), ...opts });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    return { _error: e.message };
  }
}

// ── API Clients ────────────────────────────────────────────────────────────────

async function getProxmox() {
  if (!PVE_HOST) return { status: "SKIP", reason: "not configured" };
  const headers = { Authorization: `PVEAPIToken=${PVE_TOKEN}=${PVE_SECRET}` };
  const base = `https://${PVE_HOST}:${PVE_PORT}/api2/json`;

  const [nodesRes, storageRes] = await Promise.all([
    fetchJSON(`${base}/nodes`, { headers }),
    fetchJSON(`${base}/nodes`, { headers }).then(async (nd) => {
      if (nd._error || !nd.data?.[0]) return { _error: "no nodes" };
      return fetchJSON(`${base}/nodes/${nd.data[0].node}/storage`, { headers });
    }),
  ]);

  if (nodesRes._error) return { status: "CRIT", error: nodesRes._error };

  const nodes = nodesRes.data || [];
  const node = nodes[0] || {};
  const cpuPct = ((node.cpu || 0) * 100).toFixed(0);
  const ramPct = node.maxmem ? ((node.mem / node.maxmem) * 100).toFixed(0) : "?";

  // Get guests
  const guestsRes = await fetchJSON(`${base}/nodes/${node.node}/lxc`, { headers });
  const guests = (guestsRes.data || []).map((g) => ({
    id: g.vmid,
    name: g.name,
    status: g.status,
  }));
  const running = guests.filter((g) => g.status === "running").length;
  const stopped = guests.filter((g) => g.status !== "running");

  // Storage
  const pools = (storageRes?.data || [])
    .filter((s) => s.active && s.total > 0)
    .map((s) => `${s.storage}:${((s.used / s.total) * 100).toFixed(0)}%`);

  return {
    status: cpuPct > 90 || ramPct > 90 ? "WARN" : "OK",
    host: `${node.node} up:${uptime(node.uptime)}`,
    cpu: `${cpuPct}%/${node.maxcpu}c`,
    ram: `${fmt(node.mem)}/${fmt(node.maxmem)}(${ramPct}%)`,
    guests: `${running}/${guests.length} running`,
    stopped: stopped.length > 0 ? stopped.map((s) => s.name).join(",") : null,
    storage: pools.join(" "),
  };
}

async function getSwarm() {
  if (!SWARM_LEADER) return { status: "SKIP", reason: "not configured" };
  const SWARM_USER = process.env.SWARM_USER || "root";
  const SWARM_KEY = process.env.SWARM_KEY_PATH || `${process.env.HOME || "/root"}/.ssh/id_ed25519`;

  const sshExec = (cmd) =>
    new Promise((resolve) => {
      execCb(
        `ssh -o StrictHostKeyChecking=no -o ConnectTimeout=5 -i ${SWARM_KEY} ${SWARM_USER}@${SWARM_LEADER} '${cmd}'`,
        { timeout: 15000 },
        (err, stdout, stderr) => {
          if (err) resolve({ _error: err.message });
          else resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
        }
      );
    });

  try {
    const [nodesOut, svcsOut] = await Promise.all([
      sshExec('docker node ls --format "{{.Hostname}}|{{.Status}}|{{.ManagerStatus}}"'),
      sshExec('docker service ls --format "{{.Name}}|{{.Replicas}}"'),
    ]);

    if (nodesOut._error) return { status: "WARN", error: nodesOut._error };

    const nodeLines = (nodesOut.stdout || "")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [host, status, mgr] = l.split("|");
        return `${host}:${status}${mgr ? "(" + mgr + ")" : ""}`;
      });

    const svcLines = (svcsOut.stdout || "")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [name, replicas] = l.split("|");
        const [cur, desired] = (replicas || "").split("/");
        const ok = cur === desired;
        return `${ok ? "+" : "!"}${name}:${replicas}`;
      });

    const hasIssues = svcLines.some((s) => s.startsWith("!"));
    return {
      status: hasIssues ? "WARN" : "OK",
      nodes: nodeLines.join(" "),
      services: svcLines.join(" "),
    };
  } catch (e) {
    return { status: "CRIT", error: e.message };
  }
}

async function getStorj() {
  if (STORJ_NODES.length === 0) return { status: "SKIP", reason: "not configured" };

  const results = await Promise.all(
    STORJ_NODES.map(async (node) => {
      const data = await fetchJSON(`${node.url}/api/sno/`);
      if (data._error) return { name: node.name, status: "DOWN" };
      return {
        name: node.name,
        status: data.upToDate ? "OK" : "OUTDATED",
        disk: `${fmt(data.diskSpace?.used || 0)}/${fmt((data.diskSpace?.used || 0) + (data.diskSpace?.available || 0))}`,
        quic: data.quicStatus === "OK" || data.quicStatus === "StatusOK" ? "ok" : data.quicStatus,
      };
    })
  );

  const down = results.filter((r) => r.status === "DOWN");
  return {
    status: down.length > 0 ? "WARN" : "OK",
    nodes: results
      .map((r) => (r.status === "DOWN" ? `${r.name}:DOWN` : `${r.name}:${r.disk}`))
      .join(" "),
    issues: down.length > 0 ? `${down.length} nodes down` : null,
  };
}

async function getPihole() {
  if (!PIHOLE_URL) return { status: "SKIP", reason: "not configured" };
  const base = PIHOLE_URL.replace(/\/+$/, "");

  // Authenticate
  const authRes = await fetchJSON(`${base}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: PIHOLE_PASSWORD }),
  });
  if (authRes._error || !authRes.session?.valid)
    return { status: "CRIT", error: "auth failed" };

  const sid = authRes.session.sid;
  const statsRes = await fetchJSON(`${base}/api/stats/summary`, {
    headers: { sid },
  });
  if (statsRes._error) return { status: "CRIT", error: statsRes._error };

  const q = statsRes.queries || {};
  const blocking = statsRes.blocking === "enabled";
  return {
    status: blocking ? "OK" : "WARN",
    blocking: blocking ? "ON" : "OFF",
    queries: `${q.total || 0} total, ${q.blocked || 0} blocked (${(q.percent_blocked || 0).toFixed(1)}%)`,
    clients: `${statsRes.clients?.total || 0} devices`,
    gravity: `${statsRes.gravity?.domains_being_blocked || 0} rules`,
  };
}

async function getOllama() {
  const psRes = await fetchJSON(`${OLLAMA_URL}/api/ps`);
  if (psRes._error) return { status: "CRIT", error: psRes._error };

  const models = psRes.models || [];
  if (models.length === 0) return { status: "WARN", info: "no models loaded" };

  const m = models[0];
  return {
    status: "OK",
    model: m.name,
    vram: fmt(m.size_vram),
    ctx: m.context_length,
    params: m.details?.parameter_size || "?",
  };
}

// ── Report Builder ─────────────────────────────────────────────────────────────

function buildReport(pve, swarm, storj, pihole, ollama) {
  const icon = (s) => (s === "OK" ? "✅" : s === "WARN" ? "⚠️" : s === "SKIP" ? "⏭️" : "❌");
  const lines = [];

  lines.push("═══ HOMELAB HEALTH CHECK ═══");
  lines.push("");

  // Proxmox
  lines.push(`${icon(pve.status)} PROXMOX: ${pve.status}`);
  if (pve.host) lines.push(`   ${pve.host} | CPU:${pve.cpu} RAM:${pve.ram}`);
  if (pve.guests) lines.push(`   Guests: ${pve.guests}${pve.stopped ? ` (stopped: ${pve.stopped})` : ""}`);
  if (pve.storage) lines.push(`   Storage: ${pve.storage}`);
  if (pve.error) lines.push(`   Error: ${pve.error}`);
  lines.push("");

  // Swarm
  lines.push(`${icon(swarm.status)} SWARM: ${swarm.status}`);
  if (swarm.nodes) lines.push(`   Nodes: ${swarm.nodes}`);
  if (swarm.services) lines.push(`   Svc: ${swarm.services}`);
  if (swarm.error) lines.push(`   Error: ${swarm.error}`);
  lines.push("");

  // Storj
  lines.push(`${icon(storj.status)} STORJ: ${storj.status}`);
  if (storj.nodes) lines.push(`   ${storj.nodes}`);
  if (storj.issues) lines.push(`   ⚠ ${storj.issues}`);
  lines.push("");

  // Pi-hole
  lines.push(`${icon(pihole.status)} PIHOLE: ${pihole.status}`);
  if (pihole.blocking) lines.push(`   Blocking: ${pihole.blocking} | ${pihole.queries}`);
  if (pihole.clients) lines.push(`   ${pihole.clients} | ${pihole.gravity}`);
  if (pihole.error) lines.push(`   Error: ${pihole.error}`);
  lines.push("");

  // Ollama
  lines.push(`${icon(ollama.status)} OLLAMA: ${ollama.status}`);
  if (ollama.model) lines.push(`   Model: ${ollama.model} | VRAM:${ollama.vram} | CTX:${ollama.ctx}`);
  if (ollama.info) lines.push(`   ${ollama.info}`);
  if (ollama.error) lines.push(`   Error: ${ollama.error}`);

  lines.push("");
  const statuses = [pve, swarm, storj, pihole, ollama].filter((s) => s.status !== "SKIP");
  const allOk = statuses.every((s) => s.status === "OK");
  lines.push(`═══ ${allOk ? "✅ ALL SYSTEMS NOMINAL" : "⚠️ ISSUES DETECTED"} ═══`);

  return lines.join("\n");
}

// ── MCP Server ─────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "mcp-sentinel",
  version: "1.0.0",
});

server.tool(
  "health_check",
  "Run a full infrastructure health check across all systems (Proxmox, Swarm, Storj, Pi-hole, Ollama). Returns a pre-formatted report.",
  {},
  async () => {
    const [pve, swarm, storj, pihole, ollama] = await Promise.all([
      getProxmox(),
      getSwarm(),
      getStorj(),
      getPihole(),
      getOllama(),
    ]);
    const report = buildReport(pve, swarm, storj, pihole, ollama);
    return { content: [{ type: "text", text: report }] };
  }
);

server.tool(
  "quick_status",
  "One-line status for each system. Faster than health_check.",
  {},
  async () => {
    const icon = (ok) => (ok ? "✅" : "❌");

    const checks = await Promise.all([
      // Proxmox: just ping the API
      PVE_HOST
        ? fetchJSON(`https://${PVE_HOST}:${PVE_PORT}/api2/json/version`, {
            headers: { Authorization: `PVEAPIToken=${PVE_TOKEN}=${PVE_SECRET}` },
          }).then((d) => (d._error ? "❌ PVE" : "✅ PVE"))
        : Promise.resolve("⏭️ PVE"),

      // Swarm: SSH and check node count
      SWARM_LEADER
        ? new Promise((resolve) => {
            const key = process.env.SWARM_KEY_PATH || `${process.env.HOME || "/root"}/.ssh/id_ed25519`;
            const user = process.env.SWARM_USER || "root";
            execCb(
              `ssh -o StrictHostKeyChecking=no -o ConnectTimeout=5 -i ${key} ${user}@${SWARM_LEADER} 'docker node ls -q | wc -l'`,
              { timeout: 10000 },
              (err, stdout) => resolve(err ? "❌ SWARM" : `✅ SWARM(${stdout.trim()}n)`)
            );
          })
        : Promise.resolve("⏭️ SWARM"),

      // Storj: ping first node
      STORJ_NODES.length > 0
        ? fetchJSON(`${STORJ_NODES[0].url}/api/sno/`).then((d) =>
            d._error ? "❌ STORJ" : `✅ STORJ(${STORJ_NODES.length}n)`
          )
        : Promise.resolve("⏭️ STORJ"),

      // Pi-hole: try auth
      PIHOLE_URL
        ? fetchJSON(`${PIHOLE_URL.replace(/\/+$/, "")}/api/auth`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: PIHOLE_PASSWORD }),
          }).then((d) => (d.session?.valid ? "✅ PIHOLE" : "❌ PIHOLE"))
        : Promise.resolve("⏭️ PIHOLE"),

      // Ollama: check ps
      fetchJSON(`${OLLAMA_URL}/api/ps`).then((d) =>
        d._error ? "❌ OLLAMA" : `✅ OLLAMA(${(d.models || []).length}m)`
      ),
    ]);

    return { content: [{ type: "text", text: checks.join(" | ") }] };
  }
);

// ── Start ──────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
