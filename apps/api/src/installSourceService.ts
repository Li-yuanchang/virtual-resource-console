import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { Client } from "ssh2";
import type { ConnectConfig, SFTPWrapper } from "ssh2";
import {
  buildCentosLvmPartitioning,
  buildCentosPackageSelection,
  buildRedHatPlainPartitioning,
  isRocky9Image,
  isRedHatFamilyImage,
} from "./centosKickstart.js";
import { getVrcDataFile } from "./appPaths.js";
import { markProvisionTaskStep, updateProvisionTaskVm } from "./provisionTaskStore.js";
import type { IpPoolConfig, ProviderType, VmProvisionInstallSourceRef, VmProvisionPlanItem, VmProvisionRequest, XenConnectionInput } from "./types.js";
import {
  buildLegacyCentosKickstartPost,
  buildRocky9KickstartPost,
  releaseSourceIsoMount,
  resolveXenInstallMediaMode,
  type XenInstallMediaMode,
} from "./xenserverUnattendedIso.js";

// XenServer 安装源编排：在目标物理机上按任务租约发布 ks.cfg/repo，并负责端口和残留清理。
interface InstallSourceRecord {
  id: string;
  taskId: string;
  providerType: ProviderType;
  connection: XenConnectionInput;
  sourceIsoId: string;
  sourceIsoName: string;
  installMediaMode: XenInstallMediaMode;
  vm: VmProvisionPlanItem;
  ipPool: IpPoolConfig;
  repoUrl: string;
  ksUrl: string;
  installedUrl: string;
  xenHostPort?: string;
  sourceInfo?: XenSourceIsoInfo;
  createdAt: string;
  fetchedKickstart: boolean;
  startedPackageInstall: boolean;
  packageTotal?: number;
  packageDone: number;
  packagePaths: Set<string>;
  completedGuestInstall: boolean;
}

interface XenSourceIsoInfo {
  srUuid: string;
  location: string;
  remotePath: string;
  mountDir: string;
  sourceType: "iso-library" | "host-dvd";
}

export interface XenInstallHostAddressCandidate {
  ip: string;
  management: boolean;
}

export interface XenProvisioningNetworkProbe {
  status: "reachable" | "route-only" | "unreachable";
  message: string;
  installHost?: string;
  routeAvailable: boolean;
  gatewayReachable: boolean;
  respondingTarget?: string;
}

/** Result of layer-2 (ARP) occupancy probing for candidate VM addresses on a XenServer host. */
export interface XenIpArpProbeResult {
  status: "checked" | "skipped";
  occupiedIps: string[];
  message: string;
  installHost?: string;
  probeInterface?: string;
}

const installSourceRecords = new Map<string, InstallSourceRecord>();
const xenHostInstallLeases = new Map<string, { connection: XenConnectionInput; port: string; sourceIds: string[]; vmCidr?: string }>();
const cacheRoot = getVrcDataFile("install-source-cache");
const xenHostInstallSourceStartPort = process.env.VRC_XEN_HOST_INSTALL_SOURCE_PORT?.trim() || "3988";
const xenHostInstallSourcePortCount = Number(process.env.VRC_XEN_HOST_INSTALL_SOURCE_PORT_COUNT ?? "20");
const xenHostInstallSourceRoot = process.env.VRC_XEN_HOST_INSTALL_SOURCE_ROOT?.trim() || "/var/run/vrc-install-source";

export function buildXenInstalledHook(vmName: string): string {
  return [
    "#!/bin/sh",
    "set -e",
    `vm_name='${escapeShellValue(vmName)}'`,
    'vm_uuid="$(xe vm-list name-label="$vm_name" --minimal 2>/dev/null | tr "," " " | awk \'{print $1}\')"',
    // 系统已装完并回调时按名字找不到 VM，说明 VM 在安装收尾前被删除或改名。
    // 输出带标记的诊断信息，便于从安装源日志直接定位（此前只有一句"未找到已安装 VM"，界面上看不到）。
    '[ -n "$vm_uuid" ] || { echo "VRC_INSTALL_HOOK_ERROR=vm_missing 未找到已安装 VM：$vm_name（疑似 VM 在安装完成前被删除或改名，导致无法切换为硬盘启动）" >&2; exit 6; }',
    // 装完切回"硬盘优先"：安装期是 cd（光驱优先），维持 cd 会在重启后再次进入安装器并重新分区。
    'xe vm-param-set uuid="$vm_uuid" HVM-boot-params:order=dc >/dev/null',
    'tools_iso=""',
    'for candidate in $(xe cd-list --minimal 2>/dev/null | tr "," " "); do',
    '  label="$(xe vdi-param-get uuid="$candidate" param-name=name-label 2>/dev/null | tr -d "\\r\\n")"',
    '  if [ "$label" = "xs-tools.iso" ] || [ "$label" = "guest-tools.iso" ]; then tools_iso="$candidate"; break; fi',
    'done',
    'cd_vbd="$(xe vbd-list vm-uuid="$vm_uuid" type=CD --minimal 2>/dev/null | tr "," " " | awk \'{print $1}\')"',
    'if [ -n "$tools_iso" ]; then',
    '  if [ -n "$cd_vbd" ]; then',
    '    current_vdi="$(xe vbd-param-get uuid="$cd_vbd" param-name=vdi-uuid 2>/dev/null | tr -d "\\r\\n")"',
    '    if [ "$current_vdi" != "$tools_iso" ]; then',
    '      xe vbd-eject uuid="$cd_vbd" >/dev/null 2>&1 || { xe vbd-unplug uuid="$cd_vbd" force=true >/dev/null 2>&1 || true; xe vbd-eject uuid="$cd_vbd" >/dev/null 2>&1 || true; }',
    '      xe vbd-insert uuid="$cd_vbd" vdi-uuid="$tools_iso" >/dev/null',
    '    fi',
    '  else',
    '    cd_vbd="$(xe vbd-create vm-uuid="$vm_uuid" vdi-uuid="$tools_iso" device=3 bootable=false mode=RO type=CD)"',
    '  fi',
    '  attached="$(xe vbd-param-get uuid="$cd_vbd" param-name=currently-attached 2>/dev/null | tr -d "\\r\\n")"',
    '  [ "$attached" = "true" ] || xe vbd-plug uuid="$cd_vbd" >/dev/null 2>&1 || true',
    '  xe vm-param-set uuid="$vm_uuid" other-config:vrc-tools-media-ready=true >/dev/null 2>&1 || true',
    'elif [ -n "$cd_vbd" ]; then',
    '  # 没有 Tools 光盘时必须弹出安装 ISO，否则重启会被光驱里的安装盘再次引导进安装器。',
    '  xe vbd-eject uuid="$cd_vbd" >/dev/null 2>&1 || { xe vbd-unplug uuid="$cd_vbd" force=true >/dev/null 2>&1 || true; xe vbd-eject uuid="$cd_vbd" >/dev/null 2>&1 || true; }',
    'fi',
    'xe vm-param-set uuid="$vm_uuid" other-config:vrc-install-complete=true >/dev/null 2>&1 || true',
  ].join("\n");
}

export function xenInstallRebootDirective(sourceType: "iso-library" | "host-dvd"): "reboot" | "reboot --eject" {
  return sourceType === "host-dvd" ? "reboot" : "reboot --eject";
}

export function registerInstallSourceRoutes(server: FastifyInstance): void {
  // 保留兼容路由用于已有调用；XenServer 创建链路只使用目标物理机任务级安装源。
  server.get("/api/provisioning/install-source/:sourceId/ks.cfg", async (request, reply) => {
    const source = findInstallSource(getSourceId(request.params));
    if (!source) return reply.status(404).send({ message: "安装源不存在或已过期。" });
    reply.header("cache-control", "no-store");
    reply.type("text/plain; charset=utf-8");
    if (!source.fetchedKickstart) {
      source.fetchedKickstart = true;
      markProvisionTaskStep(source.taskId, "fetch-source", "success", "安装器已拉取 Kickstart 配置");
      markProvisionTaskStep(source.taskId, "install-guest", "running", "系统安装器正在读取软件包");
      updateProvisionTaskVm(source.taskId, source.vm.name, {
        status: "running",
        currentStep: "install-guest",
        message: "安装器已拉取 Kickstart 配置",
      });
    }
    return buildKickstart(source);
  });

  server.get("/api/provisioning/install-source/:sourceId/installed", async (request, reply) => {
    const source = findInstallSource(getSourceId(request.params));
    if (!source) return reply.status(404).send({ message: "安装源不存在或已过期。" });
    if (!source.completedGuestInstall) {
      await switchXenVmToDiskBoot(source);
      source.completedGuestInstall = true;
      markProvisionTaskStep(source.taskId, "install-guest", "success", "系统安装完成，已切换硬盘启动并准备 Tools");
      markProvisionTaskStep(source.taskId, "wait-network", "running", "等待系统盘启动并开放 SSH");
      updateProvisionTaskVm(source.taskId, source.vm.name, {
        status: "running",
        currentStep: "wait-network",
        message: "已切换硬盘启动并挂载 Tools，等待 SSH",
      });
    }
    return reply.status(204).send();
  });

  server.get("/api/provisioning/install-source/:sourceId/repo", async (request, reply) => {
    const source = findInstallSource(getSourceId(request.params));
    if (!source) return reply.status(404).send({ message: "安装源不存在或已过期。" });
    return sendRepoFile(source, ".treeinfo", request, reply);
  });

  server.get("/api/provisioning/install-source/:sourceId/repo/*", async (request, reply) => {
    const source = findInstallSource(getSourceId(request.params));
    if (!source) return reply.status(404).send({ message: "安装源不存在或已过期。" });
    const repoPath = getWildcardPath(request.params);
    return sendRepoFile(source, repoPath, request, reply);
  });
}

