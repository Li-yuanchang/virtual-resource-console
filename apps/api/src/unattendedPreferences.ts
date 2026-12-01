import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getVrcDataFile } from "./appPaths.js";
import { readLocalJsonConfig, writeLocalJsonConfig } from "./localConfigFile.js";

/**
 * 无人值守安装的运行配置。
 *
 * 历史上这些路径是写死的（getVrcDataFile("generated-isos") 等），且 ISO 生成工具
 * （xorriso）只按 macOS Homebrew 路径探测，导致：
 *   1) 用户无法把生成目录放到空间更大的磁盘；
 *   2) Windows/Linux 用户无法指定自带的 xorriso。
 * 这里把它们统一收敛为可配置项，默认值保持原有行为。
 */
export interface UnattendedPreferences {
  /** ISO 组装的工作目录（临时文件、生成的辅助 ISO）。留空表示默认数据目录下 generated-isos。 */
  workDir: string;
  /** 源 ISO 缓存目录。留空表示默认数据目录下 iso-cache。 */
  cacheDir: string;
  /** xorriso 可执行文件路径。留空表示自动探测（随包二进制 → 系统路径 → PATH）。 */
  xorrisoPath: string;
}

export const defaultUnattendedPreferences: UnattendedPreferences = {
  workDir: "",
  cacheDir: "",
  xorrisoPath: "",
};

const preferenceFile = getVrcDataFile("unattended-config.json");

/** 读取无人值守配置；文件不存在或损坏时回落到默认值。 */
export function getUnattendedPreferences(): UnattendedPreferences {
  return readLocalJsonConfig<UnattendedPreferences>({
    filePath: preferenceFile,
    label: "无人值守配置",
    normalize: (input) => normalizeUnattendedPreferences(input as Partial<UnattendedPreferences>),
    onMissing: () => ({ ...defaultUnattendedPreferences }),
    onInvalid: () => ({ ...defaultUnattendedPreferences }),
  });
}

/** 保存无人值守配置（部分更新）。 */
export function saveUnattendedPreferences(input: Partial<UnattendedPreferences>): UnattendedPreferences {
  const next = normalizeUnattendedPreferences({ ...getUnattendedPreferences(), ...input });
  writeLocalJsonConfig(preferenceFile, next);
  return next;
}

/** 归一化：仅保留字符串，去首尾空格；空串表示"使用默认"。 */
export function normalizeUnattendedPreferences(input: Partial<UnattendedPreferences>): UnattendedPreferences {
  return {
    workDir: typeof input.workDir === "string" ? input.workDir.trim() : "",
    cacheDir: typeof input.cacheDir === "string" ? input.cacheDir.trim() : "",
    xorrisoPath: typeof input.xorrisoPath === "string" ? input.xorrisoPath.trim() : "",
  };
}

/** 解析生成目录：用户配置优先（支持 ~ 展开），否则默认 <数据目录>/generated-isos。 */
export function resolveUnattendedWorkDir(): string {
  const configured = getUnattendedPreferences().workDir;
  if (configured) return resolve(expandHome(configured));
  return getVrcDataFile("generated-isos");
}

/** 解析缓存目录：用户配置优先，否则默认 <数据目录>/iso-cache。 */
export function resolveUnattendedCacheDir(): string {
  const configured = getUnattendedPreferences().cacheDir;
  if (configured) return resolve(expandHome(configured));
  return getVrcDataFile("iso-cache");
}

/** 展开开头的 ~ 为用户主目录（跨平台：Windows 的 homedir 同样有效）。 */
export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}

/** 诊断信息：返回各目录是否可写、xorriso 是否可用，供设置页展示。 */
export function inspectUnattendedEnvironment(resolvedXorriso: string | null): {
  workDir: string;
  cacheDir: string;
  workDirExists: boolean;
  cacheDirExists: boolean;
  xorrisoPath: string;
  xorrisoConfigured: string;
} {
  const workDir = resolveUnattendedWorkDir();
  const cacheDir = resolveUnattendedCacheDir();
  return {
    workDir,
    cacheDir,
    workDirExists: existsSync(workDir),
    cacheDirExists: existsSync(cacheDir),
    xorrisoPath: resolvedXorriso ?? "",
    xorrisoConfigured: getUnattendedPreferences().xorrisoPath,
  };
}
