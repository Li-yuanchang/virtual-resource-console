import assert from "node:assert/strict";
import test from "node:test";
import { isKylinImage } from "../src/vmwareKylinUnattendedIso.js";

test("isKylinImage 识别麒麟 V10 Server ISO 名称", () => {
  assert.equal(isKylinImage("Kylin-Server-V10-SP3-2403-Release-20240426-x86_64.iso"), true);
  assert.equal(isKylinImage("Kylin-Desktop-V10-SP1-2403-HWE-Release-20240430-x86_64.iso"), true);
  assert.equal(isKylinImage("银河麒麟高级服务器操作系统.iso"), true);
});

test("isKylinImage 不误判其它 Linux 与 Windows 镜像", () => {
  assert.equal(isKylinImage("CentOS-7-x86_64-DVD-1511.iso"), false);
  assert.equal(isKylinImage("ubuntu-24.04.5-live-server-amd64.iso"), false);
  assert.equal(isKylinImage("cn_windows_server_2008_r2_standard.iso"), false);
  assert.equal(isKylinImage(""), false);
});

test("isKylinImage 大小写不敏感", () => {
  assert.equal(isKylinImage("KYLIN-server-x86_64.iso"), true);
  assert.equal(isKylinImage("kylin.iso"), true);
});