export async function publishXenInstallSources(input: {
  connection: XenConnectionInput;
  request: VmProvisionRequest;
  taskId: string;
}): Promise<VmProvisionRequest> {
  if (!shouldUseXenKickstart(input.request)) return input.request;
  if (!input.request.isoId) throw new Error("XenServer Kickstart 安装需要系统 ISO。");
  const sourceInfo = await readXenSourceIsoInfo(input.connection, input.request.isoId);
  const installMediaMode = sourceInfo.sourceType === "host-dvd" ? "native-http" : resolveXenInstallMediaMode();
  const hostLease = await allocateXenHostInstallSource(input.connection, input.request, input.taskId);
  if (!hostLease) {
    throw new Error("目标 XenServer 物理机没有可用于发布任务级安装源的 IPv4 地址。");
  }
  const planItems: VmProvisionPlanItem[] = [];
  for (const [index, vm] of input.request.planItems.entries()) {
    // 每台 VM 使用独立安装源 ID，便于后续按任务追踪、清理和审计。
    const id = `${input.taskId}-${index + 1}-${randomUUID().slice(0, 8)}`;
    const sourceBaseUrl = hostLease.baseUrl;
    const repoUrl = `${sourceBaseUrl}/${encodeURIComponent(id)}/repo`;
    const ksUrl = `${sourceBaseUrl}/${encodeURIComponent(id)}/ks.cfg`;
    const installedUrl = `${sourceBaseUrl}/${encodeURIComponent(id)}/installed`;
    const record: InstallSourceRecord = {
      id,
      taskId: input.taskId,
      providerType: "xenserver",
      connection: input.connection,
      sourceIsoId: input.request.isoId ?? "",
      sourceIsoName: input.request.isoName ?? "",
      installMediaMode,
      vm,
      ipPool: input.request.ipPool,
      repoUrl,
      ksUrl,
      installedUrl,
      xenHostPort: hostLease.port,
      sourceInfo,
      createdAt: new Date().toISOString(),
      fetchedKickstart: false,
      startedPackageInstall: false,
      packageDone: 0,
      packagePaths: new Set<string>(),
      completedGuestInstall: false,
    };
    installSourceRecords.set(id, record);
    xenHostInstallLeases.get(input.taskId)?.sourceIds.push(id);
    await publishKickstartToXenHost(input.connection, record);
    planItems.push({
      ...vm,
      installSource: {
        id,
        taskId: input.taskId,
        repoUrl,
        ksUrl,
        installedUrl,
      },
    });
  }
  return {
    ...input.request,
    planItems,
  };
}

export async function cleanupXenInstallSources(taskId: string): Promise<void> {
  const lease = xenHostInstallLeases.get(taskId);
  const sources = Array.from(installSourceRecords.values()).filter((source) => source.taskId === taskId);
  const sourceIds = sources.map((source) => source.id);
  for (const sourceId of sourceIds) {
    installSourceRecords.delete(sourceId);
  }
  if (!lease) return;
  xenHostInstallLeases.delete(taskId);
  await cleanupXenHostInstallSource(lease.connection, taskId, lease.port, Array.from(new Set([...lease.sourceIds, ...sourceIds])), lease.vmCidr).catch(() => undefined);
  // 源 ISO 的 loop 挂载是整个安装过程的 repo 来源（$sourceId/repo 是指向它的软链接），
  // 必须在安装结束后才释放，不能在 create-vm 阶段提前卸载，否则安装器拉包会 404。
  const mountDirs = new Set(sources.map((source) => source.sourceInfo?.mountDir).filter(Boolean) as string[]);
  for (const mountDir of mountDirs) {
    await releaseSourceIsoMount(lease.connection, { mountDir });
  }
}

export function shouldUseXenKickstart(request: VmProvisionRequest): boolean {
  const sourceName = `${request.isoName ?? ""} ${request.templateName ?? ""} ${request.isoId ?? ""}`.toLowerCase();
  return (
    request.providerType === "xenserver" &&
    request.sourceType === "iso" &&
    isRedHatFamilyImage(sourceName) &&
    ["http-boot-iso", "cdrom-http-ks", "native-http"].includes(resolveXenInstallMediaMode())
  );
}

async function allocateXenHostInstallSource(
  connection: XenConnectionInput,
  request: VmProvisionRequest,
  taskId: string,
): Promise<{ baseUrl: string; port: string } | undefined> {
  if (!request.hostId) return undefined;
  const existingLease = xenHostInstallLeases.get(taskId);
  if (existingLease) {
    const installHost = await resolveXenHostInstallHost(connection, request);
    return installHost ? { baseUrl: `http://${installHost}:${existingLease.port}`, port: existingLease.port } : undefined;
  }
  const installHost = await resolveXenHostInstallHost(connection, request);
  if (!installHost) return undefined;
  const port = await allocateXenHostInstallSourcePort(connection, taskId);
  xenHostInstallLeases.set(taskId, { connection, port, sourceIds: [], vmCidr: request.ipPool.cidr?.trim() || undefined });
  return { baseUrl: `http://${installHost}:${port}`, port };
}

async function resolveXenHostInstallHost(connection: XenConnectionInput, request: VmProvisionRequest): Promise<string | undefined> {
  if (!request.hostId) return undefined;
  return findXenHostIpInVmNetwork(connection, request.hostId, request.ipPool.cidr, request.planItems.map((item) => item.ip)).catch(() => undefined);
}

async function allocateXenHostInstallSourcePort(connection: XenConnectionInput, taskId: string): Promise<string> {
  const output = await runRemoteCommand(
    connection,
    buildXenHostPortAllocationScript(taskId, Array.from(xenHostInstallLeases.keys()), xenHostInstallSourceStartPort, xenHostInstallSourcePortCount),
    45000,
    "allocate-xen-host-install-source-port",
  );
  const line = output.split(/\r?\n/).find((item) => item.startsWith("PORT\t"));
  const port = line?.split("\t")[1];
  if (!port) throw new Error("未能分配 XenServer Kickstart HTTP 端口。");
  return port;
}

async function findXenHostIpInVmNetwork(connection: XenConnectionInput, hostId: string, cidr: string | undefined, vmIps: string[]): Promise<string | undefined> {
  const output = await runRemoteCommand(
    connection,
    [
      `host_uuid='${escapeShellValue(hostId)}'`,
      'for pif_uuid in $(xe pif-list host-uuid="$host_uuid" --minimal 2>/dev/null | tr "," " "); do',
      '  device="$(xe pif-param-get uuid="$pif_uuid" param-name=device 2>/dev/null | tr -d "[:space:]")"',
      '  ip="$(xe pif-param-get uuid="$pif_uuid" param-name=IP 2>/dev/null | tr -d "[:space:]")"',
      '  management="$(xe pif-param-get uuid="$pif_uuid" param-name=management 2>/dev/null | tr -d "[:space:]")"',
      '  [ -n "$ip" ] && [ "$ip" != "<notindatabase>" ] && [ "$ip" != "<notinatabase>" ] && printf "IP\\t%s\\t%s\\n" "$ip" "$management"',
      '  for iface in "$device" "xenbr${device#eth}"; do',
      '    [ -n "$iface" ] || continue',
      '    ip -4 -o addr show dev "$iface" 2>/dev/null | awk \'{ split($4, a, "/"); if (a[1] != "") printf "IP\\t%s\\tfalse\\n", a[1] }\'',
      '  done',
      'done',
    ].join("\n"),
    45000,
    "find-xen-host-ip-in-vm-network",
  );
  const candidates = output
    .split(/\r?\n/)
    .filter((line) => line.startsWith("IP\t"))
    .map((line) => {
      const [, ip, management] = line.split("\t");
      return { ip, management: management === "true" };
    });
  return selectXenInstallHostAddress(candidates, cidr, vmIps);
}

