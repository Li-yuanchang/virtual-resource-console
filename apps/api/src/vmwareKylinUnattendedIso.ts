import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getVrcDataDir } from "./appPaths.js";
import { resolveXorrisoPath } from "./xenserverUnattendedIso.js";
import type { IpPoolConfig, VmProvisionPlanItem } from "./types.js";

/**
 * VMware 麒麟 V10 无人值守安装介质生成。
 *
 * 与 CentOS 7（vmwareUnattendedIso.ts）和 PVE ARM 麒麟（proxmoxUnattended.ts）完全独立：
 * PVE 走 ARM + Anaconda 内嵌 ks + UEFI；本文件走 x86 + BIOS + 小引导盘 + 双光驱。
 * 三个平台的可复用点只有 ISO9660 解析这一层，其余引导/应答/网络策略各自独立，避免互相污染。
 *
 * 实机验证要点（2026-12-05，ESXi 7.0.3 + Kylin-Server-V10-SP3-2403 x86_64）：
 * 1. 小引导盘必须带 isohybrid MBR，否则 ESXi BIOS 报 "CD media is not bootable"；
 * 2. 引导参数必须 inst.text + nomodeset，否则 vmwgfx 图形驱动加载后安装器静默挂死；
 * 3. isolinux 必须携带 ldlinux.c32 / libcom32.c32 / libutil.c32，缺失会 "Failed to load ldlinux.c32"；
 * 4. 麒麟用 systemd 可预测网卡名（enp0s17），kickstart 的 network --device 不生效，
 *    必须在 %post 里按实际网卡名写 ifcfg。
 */

const execFileAsync = promisify(execFile);
const storeDir = getVrcDataDir();
const cacheDir = join(storeDir, "iso-cache");
const generatedDir = join(storeDir, "generated-isos");
const kylinKickstartIsoLabel = "VRCKYKS";
const sectorSize = 2048;

/** isolinux 运行必需的辅助模块，缺失会导致引导中断。 */
const REQUIRED_ISOLINUX_MODULES = [
  ["VESAMENU.C32", "vesamenu.c32"],
  ["LDLINUX.C32", "ldlinux.c32"],
  ["LIBCOM32.C32", "libcom32.c32"],
  ["LIBUTIL.C32", "libutil.c32"],
] as const;

export interface VmwareKylinBootFiles {
  isolinuxBin: string;
  vmlinuz: string;
  initrd: string;
  vesamenu: string;
  ldlinux: string;
  libcom32: string;
  libutil: string;
  /** 原盘前 512 字节 MBR，用于 -isohybrid-mbr 重建 BIOS 引导。 */
  isohybridMbr: string;
  volumeLabel: string;
}

export interface VmwareKylinKickstartIsoInput {
  bootFiles: VmwareKylinBootFiles;
  vm: VmProvisionPlanItem;
  ipPool: IpPoolConfig;
  /** 允许 SSH 登录的来源白名单；非空时写入 sshd AllowUsers。 */
  bastionAllowFrom?: string[];
  /** open-vm-tools 及其离线依赖 RPM 所在目录；为空则跳过 Tools 安装。 */
  extraRpmDir?: string;
}

export interface VmwareKylinKickstartIsoResult {
  localPath: string;
  isoName: string;
}

/** 判断 ISO 是否为麒麟镜像（用于 VMware 侧策略分流）。 */
export function isKylinImage(name: string): boolean {
  return /kylin|麒麟/i.test(String(name || ""));
}

interface IsoDirectoryEntry {
  name: string;
  extent: number;
  size: number;
  isDir: boolean;
}

function readDirectoryRecord(buffer: Buffer, offset: number): IsoDirectoryEntry {
  const length = buffer[offset];
  if (!length || offset + length > buffer.length) throw new Error("VMware 麒麟 ISO9660 目录记录损坏。");
  const nameLength = buffer[offset + 32];
  return {
    name: buffer
      .subarray(offset + 33, offset + 33 + nameLength)
      .toString("ascii")
      .replace(/;\d+$/, "")
      .replace(/\.$/, ""),
    extent: buffer.readUInt32LE(offset + 2),
    size: buffer.readUInt32LE(offset + 10),
    isDir: (buffer[offset + 25] & 2) !== 0,
  };
}

