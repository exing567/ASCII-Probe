const TOKEN = new URLSearchParams(location.hash.replace(/^#\??/, "")).get("token") || "";
const NODE_ID = new URLSearchParams(location.hash.replace(/^#\??/, "")).get("node") || "";
const THEME = new URLSearchParams(location.hash.replace(/^#\??/, "")).get("theme") || "";
const RPC_PATH = "/nodeget/rpc";
const OFFLINE_AFTER_MS = 30_000;
const POLL_MS = 4_000;
const LATENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
const STATIC_FIELDS = ["cpu", "system"];
const SUMMARY_FIELDS = [
  "cpu_usage",
  "used_memory",
  "total_memory",
  "used_swap",
  "total_swap",
  "total_space",
  "available_space",
  "read_speed",
  "write_speed",
  "receive_speed",
  "transmit_speed",
  "total_received",
  "total_transmitted",
  "load_one",
  "load_five",
  "load_fifteen",
  "uptime",
  "tcp_connections",
  "udp_connections"
];
const META_KEYS = [
  "metadata_name",
  "metadata_location",
  "metadata_region",
  "metadata_virtualization",
  "metadata_provider",
  "metadata_asn",
  "metadata_order",
  "metadata_hidden"
];

const $ = (selector) => document.querySelector(selector);
const statusEl = $("[data-status]");
const gridEl = $("[data-node-grid]");
const eventEl = $("[data-event-log]");

if (THEME === "light") document.body.classList.add("light");

function box(title, lines, width = 112) {
  const head = `┌ ${title} `;
  const top = `${head}${"─".repeat(Math.max(1, width - head.length - 1))}┐`;
  const body = lines.map((line) => `│ ${pad(line, width - 4)} │`);
  return [top, ...body, `└${"─".repeat(width - 2)}┘`].join("\n");
}

function pad(value, size) {
  const text = String(value ?? "");
  return text.length >= size ? text.slice(0, size) : text + " ".repeat(size - text.length);
}

function leftRight(left, right, width) {
  const l = String(left ?? "");
  const r = String(right ?? "");
  return `${l}${" ".repeat(Math.max(1, width - l.length - r.length))}${r}`;
}

function bar(percent, width = 10) {
  const filled = Math.max(0, Math.min(width, Math.round((Number(percent) || 0) / 100 * width)));
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function trunc(value, size) {
  const text = String(value ?? "");
  return text.length > size ? `${text.slice(0, Math.max(0, size - 3))}...` : text;
}

async function rpc(method, params = {}, timeoutMs = 10_000) {
  if (!TOKEN) throw new Error("missing extension token");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(RPC_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        method,
        params: { token: TOKEN, ...params }
      }),
      signal: controller.signal
    });
    const data = await response.json();
    if (data.error) throw new Error(data.error.message || "NodeGet RPC error");
    return data.result;
  } finally {
    clearTimeout(timeout);
  }
}

async function snapshot() {
  const uuids = normalizeUuids(await rpc("nodeget-server_list_all_agent_uuid"));
  if (!uuids.length) return { nodes: [], events: [{ level: "INFO", message: "no NodeGet agents returned" }] };

  const [staticRows, summaryRows, networkRows, metaRows, latencyRows] = await Promise.all([
    rpc("agent_static_data_multi_last_query", { uuids, fields: STATIC_FIELDS }),
    rpc("agent_dynamic_summary_multi_last_query", { uuids, fields: SUMMARY_FIELDS }),
    rpc("agent_dynamic_data_multi_last_query", { uuids, fields: ["network"] }).catch(() => []),
    loadMetadata(uuids),
    loadLatency(uuids)
  ]);

  const staticMap = mapByUuid(staticRows);
  const summaryMap = mapByUuid(summaryRows);
  const networkMap = mapByUuid(networkRows);
  const metaMap = metaRows;
  const latencyMap = latencyRows;
  const nodes = uuids.map((uuid) => mapNode({
    uuid,
    staticRow: staticMap.get(uuid),
    summaryRow: summaryMap.get(uuid),
    networkRow: networkMap.get(uuid),
    meta: metaMap.get(uuid) || {},
    latencyRoutes: latencyMap.get(uuid) || []
  })).filter((node) => !node.hidden).sort((a, b) => a.order - b.order || a.hostname.localeCompare(b.hostname));

  return {
    nodes,
    events: [{ level: "INFO", message: `normalized ${nodes.length} NodeGet agent(s)` }]
  };
}

function normalizeUuids(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.uuids)) return result.uuids;
  return [];
}

function mapByUuid(rows) {
  return new Map((rows || []).filter((row) => row?.uuid).map((row) => [row.uuid, row]));
}

async function loadMetadata(uuids) {
  const namespace_key = uuids.flatMap((uuid) => META_KEYS.map((key) => ({ namespace: uuid, key })));
  if (!namespace_key.length) return new Map();
  const rows = await rpc("kv_get_multi_value", { namespace_key });
  const out = new Map();
  for (const row of rows || []) {
    if (!row?.namespace || !row.key || row.value == null) continue;
    if (!out.has(row.namespace)) out.set(row.namespace, {});
    out.get(row.namespace)[row.key] = row.value;
  }
  return out;
}

async function loadLatency(uuids) {
  const now = Date.now();
  const from = now - LATENCY_WINDOW_MS;
  const out = new Map();
  await Promise.all(uuids.map(async (uuid) => {
    const [ping, tcp] = await Promise.all([
      taskQuery(uuid, from, now, "ping").catch(() => []),
      taskQuery(uuid, from, now, "tcp_ping").catch(() => [])
    ]);
    out.set(uuid, mergeRoutes(normalizeLatency(ping, "ping"), normalizeLatency(tcp, "tcp_ping")));
  }));
  return out;
}

function taskQuery(uuid, from, now, type) {
  return rpc("task_query", {
    task_data_query: {
      condition: [{ uuid }, { timestamp_from_to: [from, now] }, { type }]
    }
  }, 20_000);
}

function normalizeLatency(rows, type) {
  const grouped = new Map();
  for (const row of rows || []) {
    const name = row.cron_source;
    if (!name || name === "unknown") continue;
    const result = row.task_event_result || {};
    const value = result[type] ?? result.latency ?? result.rtt;
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name).push({
      at: normalizeTime(row.timestamp),
      success: Boolean(row.success) && typeof value === "number",
      value: typeof value === "number" ? value : null
    });
  }
  return [...grouped.entries()].map(([name, samples]) => {
    samples.sort((a, b) => a.at - b.at);
    const good = samples.filter((item) => item.success && item.value != null);
    const latest = good.at(-1)?.value || 0;
    const avg = good.length ? average(good.map((item) => item.value)) : 0;
    const jitter = good.length > 1 ? average(good.slice(1).map((item, index) => Math.abs(item.value - good[index].value))) : 0;
    const loss = samples.length ? ((samples.length - good.length) / samples.length) * 100 : 0;
    return {
      name,
      type,
      rtt: Math.round(latest),
      avg: Math.round(avg),
      jitter: Number(jitter.toFixed(1)),
      loss: Number(loss.toFixed(1)),
      historySamples: downsample(good.map((item) => Math.round(item.value)), 48)
    };
  });
}