/** Checks the target XenServer host route and ICMP reachability without changing host network state. */
export async function probeXenProvisioningNetwork(input: {
  connection: XenConnectionInput;
  hostId: string;
  cidr: string;
  gateway: string;
  sampleIp: string;
  occupiedIps: string[];
}): Promise<XenProvisioningNetworkProbe> {
  const installHost = await findXenHostIpInVmNetwork(input.connection, input.hostId, input.cidr, [input.sampleIp]);
  if (!installHost) {
    return {
      status: "unreachable",
      message: "目标 XenServer 物理机没有可用于发布安装源的 IPv4 地址。",
      routeAvailable: false,
      gatewayReachable: false,
    };
  }
  if (isXenInstallHostInProvisioningNetwork(installHost, input.cidr)) {
    return {
      status: "reachable",
      message: `目标宿主机 ${installHost} 与 ${input.cidr} 处于同一网段，已直接通过网络校验。`,
      installHost,
      routeAvailable: true,
      gatewayReachable: false,
    };
  }
  const pingTargets = Array.from(
    new Set([
      input.gateway,
      ...input.occupiedIps.filter((ip) => isIpv4(ip) && cidrContainsIp(input.cidr, ip)),
    ].filter(isIpv4)),
  ).slice(0, 4);
  const output = await runRemoteCommand(
    input.connection,
    [
      `route_target='${escapeShellValue(input.sampleIp)}'`,
      `ping_targets='${escapeShellValue(pingTargets.join(" "))}'`,
      'if ip route get "$route_target" >/dev/null 2>&1; then printf "ROUTE\\ttrue\\n"; else printf "ROUTE\\tfalse\\n"; fi',
      'if command -v ping >/dev/null 2>&1; then',
      '  for target in $ping_targets; do',
      '    if ping -c 1 -W 1 "$target" >/dev/null 2>&1; then printf "PING\\t%s\\n" "$target"; fi',
      '  done',
      'fi',
    ].join("\n"),
    15000,
    "probe-xen-provisioning-network",
  );
  const routeAvailable = output.split(/\r?\n/).some((line) => line === "ROUTE\ttrue");
  const respondingTarget = output
    .split(/\r?\n/)
    .find((line) => line.startsWith("PING\t"))
    ?.split("\t")[1];
  const gatewayReachable = output.split(/\r?\n/).some((line) => line === `PING\t${input.gateway}`);
  return summarizeXenProvisioningNetworkProbe({
    cidr: input.cidr,
    sampleIp: input.sampleIp,
    installHost,
    routeAvailable,
    gatewayReachable,
    respondingTarget,
  });
}

/**
 * Probes candidate VM IPs for link-layer occupancy by running ARP requests on the XenServer host.
 *
 * ICMP ping cannot prove an address is free: a device that simply drops ICMP (firewalled host, or a
 * guest on another virtualization platform) never answers ping, so ping-only checks report "free"
 * and the create proceeds into an IP conflict. ARP is answered by any live NIC at layer 2, so it is
 * the reliable occupancy signal. Requests are broadcast from the host bridge that owns the VM
 * network, which is the same broadcast domain the VM will join.
 */
export async function probeXenIpArpConflicts(input: {
  connection: XenConnectionInput;
  hostId: string;
  cidr: string;
  candidateIps: string[];
}): Promise<XenIpArpProbeResult> {
  const candidates = Array.from(new Set(input.candidateIps.filter(isIpv4)));
  if (!candidates.length) return { status: "skipped", occupiedIps: [], message: "没有可探测的 IP。" };
  const installHost = await findXenHostIpInVmNetwork(input.connection, input.hostId, input.cidr, candidates);
  if (!installHost) {
    return { status: "skipped", occupiedIps: [], message: "目标 XenServer 物理机没有可用于 ARP 探测的 IPv4 地址。" };
  }
  // 选择承载目标网段的宿主机接口：同网段时直接用该地址所在网桥，否则交给内核选路。
  const probeInterface = await resolveArpProbeInterface(input.connection, installHost);
  const script = buildXenIpArpProbeScript({ candidates, probeInterface });
  const output = await runRemoteCommand(input.connection, script, 60000, "probe-xen-ip-arp-conflicts");
  const parsed = parseXenIpArpProbeOutput(output);
  if (parsed.status === "skipped") {
    return { status: "skipped", occupiedIps: [], message: parsed.message };
  }
  return {
    status: "checked",
    occupiedIps: parsed.occupiedIps,
    installHost,
    probeInterface: probeInterface || undefined,
    message: parsed.occupiedIps.length
      ? `以下 IP 在二层已被占用：${parsed.occupiedIps.join("、")}`
      : "候选 IP 在二层均无应答",
  };
}

/**
 * Builds the remote shell script that classifies each candidate address as OCCUPIED or FREE.
 *
 * Extracted so the decision contract stays unit-testable: the script must only report OCCUPIED on a
 * fresh ARP reply from the probed address itself. Regression context — a free address was blocked
 * because the probe trusted weak signals: a residual `STALE` neighbour entry left over from earlier
 * traffic, and a bare "Unicast reply" match that also fires for replies belonging to other hosts on
 * the shared bridge.
 *
 * @param input candidate IPv4 addresses and the host interface carrying the VM network, when known
 * @return the shell script to run on the XenServer host
 */
export function buildXenIpArpProbeScript(input: { candidates: string[]; probeInterface: string }): string {
  return [
    `probe_iface='${escapeShellValue(input.probeInterface)}'`,
    `probe_ips='${escapeShellValue(input.candidates.join(" "))}'`,
    'has_arping=false',
    'if command -v arping >/dev/null 2>&1; then has_arping=true; fi',
    'for ip in $probe_ips; do',
    '  occupied=false',
    '  # 先清掉该地址的历史邻居表项：残留的 STALE 记录来自很久以前的通信，',
    '  # 不代表此刻仍有主机应答，必须先丢弃再重新观测。',
    '  if [ -n "$probe_iface" ]; then',
    '    ip neigh del "$ip" dev "$probe_iface" 2>/dev/null || true',
    '  else',
    '    ip neigh del "$ip" 2>/dev/null || true',
    '  fi',
    '  if [ "$has_arping" = "true" ]; then',
    '    # -c 2 兼顾速度与丢包：单包偶发丢失不应误判为空闲。',
    '    # 必须匹配 "Unicast reply from <ip>"：网桥是共享广播域，arping 的原始输出里',
    '    # 可能夹带其他主机的应答，只匹配 "Unicast reply" 会把空闲地址误判为占用。',
    '    # 用 grep -F 固定串匹配，避免 IP 里的点被当作正则通配符。',
    '    if [ -n "$probe_iface" ]; then',
    '      if arping -c 2 -w 2 -I "$probe_iface" "$ip" 2>/dev/null | grep -qF "Unicast reply from $ip"; then occupied=true; fi',
    '    else',
    '      if arping -c 2 -w 2 "$ip" 2>/dev/null | grep -qF "Unicast reply from $ip"; then occupied=true; fi',
    '    fi',
    '  fi',
    '  # arping 不可用时退回邻居表判断，但只认刚建立的强状态：',
    '  # REACHABLE 表示近期收到过该地址的应答，DELAY/PROBE 表示内核正在确认。',
    '  # 不能把 STALE 当占用：Linux 的 STALE 只是"久未确认"，主机下线后会长期保留，',
    '  # 空闲地址会因此被误判为已占用并阻断创建。',
    '  if [ "$occupied" = "false" ]; then',
    '    if ip neigh show "$ip" 2>/dev/null | grep -qE "REACHABLE|DELAY|PROBE"; then occupied=true; fi',
    '  fi',
    '  if [ "$occupied" = "true" ]; then printf "OCCUPIED\\t%s\\n" "$ip"; else printf "FREE\\t%s\\n" "$ip"; fi',
    'done',
  ].join("\n");
}

/**
 * Parses the classification lines emitted by {@link buildXenIpArpProbeScript}.
 *
 * @param output raw stdout from the remote probe script
 * @return occupied addresses, or a skipped result when the script produced no classification
 */
export function parseXenIpArpProbeOutput(output: string):
  | { status: "checked"; occupiedIps: string[] }
  | { status: "skipped"; occupiedIps: string[]; message: string } {
  const lines = output.split(/\r?\n/);
  const occupiedIps = lines
    .filter((line) => line.startsWith("OCCUPIED\t"))
    .map((line) => line.split("\t")[1])
    .filter(Boolean);
  const probedIps = lines
    .filter((line) => line.startsWith("OCCUPIED\t") || line.startsWith("FREE\t"))
    .map((line) => line.split("\t")[1])
    .filter(Boolean);
  if (!probedIps.length) {
    return { status: "skipped", occupiedIps: [], message: "ARP 探测未返回结果，跳过该检查。" };
  }
  return { status: "checked", occupiedIps };
}

/** Picks the host interface whose bridge carries the provisioning network, falling back to kernel routing. */
async function resolveArpProbeInterface(connection: XenConnectionInput, installHost: string): Promise<string> {
  const output = await runRemoteCommand(
    connection,
    [
      `target_ip='${escapeShellValue(installHost)}'`,
      'iface="$(ip -4 -o addr show 2>/dev/null | awk -v ip="$target_ip" \'{ split($4, a, "/"); if (a[1] == ip) { print $2; exit } }\')"',
      '[ -n "$iface" ] && printf "IFACE\\t%s\\n" "$iface"',
    ].join("\n"),
    15000,
    "resolve-arp-probe-interface",
  );
  return output.split(/\r?\n/).find((line) => line.startsWith("IFACE\t"))?.split("\t")[1] ?? "";
}