function listDirectory(buffer: Buffer): Array<{ name: string; extent: number; size: number; isDir: boolean }> {
  const entries: Array<{ name: string; extent: number; size: number; isDir: boolean }> = [];
  let offset = 0;
  while (offset < buffer.length) {
    const length = buffer[offset];
    if (!length) {
      // 目录记录不会跨扇区，跳到下一个扇区边界。
      offset = (Math.floor(offset / sectorSize) + 1) * sectorSize;
      continue;
    }
    const record = readDirectoryRecord(buffer, offset);
    if (record.name !== "\u0000" && record.name !== "\u0001") entries.push(record);
    offset += length;
  }
  return entries;
}

function findEntry(buffer: Buffer, expectedName: string): { name: string; extent: number; size: number; isDir: boolean } | undefined {
  return listDirectory(buffer).find((entry) => entry.name.toUpperCase() === expectedName.toUpperCase());
}

/**
 * 从 VMware 数据存储读取麒麟原盘，抽取 isolinux 引导文件与 MBR。
 * 缓存按 ISO 身份分目录，重复任务不重复读取大文件。
 */
export async function ensureVmwareKylinBootFiles(input: {
  cacheKey: string;
  readRange: (start: number, end: number) => Promise<Buffer>;
}): Promise<VmwareKylinBootFiles> {
  const localDir = join(cacheDir, `vmware-kylin__${createHash("sha256").update(input.cacheKey).digest("hex").slice(0, 24)}__boot`);
  mkdirSync(localDir, { recursive: true });
  const files = {
    isolinuxBin: join(localDir, "isolinux.bin"),
    vmlinuz: join(localDir, "vmlinuz"),
    initrd: join(localDir, "initrd.img"),
    vesamenu: join(localDir, "vesamenu.c32"),
    ldlinux: join(localDir, "ldlinux.c32"),
    libcom32: join(localDir, "libcom32.c32"),
    libutil: join(localDir, "libutil.c32"),
    isohybridMbr: join(localDir, "isohdpfx.bin"),
  };
  const metadataPath = join(localDir, "source.json");
  const ready =
    existsSync(files.isolinuxBin) &&
    existsSync(files.vmlinuz) &&
    existsSync(files.initrd) &&
    existsSync(files.vesamenu) &&
    existsSync(files.ldlinux) &&
    existsSync(files.libcom32) &&
    existsSync(files.libutil) &&
    existsSync(files.isohybridMbr) &&
    existsSync(metadataPath);
  if (ready) {
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as { volumeLabel?: string };
    return { ...files, volumeLabel: metadata.volumeLabel || "Kylin-Server-10" };
  }

  const pvd = await input.readRange(16 * sectorSize, 17 * sectorSize - 1);
  if (pvd.subarray(1, 6).toString("ascii") !== "CD001") throw new Error("VMware 麒麟源 ISO 不是可识别的 ISO9660 镜像。");
  const volumeLabel = pvd.subarray(40, 72).toString("ascii").trim() || "Kylin-Server-10";

  // 提取 isohybrid MBR（前 512 字节，签名应为 55AA）。
  const mbr = await input.readRange(0, 511);
  if (mbr.length < 512 || mbr[510] !== 0x55 || mbr[511] !== 0xaa) {
    throw new Error("VMware 麒麟源 ISO 缺少有效 MBR 引导签名（55AA），无法重建 BIOS 引导。");
  }
  writeFileSync(files.isohybridMbr, mbr);

  const root = readDirectoryRecord(pvd, 156);
  const rootData = await input.readRange(root.extent * sectorSize, root.extent * sectorSize + root.size - 1);
  const isolinux = findEntry(rootData, "ISOLINUX");
  if (!isolinux) throw new Error("VMware 麒麟 ISO 缺少 isolinux 目录。");
  const isolinuxData = await input.readRange(isolinux.extent * sectorSize, isolinux.extent * sectorSize + isolinux.size - 1);

  async function extract(upperName: string, target: string): Promise<void> {
    const entry = findEntry(isolinuxData, upperName);
    if (!entry) throw new Error(`VMware 麒麟 ISO 的 isolinux 目录缺少 ${upperName}。`);
    writeFileSync(target, await input.readRange(entry.extent * sectorSize, entry.extent * sectorSize + entry.size - 1));
  }

  await extract("ISOLINUX.BIN", files.isolinuxBin);
  await extract("VMLINUZ", files.vmlinuz);
  await extract("INITRD.IMG", files.initrd);
  for (const [upperName, target] of REQUIRED_ISOLINUX_MODULES) {
    await extract(upperName, { "vesamenu.c32": files.vesamenu, "ldlinux.c32": files.ldlinux, "libcom32.c32": files.libcom32, "libutil.c32": files.libutil }[target]);
  }

  writeFileSync(metadataPath, `${JSON.stringify({ cacheKey: input.cacheKey, volumeLabel }, null, 2)}\n`, "utf8");
  return { ...files, volumeLabel };
}