function mergeRoutes(pingRoutes, tcpRoutes) {
  const names = new Set(pingRoutes.map((route) => route.name));
  return [...pingRoutes, ...tcpRoutes.map((route) => ({
    ...route,
    name: names.has(route.name) ? `${route.name} TCP` : route.name
  }))].sort((a, b) => a.avg - b.avg || a.name.localeCompare(b.name));
}

function mapNode({ uuid, staticRow, summaryRow, networkRow, meta, latencyRoutes }) {
  const system = staticRow?.system || {};
  const cpu = staticRow?.cpu || {};
  const hostname = stringMeta(meta.metadata_name) || system.system_host_name || uuid.slice(0, 8).toUpperCase();
  const region = stringMeta(meta.metadata_region) || guessRegion(hostname);
  const location = stringMeta(meta.metadata_location) || regionName(region) || "unknown";
  const updatedAtMs = normalizeTime(summaryRow?.timestamp || staticRow?.timestamp || 0);
  const online = updatedAtMs > 0 && Date.now() - updatedAtMs <= OFFLINE_AFTER_MS;
  const totalSpace = Number(summaryRow?.total_space) || 0;
  const usedSpace = Math.max(0, totalSpace - (Number(summaryRow?.available_space) || 0));
  const totalReceived = Number(summaryRow?.total_received) || 0;
  const totalTransmitted = Number(summaryRow?.total_transmitted) || 0;
  const cpuUsage = percentValue(summaryRow?.cpu_usage);
  const ramUsage = percent(summaryRow?.used_memory, summaryRow?.total_memory);
  const driveUsage = percent(usedSpace, totalSpace);
  const latency = latencyRoutes.length ? Math.round(average(latencyRoutes.map((route) => route.rtt || route.avg || 0))) : 0;
  return {
    id: uuid,
    uuid,
    hostname,
    region,
    location,
    status: online ? "ONLINE" : "OFFLINE",
    latency,
    os: system.system_os_long_version || system.system_kernel_version || system.system_name || "unknown",
    cpuModel: cpu.per_core?.[0]?.brand || cpu.brand || "unknown cpu",
    virtualization: stringMeta(meta.metadata_virtualization) || system.virtualization || "unknown",
    provider: stringMeta(meta.metadata_provider) || "--",
    asn: stringMeta(meta.metadata_asn) || "--",
    kernel: system.system_kernel_version || system.system_long_os_version || system.system_os_long_version || "--",
    networkInterface: selectedNetworkInterface(networkRow?.network),
    tcpConnections: summaryRow?.tcp_connections ?? 0,
    udpConnections: summaryRow?.udp_connections ?? 0,
    cpu: cpuUsage,
    ram: ramUsage,
    drive: driveUsage,
    inbound: formatRate(summaryRow?.receive_speed || 0),
    outbound: formatRate(summaryRow?.transmit_speed || 0),
    networkTraffic: formatRate((Number(summaryRow?.receive_speed) || 0) + (Number(summaryRow?.transmit_speed) || 0)),
    trafficTotalIn: formatBytes(totalReceived),
    trafficTotalOut: formatBytes(totalTransmitted),
    uptime: formatUptime(summaryRow?.uptime || 0),
    updatedAgo: relativeAge(updatedAtMs),
    cpuLoad: [fixed(summaryRow?.load_one), fixed(summaryRow?.load_five), fixed(summaryRow?.load_fifteen)],
    memoryUsed: formatBytes(summaryRow?.used_memory || 0),
    memoryTotal: formatBytes(summaryRow?.total_memory || 0),
    swap: percent(summaryRow?.used_swap, summaryRow?.total_swap),
    swapUsed: formatBytes(summaryRow?.used_swap || 0),
    swapTotal: formatBytes(summaryRow?.total_swap || 0),
    diskUsed: formatBytes(usedSpace),
    diskTotal: formatBytes(totalSpace),
    diskReadIops: formatRate(summaryRow?.read_speed || 0),
    diskWriteIops: formatRate(summaryRow?.write_speed || 0),
    latencyRoutes,
    hidden: boolMeta(meta.metadata_hidden),
    order: finiteNumber(meta.metadata_order, 0)
  };
}