/** Returns whether the selected XenServer host address already belongs to the VM provisioning network. */
export function isXenInstallHostInProvisioningNetwork(installHost: string, cidr: string): boolean {
  return cidrContainsIp(cidr, installHost);}

/** Converts route and ICMP evidence into the creation policy used by the API and UI. */
export function summarizeXenProvisioningNetworkProbe(input: {
  cidr: string;
  sampleIp: string;
  installHost: string;
  routeAvailable: boolean;
  gatewayReachable: boolean;
  respondingTarget?: string;
}): XenProvisioningNetworkProbe {
  if (!input.routeAvailable) {
    return {
      status: "unreachable",
      message: `目标宿主机 ${input.installHost} 未找到到 ${input.sampleIp} 的路由，请检查 IP 池 CIDR、网关和物理网络。`,
      installHost: input.installHost,
      routeAvailable: false,
      gatewayReachable: input.gatewayReachable,
    };
  }
  if (input.respondingTarget) {
    return {
      status: "reachable",
      message: `目标宿主机 ${input.installHost} 可路由至 ${input.cidr}，${input.respondingTarget} Ping 有响应。`,
      installHost: input.installHost,
      routeAvailable: true,
      gatewayReachable: input.gatewayReachable,
      respondingTarget: input.respondingTarget,
    };
  }
  return {
    status: "route-only",
    message: `目标宿主机 ${input.installHost} 已存在到 ${input.cidr} 的路由，但网关和现有节点未响应 ICMP；可能已禁用 Ping，允许继续创建。`,
    installHost: input.installHost,
    routeAvailable: true,
    gatewayReachable: false,
  };
}

/** Prefers a VM-subnet address and otherwise uses the target host management address on routed networks. */
export function selectXenInstallHostAddress(
  candidates: XenInstallHostAddressCandidate[],
  cidr: string | undefined,
  vmIps: string[],
): string | undefined {
  const unique = Array.from(
    candidates
      .filter((candidate) => isIpv4(candidate.ip))
      .reduce((items, candidate) => {
        const current = items.get(candidate.ip);
        items.set(candidate.ip, { ip: candidate.ip, management: Boolean(current?.management || candidate.management) });
        return items;
      }, new Map<string, XenInstallHostAddressCandidate>())
      .values(),
  );
  const sameSubnet = unique.find(
    (candidate) => (cidr && cidrContainsIp(cidr, candidate.ip)) || vmIps.some((vmIp) => sameIpv4Subnet(vmIp, candidate.ip, 24)),
  );
  return sameSubnet?.ip ?? unique.find((candidate) => candidate.management)?.ip ?? unique[0]?.ip;
}

async function publishKickstartToXenHost(connection: XenConnectionInput, source: InstallSourceRecord): Promise<void> {
  const sourceDir = `${xenHostInstallSourceRoot}/${source.id}`;
  console.info(`[install-source] publish start task=${source.taskId} source=${source.id} vm=${source.vm.name}`);
  const sourceInfo = source.sourceInfo ?? (await readXenSourceIsoInfo(connection, source.sourceIsoId));
  source.sourceInfo = sourceInfo;
  if (!source.xenHostPort) throw new Error("XenServer 物理机安装源缺少端口租约。");
  console.info(`[install-source] start xen host http task=${source.taskId} source=${source.id} port=${source.xenHostPort}`);
  await runRemoteCommand(
    connection,
    [
      `root_dir='${escapeShellValue(xenHostInstallSourceRoot)}'`,
      `source_dir='${escapeShellValue(sourceDir)}'`,
      `repo_dir='${escapeShellValue(sourceInfo.mountDir)}'`,
      `port='${escapeShellValue(source.xenHostPort)}'`,
      `task_id='${escapeShellValue(source.taskId)}'`,
      `allowed_cidr='${escapeShellValue(source.ipPool.cidr || "")}'`,
      'pid_file="$root_dir/ports/$port.pid"',
      'starter="/tmp/vrc-install-source-start-$port.sh"',
      'server_script="/tmp/vrc-install-source-http-$port.py"',
      'mkdir -p "$source_dir"',
      'printf "" > "$source_dir/installed"',
      "cat > \"$source_dir/installed-hook.sh\" <<'VRC_HOOK'",
      ...buildXenInstalledHook(source.vm.name).split("\n"),
      'VRC_HOOK',
      'chmod 700 "$source_dir/installed-hook.sh"',
      'rm -f "$source_dir/repo"',
      'ln -s "$repo_dir" "$source_dir/repo"',
      'if command -v python >/dev/null 2>&1; then py=python; else echo "XenServer 物理机缺少 python，无法提供 Kickstart HTTP 服务" >&2; exit 7; fi',
      'if [ -s "$pid_file" ] && kill -0 "$(cat "$pid_file")" >/dev/null 2>&1; then',
      '  :',
      'else',
      "  cat > \"$server_script\" <<'PYHTTP'",
      'import BaseHTTPServer, SocketServer, os, posixpath, urllib, mimetypes, subprocess, sys, socket',
      'ROOT = os.path.abspath(sys.argv[1])',
      'PORT = int(sys.argv[2])',
      'class Handler(BaseHTTPServer.BaseHTTPRequestHandler):',
      '    server_version = "VRCInstallHTTP/1.0"',
      '    timeout = 300',
      '    protocol_version = "HTTP/1.0"',
      '    def setup(self):',
      '        BaseHTTPServer.BaseHTTPRequestHandler.setup(self)',
      '        try:',
      '            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)',
      '        except Exception:',
      '            pass',
      '    def translate_path(self, path):',
      '        path = path.split("?", 1)[0].split("#", 1)[0]',
      '        path = posixpath.normpath(urllib.unquote(path))',
      '        words = [w for w in path.split("/") if w and w not in (os.curdir, os.pardir)]',
      '        result = ROOT',
      '        for word in words:',
      '            result = os.path.join(result, word)',
      '        return result',
      '    def do_HEAD(self):',
      '        f = self.send_head()',
      '        if f: f.close()',
      '    def do_GET(self):',
      '        f = self.send_head()',
      '        if not f: return',
      '        try:',
      '            while True:',
      '                chunk = f.read(1024 * 64)',
      '                if not chunk: break',
      '                try:',
      '                    self.wfile.write(chunk)',
      '                    self.wfile.flush()',
      '                except Exception:',
      '                    break',
      '        except Exception:',
      '            pass',
      '        try:',
      '            f.close()',
      '        except Exception:',
      '            pass',
      '    def send_head(self):',
      '        path = self.translate_path(self.path)',
      '        if os.path.isdir(path):',
      '            path = os.path.join(path, "index.html")',
      '        if not os.path.isfile(path):',
      '            self.send_error(404, "File not found")',
      '            return None',
      '        if os.path.basename(path) == "installed":',
      '            hook = os.path.join(os.path.dirname(path), "installed-hook.sh")',
      '            lock = hook + ".done"',
      '            acquired = False',
      '            try:',
      '                fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0600)',
      '                os.close(fd)',
      '                acquired = True',
      '            except OSError:',
      '                pass',
      '            if acquired and os.path.isfile(hook):',
      '                if subprocess.call([hook]) != 0:',
      '                    try: os.unlink(lock)',
      '                    except OSError: pass',
      '                    self.send_error(500, "Install completion hook failed")',
      '                    return None',
      '        size = os.path.getsize(path)',
      '        start = 0',
      '        end = size - 1',
      '        status = 200',
      '        range_header = self.headers.get("Range")',
      '        if range_header and range_header.startswith("bytes="):',
      '            first = range_header[6:].split(",", 1)[0].strip()',
      '            parts = first.split("-", 1)',
      '            try:',
      '                if parts[0] == "":',
      '                    suffix = int(parts[1])',
      '                    start = max(size - suffix, 0)',
      '                else:',
      '                    start = int(parts[0])',
      '                if len(parts) > 1 and parts[1] != "":',
      '                    end = min(int(parts[1]), size - 1)',
      '                if start <= end and start < size:',
      '                    status = 206',
      '                else:',
      '                    start = 0; end = size - 1',
      '            except Exception:',
      '                start = 0; end = size - 1',
      '        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"',
      '        f = open(path, "rb")',
      '        f.seek(start)',
      '        self.send_response(status)',
      '        self.send_header("Content-Type", ctype)',
      '        self.send_header("Accept-Ranges", "bytes")',
      '        self.send_header("Content-Length", str(end - start + 1))',
      '        if status == 206:',
      '            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))',
      '        self.send_header("Connection", "close")',
      '        self.end_headers()',
      '        return f',
      'class ThreadingServer(SocketServer.ThreadingMixIn, BaseHTTPServer.HTTPServer):',
      '    daemon_threads = True',
      '    allow_reuse_address = True',
      'ThreadingServer(("", PORT), Handler).serve_forever()',
      'PYHTTP',
      "  cat > \"$starter\" <<'EOF'",
      '#!/bin/sh',
      'cd "$1" || exit 7',
      'shift',
      'exec "$@"',
      'EOF',
      '  chmod 700 "$starter"',
      '  if command -v setsid >/dev/null 2>&1; then',
      '    setsid sh "$starter" "$root_dir" "$py" "$server_script" "$root_dir" "$port" </dev/null >/tmp/vrc-install-source-$port.log 2>&1 &',
      '  else',
      '    nohup sh "$starter" "$root_dir" "$py" "$server_script" "$root_dir" "$port" </dev/null >/tmp/vrc-install-source-$port.log 2>&1 &',
      '  fi',
      '  printf "%s\\n" "$!" > "$pid_file"',
      '  printf "%s\\n" "$task_id" > "$root_dir/ports/$port.owner"',
      '  sleep 0.5',
      'fi',
      '[ -s "$pid_file" ] && kill -0 "$(cat "$pid_file")" >/dev/null 2>&1 || { echo "XenServer 物理机 Kickstart HTTP 服务启动失败，详见 /tmp/vrc-install-source-$port.log" >&2; exit 7; }',
      'if [ -n "$allowed_cidr" ] && command -v iptables >/dev/null 2>&1; then',
      '  firewall_chain=INPUT',
      '  iptables -L RH-Firewall-1-INPUT -n >/dev/null 2>&1 && firewall_chain=RH-Firewall-1-INPUT',
      '  iptables -C "$firewall_chain" -p tcp -s "$allowed_cidr" --dport "$port" -j ACCEPT >/dev/null 2>&1 || iptables -I "$firewall_chain" 1 -p tcp -s "$allowed_cidr" --dport "$port" -j ACCEPT >/dev/null 2>&1 || true',
      'fi',
    ].join("\n"),
    45000,
    `publish-xen-host-http:${source.id}`,
  );
  console.info(`[install-source] upload kickstart task=${source.taskId} source=${source.id}`);
  await uploadTextFile(connection, `${sourceDir}/ks.cfg`, buildKickstart(source));
  console.info(`[install-source] publish ready task=${source.taskId} source=${source.id} url=${source.ksUrl}`);
}

