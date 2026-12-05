// 构建后把 assets 同步到 dist，保证 electron 打包（extraResources: ../api/dist → api）时
// 麒麟 open-vm-tools 离线 RPM 一并随包分发。纯 Node 实现，跨平台（无 cp -r 依赖）。
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(here, "..", "assets");
const distAssets = join(here, "..", "dist", "assets");

if (existsSync(assetsDir)) {
  mkdirSync(distAssets, { recursive: true });
  cpSync(assetsDir, distAssets, { recursive: true });
  console.log(`[build] assets 已同步到 dist: ${distAssets}`);
} else {
  console.log("[build] 无 assets 目录，跳过");
}