function renderHome(data) {
  const nodes = data.nodes;
  const online = nodes.filter((node) => node.status === "ONLINE").length;
  const offline = nodes.length - online;
  statusEl.textContent = [
    `[XJJ] ASCII PROBE  ${nodes.length} NODES  ${offline ? "CHECK OFFLINE NODES" : "ALL SYSTEMS OPERATIONAL"}  UPDATED ${new Date().toLocaleTimeString([], { hour12: false })}`,
    box("GLOBAL STATISTICS", [
      `TOTAL   ${nodes.length} │ ONLINE   ${online} │ OFFLINE   ${offline}`,
      `TOTAL TRAFFIC   ${formatBytes(nodes.reduce((sum, node) => sum + parseBytes(node.trafficTotalIn) + parseBytes(node.trafficTotalOut), 0))}`
    ])
  ].join("\n");
  gridEl.innerHTML = "";
  for (const node of nodes) {
    const card = document.createElement("pre");
    card.className = "node-card";
    card.tabIndex = 0;
    card.innerHTML = colorize(renderNodeCard(node));
    card.addEventListener("click", () => {
      const params = new URLSearchParams(location.hash.replace(/^#\??/, ""));
      params.set("node", node.uuid);
      location.hash = `?${params.toString()}`;
      renderDetails(data, node.uuid);
    });
    gridEl.appendChild(card);
  }
  eventEl.textContent = box("LIVE EVENTS", data.events.map((item) => `[${new Date().toLocaleTimeString([], { hour12: false })}] ${item.level} ${item.message}`));
}

function renderNodeCard(node) {
  const width = 44;
  const flag = flagForRegion(node.region);
  return [
    `┌ ${flag} ${trunc(node.hostname, 28)} ${"─".repeat(Math.max(1, width - node.hostname.length - 7))}┐`,
    `│ ${leftRight(`● ${node.status}`, `${node.latency || "--"} ms`, width - 4)} │`,
    `│ ${leftRight(node.location, node.virtualization, width - 4)} │`,
    `├${"─".repeat(width - 2)}┤`,
    `│ OS       ${leftRight(osBadge(node.os), trunc(node.os, 24), width - 13)} │`,
    `│ CPU   ${trunc(node.cpuModel, width - 10)} │`,
    `│ CPU    ${bar(node.cpu)} ${String(node.cpu).padStart(3)}%                     │`,
    `│ RAM    ${bar(node.ram)} ${String(node.ram).padStart(3)}%                     │`,
    `│ DRIVE  ${bar(node.drive)} ${String(node.drive).padStart(3)}%                     │`,
    `├${"─".repeat(width - 2)}┤`,
    `│ ${leftRight("NETWORK TRAFFIC", node.networkTraffic, width - 4)} │`,
    `│ ${leftRight("INBOUND", node.inbound, width - 4)} │`,
    `│ ${leftRight("OUTBOUND", node.outbound, width - 4)} │`,
    `│ ${leftRight("UPTIME", node.uptime, width - 4)} │`,
    `│ ${leftRight("UPDATED", node.updatedAgo, width - 4)} │`,
    `└${"─".repeat(width - 2)}┘`
  ].join("\n");
}

function renderDetails(data, uuid) {
  const node = data.nodes.find((item) => item.uuid === uuid) || data.nodes[0];
  if (!node) return renderHome(data);
  statusEl.textContent = `[XJJ] ASCII PROBE  ${data.nodes.length} NODES  DETAILS  UPDATED ${new Date().toLocaleTimeString([], { hour12: false })}`;
  gridEl.innerHTML = "";
  const detail = document.createElement("pre");
  detail.className = "ascii-block";
  detail.innerHTML = colorize([
    box(`< ${flagForRegion(node.region)} ${node.hostname} / SYSTEM`, [
      leftRight("Hostname", node.hostname, 42),
      leftRight("Location", `${flagForRegion(node.region)} ${node.location}`, 42),
      leftRight("Provider", node.provider, 42),
      leftRight("ASN", node.asn, 42),
      leftRight("CPU Model", trunc(node.cpuModel, 25), 42),
      leftRight("Kernel", trunc(node.kernel, 27), 42),
      leftRight("Virtual", node.virtualization, 42),
      leftRight("Uptime", node.uptime, 42),
      leftRight("Status", `● ${node.status}`, 42),
      leftRight("Last Update", node.updatedAgo, 42)
    ], 46),
    box("NETWORK TRAFFIC", [
      leftRight("Interface", node.networkInterface, 42),
      leftRight("TCP Conn", `${node.tcpConnections} active`, 42),
      leftRight("UDP Conn", `${node.udpConnections} active`, 42),
      leftRight("Download", node.inbound, 42),
      leftRight("Upload", node.outbound, 42),
      `Traffic Total  ↓ ${node.trafficTotalIn}`,
      `               ↑ ${node.trafficTotalOut}`
    ], 46),
    box("PERFORMANCE", [
      `CPU Usage      ${bar(node.cpu, 20)} ${String(node.cpu).padStart(3)}%`,
      `CPU Load       ${node.cpuLoad.join("     ")}`,
      "",
      `Memory Usage   ${bar(node.ram, 20)} ${String(node.ram).padStart(3)}%    ${node.memoryUsed} / ${node.memoryTotal}`,
      `Swap Usage     ${bar(node.swap, 20)} ${String(node.swap).padStart(3)}%    ${node.swapUsed} / ${node.swapTotal}`,
      "",
      `Disk Usage     ${bar(node.drive, 20)} ${String(node.drive).padStart(3)}%    ${node.diskUsed} / ${node.diskTotal}`,
      `Disk I/O       Read ${node.diskReadIops}     Write ${node.diskWriteIops}`
    ], 88),
    routeTable(node),
    latencyHistory(node)
  ].join("\n\n"));
  gridEl.appendChild(detail);
  eventEl.textContent = "";
}

function routeTable(node) {
  const rows = node.latencyRoutes.map((route) => {
    const status = route.loss > 0.5 || route.avg > 180 ? "Watch" : route.avg > 80 ? "Stable" : "Good";
    return `${pad(route.name, 20)}${String(route.rtt).padStart(5)}ms${String(route.avg).padStart(7)}ms${String(route.loss.toFixed(1)).padStart(7)}%${String(route.jitter.toFixed(1)).padStart(9)}ms   ${status}`;
  });
  return box("ROUTE QUALITY", [
    "Destination             RTT    Avg   Loss   Jitter    Status",
    ...rows
  ], 88);
}

function latencyHistory(node) {
  const route = node.latencyRoutes[0];
  if (!route) return box("LATENCY HISTORY (24H)", ["No ping/tcp_ping task result"], 88);
  const samples = route.historySamples.length ? route.historySamples : [route.rtt || route.avg || 0];
  const max = Math.max(1, ...samples);
  const bars = samples.map((value) => value >= max * 0.8 ? "─" : value >= max * 0.6 ? "-" : "_").join("");
  return box("LATENCY HISTORY (24H)", [
    route.name,
    `Current ${route.rtt}ms   Avg ${route.avg}ms   Max ${max}ms   Loss ${route.loss.toFixed(1)}%`,
    bars
  ], 88);
}

function colorize(text) {
  return text
    .replace(/● ONLINE/g, '<span class="ok">● ONLINE</span>')
    .replace(/● OFFLINE/g, '<span class="bad">● OFFLINE</span>')
    .replace(/Watch/g, '<span class="warn">Watch</span>');
}

async function refresh() {
  try {
    const data = await snapshot();
    if (NODE_ID || new URLSearchParams(location.hash.replace(/^#\??/, "")).get("node")) {
      renderDetails(data, new URLSearchParams(location.hash.replace(/^#\??/, "")).get("node") || NODE_ID);
    } else {
      renderHome(data);
    }
  } catch (error) {
    statusEl.textContent = box("PANEL STATE", [
      leftRight("ERROR", sanitizeError(error), 108),
      "Check extension token permissions and NodeGet RPC availability."
    ]);
    gridEl.innerHTML = "";
    eventEl.textContent = "";
  }
}

function sanitizeError(error) {
  return String(error?.message || error || "unknown")
    .replace(/([A-Za-z0-9_-]{6,})[:|][A-Za-z0-9_./+=-]{8,}/g, "$1:[redacted]")
    .replace(/\b(token|secret|password|authorization)\b\s*[=:]\s*[^,\s}\"']+/gi, "$1=[redacted]")
    .slice(0, 140);
}

function normalizeTime(value) {
  const n = Number(value);
  if (Number.isFinite(n)) return n < 10_000_000_000 ? n * 1000 : n;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function percent(used, total) {
  const u = Number(used);
  const t = Number(total);
  return t > 0 ? Math.max(0, Math.min(100, Math.round((u / t) * 100))) : 0;
}

function percentValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n <= 1 ? n * 100 : n)));
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function downsample(values, size) {
  if (values.length <= size) return values;
  const step = values.length / size;
  return Array.from({ length: size }, (_, index) => {
    const start = Math.floor(index * step);
    const end = Math.max(start + 1, Math.floor((index + 1) * step));
    return Math.max(...values.slice(start, end));
  });
}

function fixed(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : "0.00";
}

function finiteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function stringMeta(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function boolMeta(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

function formatRate(bytesPerSecond) {
  const bps = Math.max(0, Number(bytesPerSecond) || 0) * 8;
  if (bps >= 1_000_000_000) return `${(bps / 1_000_000_000).toFixed(2)} Gbps`;
  if (bps >= 1_000_000) return `${Math.round(bps / 1_000_000)} Mbps`;
  if (bps >= 1_000) return `${Math.round(bps / 1_000)} Kbps`;
  return `${Math.round(bps)} bps`;
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1_099_511_627_776) return `${(n / 1_099_511_627_776).toFixed(2)} TB`;
  if (n >= 1_073_741_824) return `${(n / 1_073_741_824).toFixed(2)} GB`;
  if (n >= 1_048_576) return `${Math.round(n / 1_048_576)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

function parseBytes(value) {
  const text = String(value || "");
  const n = Number.parseFloat(text);
  if (!Number.isFinite(n)) return 0;
  if (text.includes("TB")) return n * 1_099_511_627_776;
  if (text.includes("GB")) return n * 1_073_741_824;
  if (text.includes("MB")) return n * 1_048_576;
  if (text.includes("KB")) return n * 1024;
  return n;
}

function formatUptime(seconds) {
  const n = Math.max(0, Number(seconds) || 0);
  const days = Math.floor(n / 86400);
  const hours = Math.floor((n % 86400) / 3600);
  return `${days}d ${String(hours).padStart(2, "0")}h`;
}

function relativeAge(timeMs) {
  const diff = Math.max(0, Date.now() - timeMs);
  if (diff < 60_000) return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  return `${Math.round(diff / 3_600_000)}h ago`;
}

function selectedNetworkInterface(network) {
  const interfaces = Array.isArray(network?.interfaces) ? network.interfaces : [];
  const candidates = interfaces.filter((item) => item?.interface_name && !/^(lo|docker|veth|br|cni|flannel|virbr|vmbr|tap)/.test(item.interface_name));
  return (candidates[0] || interfaces[0])?.interface_name || "summary";
}

function guessRegion(hostname) {
  const value = String(hostname || "").toUpperCase();
  if (value.includes("HK")) return "HK";
  if (value.includes("JP")) return "JP";
  if (value.includes("SG")) return "SG";
  if (value.includes("US") || value.includes("SJC") || value.includes("LAX")) return "US";
  return "UN";
}

function regionName(region) {
  return {
    HK: "Hong Kong",
    JP: "Tokyo",
    SG: "Singapore",
    US: "United States",
    DE: "Germany",
    GB: "United Kingdom",
    CN: "China"
  }[String(region || "").toUpperCase()] || "";
}

function flagForRegion(region) {
  return {
    HK: "🇭🇰",
    JP: "🇯🇵",
    SG: "🇸🇬",
    US: "🇺🇸",
    DE: "🇩🇪",
    GB: "🇬🇧",
    CN: "🇨🇳",
    KR: "🇰🇷"
  }[String(region || "").toUpperCase()] || "◇";
}

function osBadge(os) {
  const value = String(os || "").toLowerCase();
  if (value.includes("debian")) return "◆ DEB";
  if (value.includes("ubuntu")) return "● UBU";
  if (value.includes("centos")) return "■ CEN";
  if (value.includes("rocky")) return "◆ RKY";
  if (value.includes("freebsd")) return "◇ BSD";
  return "◇ OS";
}

refresh();
setInterval(refresh, POLL_MS);
