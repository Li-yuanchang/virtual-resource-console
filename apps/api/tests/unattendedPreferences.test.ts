import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/**
 * 无人值守配置：默认值、归一化、路径解析。
 * 这些测试用临时 VRC_DATA_DIR，避免污染真实用户配置。
 */

const dataDir = mkdtempSync(join(tmpdir(), "vrc-unattended-"));
process.env.VRC_DATA_DIR = dataDir;

const {
  defaultUnattendedPreferences,
  getUnattendedPreferences,
  saveUnattendedPreferences,
  resolveUnattendedWorkDir,
  resolveUnattendedCacheDir,
  expandHome,
} = await import("../src/unattendedPreferences.js");

test("默认配置为空白（表示使用内置默认路径）", () => {
  assert.deepEqual(getUnattendedPreferences(), defaultUnattendedPreferences);
  assert.equal(defaultUnattendedPreferences.workDir, "");
  assert.equal(defaultUnattendedPreferences.cacheDir, "");
  assert.equal(defaultUnattendedPreferences.xorrisoPath, "");
});

test("未配置时目录回落到数据目录下的固定子目录", () => {
  assert.equal(resolveUnattendedWorkDir(), join(dataDir, "generated-isos"));
  assert.equal(resolveUnattendedCacheDir(), join(dataDir, "iso-cache"));
});

test("自定义目录生效，并去除首尾空格", () => {
  saveUnattendedPreferences({ workDir: "  /tmp/vrc-work  ", cacheDir: "/tmp/vrc-cache" });
  assert.equal(resolveUnattendedWorkDir(), "/tmp/vrc-work");
  assert.equal(resolveUnattendedCacheDir(), "/tmp/vrc-cache");
  // 恢复默认，避免影响后续用例
  saveUnattendedPreferences({ workDir: "", cacheDir: "" });
  assert.equal(resolveUnattendedWorkDir(), join(dataDir, "generated-isos"));
});

test("xorriso 路径可按用户配置保存与读取", () => {
  saveUnattendedPreferences({ xorrisoPath: "/opt/custom/xorriso" });
  assert.equal(getUnattendedPreferences().xorrisoPath, "/opt/custom/xorriso");
  saveUnattendedPreferences({ xorrisoPath: "" });
  assert.equal(getUnattendedPreferences().xorrisoPath, "");
});

test("expandHome 展开 ~ 前缀", () => {
  const expanded = expandHome("~/vrc-iso");
  assert.ok(!expanded.startsWith("~"), "不应保留 ~ 前缀");
  assert.ok(expanded.endsWith("vrc-iso"));
  assert.equal(expandHome("/absolute/path"), "/absolute/path");
});

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