/** 生成 VMware 麒麟无人值守小引导盘（isohybrid + 注入 Kickstart）。 */
export async function generateVmwareKylinKickstartIso(input: VmwareKylinKickstartIsoInput): Promise<VmwareKylinKickstartIsoResult> {
  mkdirSync(generatedDir, { recursive: true });
  const isoName = `vrc-${safeFileName(input.vm.name)}-kylin-ks-${Date.now().toString(36)}.iso`;
  const localPath = join(generatedDir, isoName);
  const workDir = join(generatedDir, `${safeFileName(input.vm.name)}-vmware-kylin-work`);
  const isolinuxDir = join(workDir, "isolinux");
  rmSync(workDir, { recursive: true, force: true });
  rmSync(localPath, { force: true });
  mkdirSync(isolinuxDir, { recursive: true });
  const xorriso = resolveXorrisoPath();
  try {
    copyFileSync(input.bootFiles.isolinuxBin, join(isolinuxDir, "isolinux.bin"));
    copyFileSync(input.bootFiles.vmlinuz, join(isolinuxDir, "vmlinuz"));
    copyFileSync(input.bootFiles.initrd, join(isolinuxDir, "initrd.img"));
    copyFileSync(input.bootFiles.vesamenu, join(isolinuxDir, "vesamenu.c32"));
    copyFileSync(input.bootFiles.ldlinux, join(isolinuxDir, "ldlinux.c32"));
    copyFileSync(input.bootFiles.libcom32, join(isolinuxDir, "libcom32.c32"));
    copyFileSync(input.bootFiles.libutil, join(isolinuxDir, "libutil.c32"));
    const kernelName = "vmlinuz";
    // 把 open-vm-tools 及其离线依赖打进小盘的 packages/ 目录，安装时从第一光驱本地 rpm 安装，
    // 完全不依赖外网。ESXi 防火墙不允许 guest 回连外部源，离线包是最稳的方式。
    let hasPackages = false;
    if (input.extraRpmDir && existsSync(input.extraRpmDir)) {
      const pkgs = readdirSync(input.extraRpmDir).filter((name) => name.toLowerCase().endsWith(".rpm"));
      if (pkgs.length) {
        const packagesDir = join(workDir, "packages");
        mkdirSync(packagesDir, { recursive: true });
        for (const name of pkgs) copyFileSync(join(input.extraRpmDir, name), join(packagesDir, name));
        hasPackages = true;
      }
    }
    writeFileSync(
      join(isolinuxDir, "isolinux.cfg"),
      buildKylinBootConfig(input, input.bootFiles.volumeLabel, kylinKickstartIsoLabel, kernelName),
      "utf8",
    );
    writeFileSync(join(workDir, "ks.cfg"), buildKylinKickstart(input, hasPackages), "utf8");
    // 关键：-isohybrid-mbr 保留原盘 MBR，使 ESXi BIOS 能把光盘识别为可引导介质。
    await execFileAsync(xorriso, [
      "-as",
      "mkisofs",
      "-o",
      localPath,
      "-V",
      kylinKickstartIsoLabel,
      "-isohybrid-mbr",
      input.bootFiles.isohybridMbr,
      "-b",
      "isolinux/isolinux.bin",
      "-c",
      "isolinux/boot.cat",
      "-no-emul-boot",
      "-boot-load-size",
      "4",
      "-boot-info-table",
      "-isohybrid-gpt-basdat",
      "-R",
      "-J",
      workDir,
    ]);
    return { localPath, isoName };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function removeLocalVmwareKylinKickstartIso(localPath: string): void {
  if (basename(localPath).startsWith("vrc-") && localPath.startsWith(`${generatedDir}/`)) {
    rmSync(localPath, { force: true });
  }
}

/** 麒麟引导参数：inst.text + nomodeset 规避 vmwgfx 死锁，串口便于诊断。 */
function buildKylinBootConfig(
  input: VmwareKylinKickstartIsoInput,
  sourceVolumeLabel: string,
  kickstartLabel: string,
  kernelName: string,
): string {
  const stage2Label = sourceVolumeLabel.replace(/ /g, "\\x20");
  return `default vrc
prompt 1
timeout 30
label vrc
  menu label ^VRC Kylin 无人值守安装
  kernel ${kernelName}
  append initrd=initrd.img inst.stage2=hd:LABEL=${stage2Label} inst.ks=hd:LABEL=${kickstartLabel}:/ks.cfg inst.text console=tty0 console=ttyS0,115200n8 nomodeset quiet
label local
  menu label Boot from ^local drive
  localboot 0xffff
`;
}

/** 麒麟 V10 kickstart：ext4 LVM，%post 里按实际网卡名写静态 IP，可选从第一光驱离线装 open-vm-tools。 */
function buildKylinKickstart(input: VmwareKylinKickstartIsoInput, hasPackages: boolean): string {
  const netmask = cidrToNetmask(input.ipPool.cidr) || "255.255.255.0";
  const dns = sanitizeKickstartValue(input.ipPool.dns[0] || "");
  const gateway = sanitizeKickstartValue(input.ipPool.gateway);
  const ip = sanitizeKickstartValue(input.vm.ip);
  const rootPassword = sanitizeKickstartValue(input.vm.rootPassword || "changeme");
  const hostname = sanitizeHostname(input.vm.name, ip);
  const bastion = buildKylinBastionBlock(input.bastionAllowFrom);
  return `#version=DEVEL
install
cdrom
text
lang zh_CN.UTF-8
keyboard us
timezone Asia/Shanghai --isUtc
rootpw --plaintext ${rootPassword}
firewall --disabled
selinux --disabled
firstboot --disabled
bootloader --location=mbr
zerombr
clearpart --all --initlabel
part /boot --fstype=ext4 --size=1024
part pv.01 --size=1 --grow
volgroup vg00 pv.01
logvol swap --fstype=swap --name=lv_swap --vgname=vg00 --size=2048
logvol / --fstype=ext4 --name=lv_root --vgname=vg00 --size=1 --grow
reboot --eject

%packages --ignoremissing
@core
kernel
%end

%post --log=/root/vrc-kylin-post.log
# 麒麟 V10 用 systemd 可预测网卡名（如 enp0s17），kickstart 的 network 指令按 eth0 写会失效，
# 这里按实际网卡名生成 network-scripts 配置。
IFACE=$(ls /sys/class/net 2>/dev/null | grep -vE '^lo$' | head -1)
[ -z "$IFACE" ] && IFACE=enp0s17
NETDIR=/etc/sysconfig/network-scripts
mkdir -p "$NETDIR"
cat > "$NETDIR/ifcfg-$IFACE" <<VRC_IFCFG
TYPE=Ethernet
BOOTPROTO=none
DEVICE=$IFACE
NAME=$IFACE
ONBOOT=yes
IPADDR=${ip}
NETMASK=${netmask}
GATEWAY=${gateway}
DNS1=${dns}
DEFROUTE=yes
IPV6INIT=no
VRC_IFCFG
hostnamectl set-hostname ${hostname} 2>/dev/null || echo "${hostname}" > /etc/hostname
printf '%s\n' 'root:${rootPassword}' | chpasswd || true
for key in PermitRootLogin PasswordAuthentication UsePAM; do
  case "$key" in
    PermitRootLogin) value=yes ;;
    PasswordAuthentication) value=yes ;;
    UsePAM) value=yes ;;
  esac
  if grep -Eq "^[#[:space:]]*$key[[:space:]]+" /etc/ssh/sshd_config; then
    sed -ri "s|^[#[:space:]]*$key[[:space:]]+.*|$key $value|" /etc/ssh/sshd_config
  else
    printf '%s %s\n' "$key" "$value" >> /etc/ssh/sshd_config
  fi
done
systemctl enable NetworkManager 2>/dev/null || true
systemctl disable firewalld 2>/dev/null || true
systemctl enable sshd
${buildKylinVmToolsBlock(hasPackages)}
${buildKylinConsoleDisplayBlock()}
echo "vrc-kylin-v10-installed $(date -Is) iface=$IFACE" > /etc/vrc-install-marker
${bastion}
%end
`;
}

/**
 * 修复装好系统的控制台显示。
 *
 * 安装阶段为避免 VMware vmwgfx 图形驱动在 anaconda 下卡死，引导参数带 nomodeset，
 * 它会随 kickstart 持久化进目标系统 grub。目标系统走纯 VGA 文本模式（默认 80x25），
 * 字体大、观感与 CentOS 一致，这是期望状态。
 *
 * 注意：不要追加 vga=791 之类模式参数。实测 vga=791（1024x768）会把文本模式提到 128 列、
 * 48 行，字体明显变小（用户明确拒绝）。这里只做两件事：保证 console=tty0 优先、nomodeset 存在；
 * 并兜底清理历史遗留的 vga= 参数。
 *
 * 坑：麒麟 V10 的 grub.cfg 通过 $kernelopts 引用 grubenv（由 grubby 维护），
 * 只改 /etc/default/grub 再 grub2-mkconfig 不会清掉 grubenv 里的旧参数，
 * 重启后 /proc/cmdline 依旧带 vga=791。因此额外用 grubby 清理 kernelopts。
 */
function buildKylinConsoleDisplayBlock(): string {
  return `# 控制台显示：保持默认 80x25 VGA 文本模式（大字体，与 CentOS 观感一致）
if [ -f /etc/default/grub ]; then
  # tty0 放在 ttyS0 之前，确保 VGA 控制台优先接收内核与 getty 输出
  grep -q 'console=tty0' /etc/default/grub || \\
    sed -i 's/console=ttyS0,115200n8/console=tty0 console=ttyS0,115200n8/' /etc/default/grub
  # 确保 nomodeset 存在（避免 vmwgfx 撑大 framebuffer 与 fbcon 错位），兜底防止 anaconda 未持久化
  grep -q 'nomodeset' /etc/default/grub || \\
    sed -i 's/GRUB_CMDLINE_LINUX="\\(.*\\)"/GRUB_CMDLINE_LINUX="\\1 nomodeset"/' /etc/default/grub
  # 兜底清理历史遗留的 vga= 模式参数（会把字体变小，禁止保留）
  sed -i 's/ vga=[0-9]*//g' /etc/default/grub
fi
# 麒麟 V10 grub.cfg 引用 grubenv 的 kernelopts（grubby 维护），需同步清掉旧 vga 参数
if command -v grubby >/dev/null 2>&1; then
  for legacy in vga=790 vga=791 vga=792 vga=793 vga=794 vga=795; do
    grubby --update-kernel=ALL --remove-args="$legacy" >/dev/null 2>&1 || true
  done
fi
grub2-mkconfig -o /boot/grub2/grub.cfg >/dev/null 2>&1 || grub-mkconfig -o /boot/grub2/grub.cfg >/dev/null 2>&1 || true`;
}

/**
 * 从第一光驱（小引导盘）的 packages/ 目录离线安装 open-vm-tools 及其依赖。
 * 安装后启动 vmtoolsd，使 ESXi 能上报 guest 系统类型与 IP（VRC 识别与连接依赖该信息）。
 */
function buildKylinVmToolsBlock(hasPackages: boolean): string {
  if (!hasPackages) return "";
  return `# 离线安装 open-vm-tools（依赖已随引导盘打入 packages/ 目录）
for cd in /dev/sr0 /dev/sr1 /dev/cdrom; do
  [ -b "$cd" ] || continue
  mkdir -p /mnt/vrc-tools
  if mount -o ro "$cd" /mnt/vrc-tools 2>/dev/null && [ -d /mnt/vrc-tools/packages ]; then
    rpm -ivh --nodeps /mnt/vrc-tools/packages/*.rpm >>/root/vrc-kylin-post.log 2>&1 || true
    umount /mnt/vrc-tools 2>/dev/null || true
    break
  fi
  umount /mnt/vrc-tools 2>/dev/null || true
done
systemctl enable vmtoolsd 2>/dev/null || true
systemctl start vmtoolsd 2>/dev/null || true`;
}

/** 堡垒机 SSH 白名单（与 XenServer/VMware CentOS 行为一致：写 AllowUsers）。 */
function buildKylinBastionBlock(bastionAllowFrom?: string[]): string {
  const hosts = (bastionAllowFrom || []).map((item) => item.trim()).filter(Boolean);
  if (!hosts.length) return "";
  const allow = hosts.map((host) => `root@${host}`).join(" ");
  return `# 堡垒机白名单：仅允许指定来源登录 root
grep -q '^AllowUsers ' /etc/ssh/sshd_config || echo 'AllowUsers ${allow}' >> /etc/ssh/sshd_config
systemctl restart sshd 2>/dev/null || true`;
}

/**
 * 解析 open-vm-tools 离线 RPM 目录（随包分发的 assets/kylin-vmtools）。
 * 兼容源码运行（src 同级 assets）与打包运行（dist 同级 assets 或 cwd/assets）。
 */
export function resolveKylinVmToolsRpmDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.VRC_KYLIN_VMTOOLS_DIR,
    join(here, "..", "assets", "kylin-vmtools"),
    join(here, "assets", "kylin-vmtools"),
    join(process.cwd(), "apps/api/assets/kylin-vmtools"),
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (existsSync(candidate) && readdirSync(candidate).some((name) => name.toLowerCase().endsWith(".rpm"))) {
      return candidate;
    }
  }
  return undefined;
}

function cidrToNetmask(cidr: string | undefined): string {
  const match = String(cidr || "").match(/\/(\d{1,2})$/);
  if (!match) return "";
  const prefix = Number(match[1]);
  if (prefix <= 0 || prefix > 32) return "";
  const mask = prefix === 32 ? 0xffffffff : (0xffffffff << (32 - prefix)) >>> 0;
  return [24, 16, 8, 0].map((shift) => (mask >>> shift) & 0xff).join(".");
}

function sanitizeHostname(name: string, ip: string): string {
  const normalized = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (normalized) return normalized;
  return `vrc-${ip.replace(/\./g, "-")}`;
}

/** 防止 kickstart 值注入换行/控制字符。 */
function sanitizeKickstartValue(value: string): string {
  return String(value || "").replace(/[\r\n]/g, "").trim();
}

function safeFileName(value: string): string {
  return String(value || "vm").replace(/[^\w.-]+/g, "_").slice(0, 40) || "vm";
}
