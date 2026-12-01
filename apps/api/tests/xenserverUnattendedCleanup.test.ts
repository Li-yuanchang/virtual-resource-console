import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, chmodSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeTreeWritable, removeDirTree, bundledXorrisoPlatformDir } from "../src/xenserverUnattendedIso.js";

/**
 * 回归背景：源 ISO 以 `mount -o loop,ro` 只读挂载，其 boot/grub 目录是 555。
 * 复制到本地工作目录后仍为 555，导致 finally 里 rmSync 报
 * `EACCES: permission denied, rmdir .../boot/grub/fonts`，
 * 且该异常覆盖了任务真实结果，把已成功生成 ISO 的任务判为失败。
 */

function buildReadOnlyTree(): string {
  const root = mkdtempSync(join(tmpdir(), "vrc-ro-tree-"));
  const fontsDir = join(root, "boot", "grub", "fonts");
  mkdirSync(fontsDir, { recursive: true });
  writeFileSync(join(fontsDir, "unicode.pf2"), "font-data");
  writeFileSync(join(root, "boot", "grub", "grub.cfg"), "cfg");
  // 模拟只读 ISO 的权限：目录 555，文件 444
  chmodSync(join(fontsDir, "unicode.pf2"), 0o444);
  chmodSync(fontsDir, 0o555);
  chmodSync(join(root, "boot", "grub"), 0o555);
  return root;
}

test("removeDirTree deletes a tree copied from a read-only ISO mount", () => {
  const root = buildReadOnlyTree();
  assert.ok(existsSync(root), "测试目录应已创建");

  // 修复前：这里会抛 EACCES（父目录 555 无写权限，无法 unlink 子项）
  assert.doesNotThrow(() => removeDirTree(root));
  assert.equal(existsSync(root), false, "只读目录树应被完整删除");
});

test("makeTreeWritable restores write permission on read-only directories", () => {
  const root = buildReadOnlyTree();
  try {
    makeTreeWritable(root);
    // 恢复后应能正常创建/删除子项
    const probe = join(root, "boot", "grub", "fonts", "probe.txt");
    assert.doesNotThrow(() => writeFileSync(probe, "ok"));
    assert.ok(existsSync(probe));
    assert.deepEqual(readdirSync(join(root, "boot", "grub", "fonts")).includes("probe.txt"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removeDirTree tolerates a missing directory", () => {
  const missing = join(tmpdir(), `vrc-not-exist-${Date.now().toString(36)}`);
  assert.equal(existsSync(missing), false);
  // force 语义：目录不存在时不应抛错
  assert.doesNotThrow(() => removeDirTree(missing));
});

test("removeDirTree clears a read-only cache dir before re-extraction", () => {
  // 回归背景：iso-cache 里可能残留旧的只读 grub 目录（权限 555），
  // tar -xf 解压时报 "Can't unlink already-existing object"。
  // 解压前必须先删掉旧目录。
  const parent = mkdtempSync(join(tmpdir(), "vrc-cache-parent-"));
  const grubDir = join(parent, "grub");
  const fonts = join(grubDir, "fonts");
  mkdirSync(fonts, { recursive: true });
  writeFileSync(join(fonts, "unicode.pf2"), "old");
  writeFileSync(join(grubDir, "grub.cfg"), "old");
  chmodSync(join(fonts, "unicode.pf2"), 0o444);
  chmodSync(fonts, 0o555);
  chmodSync(grubDir, 0o555);

  try {
    assert.doesNotThrow(() => removeDirTree(grubDir));
    assert.equal(existsSync(grubDir), false, "只读旧缓存目录应被删除以便重新解压");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("source ISO mount release only touches /tmp/vrc-source-iso-* paths", async () => {
  // 回归背景：readSourceIsoInfo 挂载源 ISO 后从不卸载，每次创建泄漏一个 loop 挂载点。
  // 释放逻辑必须严格限定在 /tmp/vrc-source-iso-* 前缀，避免误卸其它挂载。
  const source = await readFile(new URL("../src/xenserverUnattendedIso.ts", import.meta.url), "utf8");
  const start = source.indexOf("export async function releaseSourceIsoMount");
  assert.ok(start >= 0, "缺少 releaseSourceIsoMount 实现");
  const body = source.slice(start, start + 1400);
  assert.match(body, /\/tmp\/vrc-source-iso-\*/, "必须限定挂载点前缀");
  assert.match(body, /mountpoint -q/, "卸载前必须确认挂载点存在");
  assert.match(body, /losetup -d/, "需显式 detach 遗留 loop 设备");
});

test("source ISO mount is NOT released during prepare (installer still needs repo)", async () => {
  // 回归背景（重要）：源 ISO 的 loop 挂载是安装源 $sourceId/repo 软链接的目标，
  // 安装器在 VM 启动后异步拉包。若在 prepare/create-vm 阶段就释放，
  // 安装器请求 .treeinfo / Packages/*.rpm 会全部 404 → 任务卡死。
  // 因此 prepare 函数内绝不能调用 releaseSourceIsoMount。
  const source = await readFile(new URL("../src/xenserverUnattendedIso.ts", import.meta.url), "utf8");
  const releaseCalls = source.match(/await releaseSourceIsoMount\(/g) || [];
  assert.equal(releaseCalls.length, 0, `prepare 阶段不应释放源 ISO 挂载，实际发现 ${releaseCalls.length} 处调用`);
  // 定义本身仍需保留，供任务结束清理调用。
  assert.ok(source.includes("export async function releaseSourceIsoMount"), "releaseSourceIsoMount 定义必须保留");
});

test("install source cleanup releases the source ISO mount at task end", async () => {
  // 释放必须发生在任务收尾（cleanupXenInstallSources），此时安装器已不再需要 repo。
  const source = await readFile(new URL("../src/installSourceService.ts", import.meta.url), "utf8");
  const start = source.indexOf("export async function cleanupXenInstallSources");
  assert.ok(start >= 0, "缺少 cleanupXenInstallSources 实现");
  const body = source.slice(start, start + 1200);
  assert.match(body, /releaseSourceIsoMount/, "任务结束清理必须释放源 ISO 挂载");
  assert.match(body, /sourceInfo\?\.mountDir|mountDir/, "需从安装源记录取挂载点");
});

test("bundled xorriso platform dir matches the resources/bin layout", () => {
  // 回归背景：仓库里随包目录叫 mac-arm64 / mac-x64 / win-x64，
  // 但旧代码用 `${process.platform}-${process.arch}` 推导出 darwin-arm64 / win32-x64，
  // 两者对不上 → Windows/macOS 客户端永远找不到随包 xorriso。
  assert.equal(bundledXorrisoPlatformDir("darwin", "arm64"), "mac-arm64");
  assert.equal(bundledXorrisoPlatformDir("darwin", "x64"), "mac-x64");
  assert.equal(bundledXorrisoPlatformDir("win32", "x64"), "win-x64");
});
