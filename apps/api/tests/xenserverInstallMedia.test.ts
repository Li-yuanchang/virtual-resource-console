import { readFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";

test("boots Linux unattended installs from the generated auxiliary ISO", async () => {
  const source = await readFile(new URL("../src/xenserver.ts", import.meta.url), "utf8");
  const start = source.indexOf("elif should_use_unattended_install");
  const end = source.indexOf("else\n  xe vm-param-set uuid=\"$vm_uuid\" HVM-boot-policy", start);
  assert.ok(start >= 0 && end > start, "missing XenServer Linux unattended installation branch");
  const branch = source.slice(start, end);

  assert.match(branch, /boot_iso_uuid="\$VRC_ISO_UUID"/);
  assert.match(branch, /if \[ -n "\$VRC_AUX_ISO_UUID" \]; then/);
  assert.match(branch, /boot_iso_uuid="\$VRC_AUX_ISO_UUID"/);
  assert.match(branch, /attach_iso "\$vm_uuid" "\$boot_iso_uuid"/);
  assert.doesNotMatch(branch, /attach_iso "\$vm_uuid" "\$VRC_ISO_UUID"/);
});

test("Ubuntu autoinstall 新建 VM 必须光驱优先引导（order=cd），否则空盘直接崩溃关机", async () => {
  // 回归背景：Ubuntu 分支曾误写成 order=dc，新建 VM 空盘引导失败，
  // Xen 9 秒内判定 crashed 并关机，安装器从未运行，任务卡在 install-guest 直到超时。
  const source = await readFile(new URL("../src/xenserver.ts", import.meta.url), "utf8");
  const start = source.indexOf('elif [ "$VRC_INSTALL_MEDIA_MODE" = "ubuntu-autoinstall" ]');
  const end = source.indexOf("elif should_use_unattended_install", start);
  assert.ok(start >= 0 && end > start, "未找到 ubuntu-autoinstall 分支");
  const branch = source.slice(start, end);
  assert.match(branch, /HVM-boot-params:order=cd/, "Ubuntu 无人值守首启必须光驱优先（cd）");
  assert.doesNotMatch(branch, /HVM-boot-params:order=dc/, "不得使用 dc，会导致空盘引导失败关机");
});

test("安装完成后必须弹出所有 CD 光驱（双光驱不能只弹一张）", async () => {
  // 回归背景：旧实现用 awk '{print $1}' 只处理第一个 CD，
  // Ubuntu 双光驱方案（CIDATA + 原版 ISO）残留第二张盘 → 重启又进安装器 → 无限重装。
  const source = await readFile(new URL("../src/installSourceService.ts", import.meta.url), "utf8");
  const start = source.indexOf("export async function prepareXenVmForInstalledBoot");
  assert.ok(start >= 0, "缺少 prepareXenVmForInstalledBoot");
  const body = source.slice(start, start + 2600);
  assert.match(body, /for cd_vbd in \$\(xe vbd-list vm-uuid="\$vm_uuid" type=CD/, "必须遍历所有 CD 光驱");
  assert.match(body, /xe vbd-eject uuid="\$cd_vbd"/, "必须对每个 CD 执行 eject");
  // 引导顺序必须切回硬盘优先
  assert.match(body, /HVM-boot-params:order=dc/);
});