function buildXenHostPortAllocationScript(taskId: string, activeTaskIds: string[], startPort: string, portCount: number): string {
  const safePortCount = Number.isFinite(portCount) && portCount > 0 ? Math.min(Math.floor(portCount), 100) : 20;
  return [
    `root_dir='${escapeShellValue(xenHostInstallSourceRoot)}'`,
    `task_id='${escapeShellValue(taskId)}'`,
    `active_task_ids='${escapeShellValue(activeTaskIds.join(" "))}'`,
    `start_port='${escapeShellValue(startPort)}'`,
    `port_count='${safePortCount}'`,
    'mkdir -p "$root_dir/ports"',
    'is_number() { case "$1" in ""|*[!0-9]*) return 1;; *) return 0;; esac; }',
    'is_vrc_pid() {',
    '  pid="$1"',
    '  port="$2"',
    '  [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1 || return 1',
    '  cmd="$(ps -p "$pid" -o args= 2>/dev/null || true)"',
    '  printf "%s" "$cmd" | grep -q "http.server\\|SimpleHTTPServer\\|vrc-install-source-http" || return 1',
    '  printf "%s" "$cmd" | grep -q "$port" || return 1',
    '  return 0',
    '}',
    'port_busy() {',
    '  port="$1"',
    '  (netstat -lnt 2>/dev/null || ss -lnt 2>/dev/null || true) | awk -v port="$port" \'{ n = split($4, address, ":"); if (address[n] == port) found=1 } END { exit found ? 0 : 1 }\'',
    '}',
    'is_active_task() {',
    '  needle="$1"',
    '  for active_task_id in $active_task_ids; do [ "$active_task_id" = "$needle" ] && return 0; done',
    '  return 1',
    '}',
    'has_task_sources() {',
    '  owner="$1"',
    '  find "$root_dir" -maxdepth 1 -type d -name "$owner-*" 2>/dev/null | grep -q .',
    '}',
    'for offset in $(seq 0 $((port_count - 1))); do',
    '  port=$((start_port + offset))',
    '  pid_file="$root_dir/ports/$port.pid"',
    '  owner_file="$root_dir/ports/$port.owner"',
    '  pid="$(cat "$pid_file" 2>/dev/null || true)"',
    '  owner="$(cat "$owner_file" 2>/dev/null || true)"',
    '  if [ "$owner" = "$task_id" ] && is_number "$pid" && is_vrc_pid "$pid" "$port"; then',
    '    printf "PORT\\t%s\\n" "$port"',
    '    exit 0',
    '  fi',
    '  if [ -n "$owner" ] && [ "$owner" != "$task_id" ] && is_number "$pid" && is_vrc_pid "$pid" "$port"; then',
    '    if ! is_active_task "$owner" && ! has_task_sources "$owner"; then',
    '      kill "$pid" >/dev/null 2>&1 || true',
    '      rm -f "$pid_file" "$owner_file"',
    '    else',
    '      continue',
    '    fi',
    '  fi',
    '  if [ -n "$owner" ] && is_number "$pid" && ! is_vrc_pid "$pid" "$port"; then',
    '    rm -f "$pid_file" "$owner_file"',
    '  fi',
    '  if port_busy "$port"; then',
    '    continue',
    '  fi',
    '  printf "%s\\n" "$task_id" > "$owner_file"',
    '  rm -f "$pid_file"',
    '  printf "PORT\\t%s\\n" "$port"',
    '  exit 0',
    'done',
    'echo "XenServer 物理机没有可用 Kickstart HTTP 端口；已避开非 VRC 占用端口和其他任务端口" >&2',
    'exit 8',
  ].join("\n");
}

async function cleanupXenHostInstallSource(connection: XenConnectionInput, taskId: string, port: string, sourceIds: string[], vmCidr?: string): Promise<void> {
  await runRemoteCommand(
    connection,
    [
      `root_dir='${escapeShellValue(xenHostInstallSourceRoot)}'`,
      `task_id='${escapeShellValue(taskId)}'`,
      `port='${escapeShellValue(port)}'`,
      `source_ids='${escapeShellValue(sourceIds.join(" "))}'`,
      `allowed_cidr='${escapeShellValue(vmCidr || "")}'`,
      'pid_file="$root_dir/ports/$port.pid"',
      'owner_file="$root_dir/ports/$port.owner"',
      'owner="$(cat "$owner_file" 2>/dev/null || true)"',
      'pid="$(cat "$pid_file" 2>/dev/null || true)"',
      'for source_id in $source_ids; do',
      '  case "$source_id" in *[!A-Za-z0-9_.-]*) continue;; esac',
      '  rm -rf "$root_dir/$source_id"',
      'done',
      '[ "$owner" = "$task_id" ] || exit 0',
      'if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then',
      '  cmd="$(ps -p "$pid" -o args= 2>/dev/null || true)"',
      '  if printf "%s" "$cmd" | grep -q "http.server\\|SimpleHTTPServer\\|vrc-install-source-http" && printf "%s" "$cmd" | grep -q "$port"; then',
      '    kill "$pid" >/dev/null 2>&1 || true',
      '  fi',
      'fi',
      'if [ -n "$allowed_cidr" ] && command -v iptables >/dev/null 2>&1; then',
      '  firewall_chain=INPUT',
      '  iptables -L RH-Firewall-1-INPUT -n >/dev/null 2>&1 && firewall_chain=RH-Firewall-1-INPUT',
      '  while iptables -C "$firewall_chain" -p tcp -s "$allowed_cidr" --dport "$port" -j ACCEPT >/dev/null 2>&1; do',
      '    iptables -D "$firewall_chain" -p tcp -s "$allowed_cidr" --dport "$port" -j ACCEPT >/dev/null 2>&1 || break',
      '  done',
      'fi',
      'rm -f "$pid_file" "$owner_file"',
    ].join("\n"),
  );
}

async function sendRepoFile(source: InstallSourceRecord, repoPath: string, request: FastifyRequest, reply: FastifyReply) {
  const safePath = sanitizeRepoPath(repoPath);
  if (!safePath) return reply.status(400).send({ message: "安装源路径不合法。" });
  try {
    const localPath = await ensureRepoFileCached(source, safePath);
    if (isPackageRpmPath(safePath)) {
      await trackPackageInstallProgress(source, safePath);
    }
    return sendStaticRepoFile(localPath, safePath, request, reply);
  } catch (error) {
    return reply.status(404).send({
      message: error instanceof Error ? error.message : "安装源文件不存在。",
    });
  }
}

async function trackPackageInstallProgress(source: InstallSourceRecord, packagePath: string): Promise<void> {
  if (!source.startedPackageInstall) {
    source.startedPackageInstall = true;
    markProvisionTaskStep(source.taskId, "install-guest", "running", "系统安装器正在安装软件包");
  }
  if (source.packageTotal === undefined) {
    source.packageTotal = await countSourceRpms(source);
  }
  if (source.packagePaths.has(packagePath)) return;
  source.packagePaths.add(packagePath);
  source.packageDone = source.packagePaths.size;

  const progressPercent = packageInstallProgressPercent(source.packageDone, source.packageTotal);
  const totalText = source.packageTotal > 0 ? `/${source.packageTotal}` : "";
  const message = `系统安装器正在安装软件包 ${source.packageDone}${totalText}`;
  updateProvisionTaskVm(source.taskId, source.vm.name, {
    status: "running",
    currentStep: "install-guest",
    progressPercent,
    installPackageDone: source.packageDone,
    installPackageTotal: source.packageTotal,
    message,
  });
}

async function countSourceRpms(source: InstallSourceRecord): Promise<number> {
  try {
    const sourceInfo = source.sourceInfo ?? (await readXenSourceIsoInfo(source.connection, source.sourceIsoId));
    source.sourceInfo = sourceInfo;
    const output = await runRemoteCommand(
      source.connection,
      [
        `packages_dir='${escapeShellValue(`${sourceInfo.mountDir}/Packages`)}'`,
        '[ -d "$packages_dir" ] || { printf "0\\n"; exit 0; }',
        'find "$packages_dir" -type f -name "*.rpm" | wc -l',
      ].join("\n"),
      45000,
      "count-source-rpms",
    );
    const parsed = Number(output.trim().split(/\s+/)[0]);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

function packageInstallProgressPercent(done: number, total: number): number {
  const installStartPercent = 50;
  const installEndPercent = 70;
  if (total <= 0) return installStartPercent;
  const ratio = Math.min(Math.max(done / total, 0), 1);
  return Math.round(installStartPercent + (installEndPercent - installStartPercent) * ratio);
}

function sendStaticRepoFile(localPath: string, safePath: string, request: FastifyRequest, reply: FastifyReply) {
  const { size } = statSync(localPath);
  const range = parseHttpRange(request.headers.range, size);
  reply.header("cache-control", "public, max-age=3600");
  reply.header("accept-ranges", "bytes");
  reply.type(contentTypeForPath(safePath));

  if (range) {
    const contentLength = range.end - range.start + 1;
    reply.status(206);
    reply.header("content-range", `bytes ${range.start}-${range.end}/${size}`);
    reply.header("content-length", String(contentLength));
    if (request.method === "HEAD") return reply.send();
    return reply.send(createReadStream(localPath, { start: range.start, end: range.end }));
  }

  reply.header("content-length", String(size));
  if (request.method === "HEAD") return reply.send();
  return reply.send(createReadStream(localPath));
}

function parseHttpRange(rangeHeader: string | undefined, size: number): { start: number; end: number } | undefined {
  if (!rangeHeader || !rangeHeader.startsWith("bytes=") || size <= 0) return undefined;
  const firstRange = rangeHeader.slice("bytes=".length).split(",")[0]?.trim();
  const match = firstRange?.match(/^(\d*)-(\d*)$/);
  if (!match) return undefined;
  const [, rawStart, rawEnd] = match;
  let start = rawStart ? Number(rawStart) : Number.NaN;
  let end = rawEnd ? Number(rawEnd) : size - 1;
  if (!rawStart && rawEnd) {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return undefined;
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) return undefined;
  return {
    start,
    end: Math.min(end, size - 1),
  };
}

async function ensureRepoFileCached(source: InstallSourceRecord, repoPath: string): Promise<string> {
  const localPath = join(cacheRoot, safePathSegment(source.id), repoPath);
  if (existsSync(localPath) && statSync(localPath).isFile()) return localPath;
  const sourceInfo = source.sourceInfo ?? (await readXenSourceIsoInfo(source.connection, source.sourceIsoId));
  source.sourceInfo = sourceInfo;
  mkdirSync(dirname(localPath), { recursive: true, mode: 0o700 });
  await downloadFile(source.connection, `${sourceInfo.mountDir}/${repoPath}`, localPath);
  return localPath;
}

export async function prepareXenVmForInstalledBoot(connection: XenConnectionInput, vmName: string): Promise<void> {
  await runRemoteCommand(
    connection,
    [
      `vm_name='${escapeShellValue(vmName)}'`,
      'vm_uuid="$(xe vm-list name-label="$vm_name" --minimal 2>/dev/null | tr "," " " | awk \'{print $1}\')"',
      '[ -n "$vm_uuid" ] || { echo "未找到已安装 VM：$vm_name" >&2; exit 6; }',
      // 装完必须把引导顺序切回"硬盘优先"：安装期用的是 cd（光驱优先），维持 cd 会在重启后
      // 再次进入安装器并重新分区，形成装不完的死循环。dc 才是已装系统的正确顺序。
      'xe vm-param-set uuid="$vm_uuid" HVM-boot-params:order=dc >/dev/null 2>&1 || true',
      // 关键：弹出【所有】CD 光驱里的介质。双光驱方案下（CIDATA 启动盘 + 原版安装 ISO）
      // 必须全部 eject，否则残留任一张安装/启动盘，重启都会再次引导进安装器。
      // 历史 bug：旧实现只处理第一个 CD（awk '{print $1}'），导致第二张盘残留 → 无限重装。
      'for cd_vbd in $(xe vbd-list vm-uuid="$vm_uuid" type=CD params=uuid --minimal 2>/dev/null | tr "," " "); do',
      '  [ -n "$cd_vbd" ] || continue',
      '  xe vbd-eject uuid="$cd_vbd" >/dev/null 2>&1 || { xe vbd-unplug uuid="$cd_vbd" force=true >/dev/null 2>&1 || true; xe vbd-eject uuid="$cd_vbd" >/dev/null 2>&1 || true; }',
      'done',
      // 若平台提供 Tools 光盘，再单独挂到第一个光驱；没有则保持全空（仅硬盘引导）。
      'tools_iso=""',
      'for candidate in $(xe cd-list --minimal 2>/dev/null | tr "," " "); do',
      '  label="$(xe vdi-param-get uuid="$candidate" param-name=name-label 2>/dev/null | tr -d "\\r\\n")"',
      '  if [ "$label" = "xs-tools.iso" ] || [ "$label" = "guest-tools.iso" ]; then tools_iso="$candidate"; break; fi',
      'done',
      'if [ -n "$tools_iso" ]; then',
      '  cd_vbd="$(xe vbd-list vm-uuid="$vm_uuid" type=CD --minimal 2>/dev/null | tr "," " " | awk \'{print $1}\')"',
      '  if [ -n "$cd_vbd" ]; then',
      '    xe vbd-insert uuid="$cd_vbd" vdi-uuid="$tools_iso" >/dev/null 2>&1 || true',
      '  else',
      '    cd_vbd="$(xe vbd-create vm-uuid="$vm_uuid" vdi-uuid="$tools_iso" device=3 bootable=false mode=RO type=CD 2>/dev/null)" || true',
      '  fi',
      '  [ -n "$cd_vbd" ] && { attached="$(xe vbd-param-get uuid="$cd_vbd" param-name=currently-attached 2>/dev/null | tr -d "\\r\\n")"; [ "$attached" = "true" ] || xe vbd-plug uuid="$cd_vbd" >/dev/null 2>&1 || true; }',
      '  xe vm-param-set uuid="$vm_uuid" other-config:vrc-tools-media-ready=true >/dev/null 2>&1 || true',
      'fi',
      'xe vm-param-set uuid="$vm_uuid" other-config:vrc-install-complete=true >/dev/null 2>&1 || true',
    ].join("\n"),
  );
}

async function switchXenVmToDiskBoot(source: InstallSourceRecord): Promise<void> {
  await prepareXenVmForInstalledBoot(source.connection, source.vm.name);
}

/**
 * 在挂载前清理历史遗留的 VRC 临时挂载点与卡死的 mount/ls 进程。
 *
 * 背景：CIFS/SMB 存储链路异常时，`mount -o loop,ro` 会进入 D（不可中断）状态。
 * D 状态进程收不到 kill 信号，只能等内核 I/O 超时；外层命令超时虽然会放弃等待，
 * 但那个 mount 进程会永久残留在物理机上，持续占住 CIFS 会话，导致后续
 * pbd-plug / xe 存储操作全部卡死。必须在每次挂载前主动清扫。
 *
 * 清理动作按风险从低到高：
 * 1) umount -l：先释放挂载点（不阻塞，只摘链接）；
 * 2) kill -9 遗留的 mount 进程：只匹配 `/tmp/vrc-source-iso-` 且确实已进入 D 状态，
 *    避免误杀其它正常挂载；
 * 3) 删除空的临时目录，避免路径被占用。
 */
export function buildScavengeSourceIsoLeftoversScript(): string {
  return String.raw`
set -u
# 1) 尽力摘掉所有 VRC 临时挂载点（-l 只摘链接，不会阻塞）
for mp in $(mount 2>/dev/null | awk '/\/tmp\/vrc-source-iso-/ {print $3}'); do
  umount -l "$mp" >/dev/null 2>&1 || true
done
# 2) 清理卡在 D 状态的遗留 mount/ls 进程：只针对 VRC 临时挂载点路径，
#    避免误杀其他业务挂载；D 状态收不到普通信号，这里仅作尝试并被忽略失败。
for pid in $(ps -eo pid,comm 2>/dev/null | awk '$2 == "mount" || $2 == "ls" {print $1}'); do
  [ -r "/proc/$pid/cmdline" ] || continue
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$cmdline" in
    *"/tmp/vrc-source-iso-"*)
      state="$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)"
      [ "$state" = "D" ] || continue
      kill -9 "$pid" >/dev/null 2>&1 || true
      ;;
  esac
done
# 3) 移除空的历史临时目录（非空则保留，不丢数据）
for dir in /tmp/vrc-source-iso-*; do
  [ -d "$dir" ] || continue
  mountpoint -q "$dir" 2>/dev/null && continue
  rmdir "$dir" >/dev/null 2>&1 || true
done
echo "SCAVENGE_OK"
`;
}

/**
 * 运行清理脚本；失败只记录不抛出，避免因清理失败阻断正常挂载流程。
 */
async function scavengeSourceIsoLeftovers(connection: XenConnectionInput): Promise<void> {
  try {
    await runRemoteCommand(connection, buildScavengeSourceIsoLeftoversScript(), 20_000, "scavenge-source-iso-leftovers");
  } catch (error) {
    console.warn(`[install-source] scavenge leftovers failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Builds the remote script that resolves and mounts a XenServer source ISO.
 *
 * 关键约束：`timeout cmd mount ...` 只能让 timeout 进程放弃等待，被挂起的 mount 子进程
 * 会变成孤儿并继续停在 D 状态，长期占住 CIFS 会话。因此超时后必须再扫一遍并清理
 * 属于本次挂载点的遗留 mount 进程，否则每次失败都会在物理机上累加一个僵尸进程。
 */
export function buildXenSourceIsoInfoScript(sourceIsoId: string): string {
  return [
    `iso_uuid='${escapeShellValue(sourceIsoId)}'`,
    'sr_uuid="$(xe vdi-param-get uuid="$iso_uuid" param-name=sr-uuid 2>/dev/null)"',
    'sr_type="$(xe sr-param-get uuid="$sr_uuid" param-name=type 2>/dev/null)"',
    'location="$(xe vdi-param-get uuid="$iso_uuid" param-name=location 2>/dev/null)"',
    'source_type="iso-library"',
    'if [ "$sr_type" = "udev" ] && printf "%s" "$location" | grep -q "^/dev/"; then source_type="host-dvd"; remote_path="$location"; else remote_path="/var/run/sr-mount/$sr_uuid/$location"; fi',
    'mount_dir="/tmp/vrc-source-iso-$iso_uuid"',
    '[ -e "$remote_path" ] || { echo "未找到源 ISO 介质：$remote_path" >&2; exit 6; }',
    'mkdir -p "$mount_dir"',
    'current_source="$(mount | awk -v dir="$mount_dir" \'$3 == dir {print $1; exit}\')"',
    '[ -z "$current_source" ] || [ "$current_source" = "$remote_path" ] || umount "$mount_dir" >/dev/null 2>&1 || true',
    'if ! mountpoint -q "$mount_dir"; then',
    '  mount_timeout=20',
    '  if [ "$source_type" = "host-dvd" ]; then mount_args="-o ro"; else mount_args="-o loop,ro"; fi',
    '  mount_rc=0',
    '  if command -v timeout >/dev/null 2>&1; then',
    '    timeout "$mount_timeout"s mount $mount_args "$remote_path" "$mount_dir" || mount_rc=$?',
    '  else',
    '    mount $mount_args "$remote_path" "$mount_dir" || mount_rc=$?',
    '  fi',
    '  if [ "$mount_rc" != "0" ]; then',
    '    umount -l "$mount_dir" >/dev/null 2>&1 || true',
    // timeout 放弃等待后，真正阻塞的 mount 子进程会变成孤儿继续卡在 D 状态，
    // 这里针对本次挂载点定向清理，避免污染后续的 xe / pbd 操作。
    '    for pid in $(ps -eo pid,comm 2>/dev/null | awk \'$2 == "mount" {print $1}\'); do',
    '      [ -r "/proc/$pid/cmdline" ] || continue',
    '      leftover_cmd="$(tr \'\\0\' \' \' < "/proc/$pid/cmdline" 2>/dev/null || true)"',
    '      case "$leftover_cmd" in',
    '        *"$mount_dir"*) kill -9 "$pid" >/dev/null 2>&1 || true ;;',
    '      esac',
    '    done',
    '    echo "挂载源 ISO 失败或超时（${mount_timeout}s）：$remote_path；已清理本次遗留挂载进程" >&2',
    '    exit 6',
    '  fi',
    'fi',
    '[ -f "$mount_dir/.treeinfo" ] || [ -d "$mount_dir/repodata" ] || { echo "源 ISO 不是可用安装源：$remote_path" >&2; exit 6; }',
    'printf "ISO\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$sr_uuid" "$location" "$remote_path" "$mount_dir" "$source_type"',
  ].join("\n");
}

async function readXenSourceIsoInfo(connection: XenConnectionInput, sourceIsoId: string): Promise<XenSourceIsoInfo> {
  // 每次挂载前清扫历史遗留，避免上一次 CIFS 卡死留下的 mount 进程占住会话后
  // 让本次以及后续所有 xe 存储操作一起卡死。
  await scavengeSourceIsoLeftovers(connection);
  const output = await runRemoteCommand(
    connection,
    buildXenSourceIsoInfoScript(sourceIsoId),
    45000,
    "read-xen-source-iso",
  );
  const line = output.split(/\r?\n/).find((item) => item.startsWith("ISO\t"));
  const [, srUuid = "", location = "", remotePath = "", mountDir = "", sourceType = "iso-library"] = line?.split("\t") ?? [];
  if (!srUuid || !location || !remotePath || !mountDir) {
    throw new Error("未读取到 XenServer 源 ISO 文件路径，无法发布安装源。");
  }
  return { srUuid, location, remotePath, mountDir, sourceType: sourceType === "host-dvd" ? "host-dvd" : "iso-library" };
}

function buildKickstart(source: InstallSourceRecord): string {
  const netmask = cidrToNetmask(source.ipPool.cidr) || "255.255.255.0";
  const dns = sanitizeKickstartValue(source.ipPool.dns[0] ?? "");
  const gateway = sanitizeKickstartValue(source.ipPool.gateway);
  const ip = sanitizeKickstartValue(source.vm.ip);
  const rootPassword = sanitizeKickstartValue(source.vm.rootPassword ?? "");
  const rootPasswordEntry = shellSingleQuote(`root:${rootPassword}`);
  const rootPasswordValue = shellSingleQuote(rootPassword || "changeme");
  const rootPasswordHashValue = md5Crypt(rootPassword || "changeme");
  const rootPasswordHash = shellSingleQuote(rootPasswordHashValue);
  const hostname = sanitizeHostname(source.vm.name, ip);
  const installedUrl = sanitizeKickstartValue(source.installedUrl);
  // Rocky 9 与旧 CentOS 7 走差异化无人值守配置，
  // 与 offline ISO 的 buildOfflineCentosKickstart 保持一致。
  const rocky9 = isRocky9Image(source.sourceIsoName);
  const installSourceLine = source.installMediaMode === "cdrom-http-ks" ? "cdrom" : `url --url="${source.repoUrl}"`;
  const rebootDirective = xenInstallRebootDirective(source.sourceInfo?.sourceType ?? "iso-library");
  const rootPasswordDirective = rocky9 ? "rootpw --lock" : `rootpw --iscrypted ${rootPasswordHashValue}`;
  // RHEL9 已废弃 authconfig：保留 auth 指令会让 Anaconda 强依赖 authselect-compat 包
  // （minimal 安装源不含该包），安装到 "Authconfig configuration" 任务直接硬失败
  // （127.37 实测：SecurityInstallationError: /usr/sbin/authconfig is missing）。
  // Rocky9 密码由 rootpw --lock + %post chpasswd 写入，无需 auth 指令；CentOS7 保留历史行为。
  const authDirective = rocky9 ? "" : "auth --enableshadow --passalgo=sha512";
  const partitioning = rocky9
    ? buildRedHatPlainPartitioning(source.vm.diskGiB)
    : buildCentosLvmPartitioning(source.vm.diskGiB);
  const postBlock = rocky9
    ? buildRocky9KickstartPost({ rootPasswordEntry, installedUrl })
    : buildLegacyCentosKickstartPost({
        rootPasswordEntry,
        rootPasswordValue,
        rootPasswordHash,
        ip,
        netmask,
        gateway,
        dns,
        installedUrl,
      });
return `#version=DEVEL
text
${installSourceLine}
lang en_US.UTF-8
keyboard us
timezone Asia/Shanghai --isUtc
${rootPasswordDirective}
${authDirective}
selinux --disabled
firewall --disabled
firstboot --disabled
network --bootproto=static --device=eth0 --ip=${ip} --netmask=${netmask} --gateway=${gateway} --nameserver=${dns} --hostname=${hostname} --onboot=on --activate
bootloader --location=mbr
${partitioning}
${rebootDirective}
${buildCentosPackageSelection([], { excludeVmFirmware: rocky9 })}
${postBlock}
`;
}

function findInstallSource(sourceId: string): InstallSourceRecord | undefined {
  return installSourceRecords.get(sourceId);
}

function getSourceId(params: unknown): string {
  return typeof params === "object" && params !== null && "sourceId" in params ? String((params as { sourceId?: unknown }).sourceId ?? "") : "";
}

function getWildcardPath(params: unknown): string {
  return typeof params === "object" && params !== null && "*" in params ? String((params as { "*"?: unknown })["*"] ?? "") : "";
}

function sanitizeRepoPath(repoPath: string): string {
  const decoded = decodeURIComponent(repoPath || "");
  const normalized = posix.normalize(decoded).replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized.includes("..") || normalized.includes("\0")) return "";
  return normalized;
}

function isPackageRpmPath(path: string): boolean {
  return path.startsWith("Packages/") && path.endsWith(".rpm");
}

function safePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 120) || "source";
}

/**
 * 生成合法的 kickstart hostname。
 * Anaconda 的 network --hostname 只允许 a-zA-Z0-9 与 '-'，且每段不能以 '-' 开头或结尾；
 * VM 业务名称常含中文、下划线、空格等非法字符，不能直接写入 ks.cfg（会导致安装器解析失败）。
 * 这里保留名称中的合法字符，非法字符折叠为 '-'，纯非法名或空名则回退为 IP 派生名。
 * @param name VM 业务名称（仅用于派生 hostname，不影响 name-label 展示）
 * @param ip VM 静态 IP，用于纯中文/空名称时的回退
 */
function sanitizeHostname(name: string, ip: string): string {
  const cleaned = (name || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  if (cleaned && /[a-z0-9]/.test(cleaned)) {
    return cleaned;
  }
  const ipPart = (ip || "").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  return `vm-${ipPart || "host"}`;
}

function sanitizeKickstartValue(value: string): string {
  return value.replace(/[\r\n]/g, "").trim();
}

function md5Crypt(password: string, salt = "vrcinst"): string {
  const magic = "$1$";
  const normalizedSalt = salt.replace(/^\$1\$/, "").split("$")[0].slice(0, 8);
  const passwordBuffer = Buffer.from(password, "utf8");
  const saltBuffer = Buffer.from(normalizedSalt, "utf8");
  let ctx = Buffer.concat([passwordBuffer, Buffer.from(magic), saltBuffer]);
  const alternate = createHash("md5").update(passwordBuffer).update(saltBuffer).update(passwordBuffer).digest();
  for (let remaining = passwordBuffer.length; remaining > 0; remaining -= 16) {
    ctx = Buffer.concat([ctx, alternate.subarray(0, Math.min(16, remaining))]);
  }
  for (let i = passwordBuffer.length; i > 0; i >>= 1) {
    ctx = Buffer.concat([ctx, Buffer.from([i & 1 ? 0 : passwordBuffer[0]])]);
  }
  let final = createHash("md5").update(ctx).digest();
  for (let i = 0; i < 1000; i += 1) {
    let loop = Buffer.alloc(0);
    loop = Buffer.concat([loop, i & 1 ? passwordBuffer : final]);
    if (i % 3) loop = Buffer.concat([loop, saltBuffer]);
    if (i % 7) loop = Buffer.concat([loop, passwordBuffer]);
    loop = Buffer.concat([loop, i & 1 ? final : passwordBuffer]);
    final = createHash("md5").update(loop).digest();
  }
  return `${magic}${normalizedSalt}$${toCrypt64(final)}`;
}

function toCrypt64(final: Buffer): string {
  const alphabet = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const encode = (value: number, length: number) => {
    let result = "";
    for (let i = 0; i < length; i += 1) {
      result += alphabet[value & 0x3f];
      value >>= 6;
    }
    return result;
  };
  return [
    encode((final[0] << 16) | (final[6] << 8) | final[12], 4),
    encode((final[1] << 16) | (final[7] << 8) | final[13], 4),
    encode((final[2] << 16) | (final[8] << 8) | final[14], 4),
    encode((final[3] << 16) | (final[9] << 8) | final[15], 4),
    encode((final[4] << 16) | (final[10] << 8) | final[5], 4),
    encode(final[11], 2),
  ].join("");
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function contentTypeForPath(path: string): string {
  if (path.endsWith(".xml")) return "application/xml";
  if (path.endsWith(".gz")) return "application/gzip";
  if (path.endsWith(".bz2")) return "application/x-bzip2";
  if (path.endsWith(".rpm")) return "application/x-rpm";
  if (path.endsWith(".img")) return "application/octet-stream";
  if (path.endsWith(".iso")) return "application/octet-stream";
  return "text/plain; charset=utf-8";
}

function cidrToNetmask(cidr: string | undefined): string {
  const bits = Number(cidr?.split("/")[1]);
  if (!Number.isFinite(bits) || bits < 0 || bits > 32) return "";
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return [24, 16, 8, 0].map((shift) => (mask >>> shift) & 255).join(".");
}

function isIpv4(value: string | undefined): value is string {
  if (!value) return false;
  const parts = value.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => {
      if (!/^\d+$/.test(part)) return false;
      const parsed = Number(part);
      return parsed >= 0 && parsed <= 255 && String(parsed) === String(Number(part));
    })
  );
}

function cidrContainsIp(cidr: string, ip: string): boolean {
  const [baseIp, rawBits] = cidr.split("/");
  if (!isIpv4(baseIp) || !isIpv4(ip)) return false;
  const bits = Number(rawBits);
  if (!Number.isFinite(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToNumber(baseIp) & mask) === (ipv4ToNumber(ip) & mask);
}

function sameIpv4Subnet(left: string, right: string, bits: number): boolean {
  if (!isIpv4(left) || !isIpv4(right) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToNumber(left) & mask) === (ipv4ToNumber(right) & mask);
}

function ipv4ToNumber(ip: string): number {
  return ip
    .split(".")
    .map((part) => Number(part))
    .reduce((acc, part) => ((acc << 8) + part) >>> 0, 0);
}

function downloadFile(connection: XenConnectionInput, remotePath: string, localPath: string): Promise<void> {
  return withSftp(connection, (sftp) => new Promise((resolve, reject) => sftp.fastGet(remotePath, localPath, (error) => (error ? reject(error) : resolve()))));
}

function uploadTextFile(connection: XenConnectionInput, remotePath: string, content: string): Promise<void> {
  return withSftp(
    connection,
    (sftp) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`上传 Kickstart 文件超时：${remotePath}`)), 15000);
        sftp.writeFile(remotePath, content, { encoding: "utf8", mode: 0o644 }, (error) => {
          clearTimeout(timer);
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }),
  );
}

function withSftp<T>(connection: XenConnectionInput, task: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const client = createClient();
    client
      .on("ready", () => {
        client.sftp((error, sftp) => {
          if (error) {
            client.end();
            reject(error);
            return;
          }
          task(sftp)
            .then(resolve, reject)
            .finally(() => {
              sftp.end();
              client.end();
            });
        });
      })
      .on("error", reject)
      .connect(sshOptions(connection));
  });
}

function runRemoteCommand(connection: XenConnectionInput, command: string, timeoutMs = 45000, label = "remote-command"): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = createClient();
    let stdout = "";
    let stderr = "";
    let settled = false;
    const startedAt = Date.now();
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end();
      callback();
    };
    const timer = setTimeout(() => {
      // 超时时带上已经收到的 stderr，让调用方能看见脚本自身的报错而不是只有耗时。
      const detail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" / ");
      settle(() => reject(new Error(
        `XenServer command timed out in ${label} after ${timeoutMs}ms${detail ? `：${detail}` : ""}`,
      )));
    }, timeoutMs);
    client
      .on("ready", () => {
        console.info(`[xen-ssh] start ${label}`);
        client.exec(command, (error, stream) => {
          if (error) {
            settle(() => reject(error));
            return;
          }
          stream
            .on("close", (code: number) => {
              console.info(`[xen-ssh] done ${label} code=${code} durationMs=${Date.now() - startedAt}`);
              if (code !== 0) {
                settle(() => reject(new Error(stderr || `XenServer command exited with code ${code}`)));
                return;
              }
              settle(() => resolve(stdout));
            })
            .on("data", (data: Buffer) => {
              stdout += data.toString("utf8");
            })
            .stderr.on("data", (data: Buffer) => {
              stderr += data.toString("utf8");
            });
        });
      })
      .on("error", (error) => {
        settle(() => reject(error));
      })
      .connect(sshOptions(connection));
  });
}

function createClient(): Client {
  return new Client();
}

function sshOptions(connection: XenConnectionInput): ConnectConfig {
  return {
    host: connection.host,
    port: connection.port,
    username: connection.username,
    password: connection.password,
    readyTimeout: 15000,
    // 链路半开时 socket 不会自己断开，之前只能干等外层 45s 超时。
    // keepalive 让它按存活探测快速失败，正常链路不受影响。
    keepaliveInterval: 5000,
    keepaliveCountMax: 3,
    algorithms: {
      kex: ["diffie-hellman-group14-sha1", "diffie-hellman-group1-sha1", "diffie-hellman-group-exchange-sha1"],
      serverHostKey: ["ssh-rsa", "ssh-dss"],
    },
  };
}

function escapeShellValue(value: string): string {
  return value.replace(/'/g, "'\\''");
}
