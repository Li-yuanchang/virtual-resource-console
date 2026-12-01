import assert from "node:assert/strict";
import test from "node:test";
import { buildUbuntuAutoinstallUserData, sha512Crypt } from "../src/xenserverUnattendedIso.js";
import type { XenUnattendedIsoInput } from "../src/xenserverUnattendedIso.js";

function input(overrides: Partial<XenUnattendedIsoInput["vm"]> = {}): XenUnattendedIsoInput {
  return {
    connection: { host: "192.0.2.10", port: 22, username: "root", password: "not-used" },
    sourceIsoId: "source-iso",
    sourceIsoName: "ubuntu-24.04.1-desktop-amd64.iso",
    installProfile: "desktop",
    vm: {
      name: "ubu-test-vm",
      ip: "192.168.2.159",
      loginUsername: "ubu",
      rootPassword: "ignored-default-password",
      cpu: 4,
      memoryGiB: 8,
      diskGiB: 100,
      ...overrides,
    },
    ipPool: {
      id: "ubuntu-test",
      name: "Ubuntu test",
      cidr: "192.168.2.0/24",
      gateway: "192.168.2.254",
      dns: ["202.102.152.3"],
      startIp: "192.168.2.20",
      endIp: "192.168.2.250",
      reservedIps: [],
    },
    macAddress: "02:56:52:43:00:1f",
  };
}

test("Ubuntu autoinstall user-data 使用界面「新建用户名」且不落入自定义账号", () => {
  const userData = buildUbuntuAutoinstallUserData(input({ loginUsername: "ubu" }));
  assert.match(userData, /username: ubu/);
  assert.doesNotMatch(userData, /username: vrcadmin/);
  // 界面提供了密码时，必须用该密码的 SHA-512 crypt 哈希，而不是写死的默认值。
  assert.match(userData, /password: "\$6\$/);
  assert.match(userData, /hostname: ubu-test-vm/);
  assert.match(userData, /- 192\.168\.2\.159\/24/);
  assert.match(userData, /via: 192\.168\.2\.254/);
  assert.match(userData, /- 202\.102\.152\.3/);
});

test("Ubuntu autoinstall user-data 缺省新建用户名时回退 ubuntu", () => {
  const userData = buildUbuntuAutoinstallUserData(input({ loginUsername: "  " }));
  assert.match(userData, /username: ubuntu/);
  assert.doesNotMatch(userData, /username: vrcadmin/);
});

test("Ubuntu autoinstall 必须安装并启用 SSH，且使用界面输入的密码", () => {
  // 回归背景：历史上写成 install-server: false 且密码用写死哈希，
  // 导致装完无 sshd、验收永远超时。Ubuntu 24.04 还需 SHA-512 crypt。
  const userData = buildUbuntuAutoinstallUserData(input({ loginUsername: "ubu", rootPassword: "Passw0rd@76" }));
  assert.match(userData, /install-server: true/, "必须安装 sshd");
  assert.match(userData, /allow-pw: true/, "允许密码登录");
  // 密码哈希必须随输入的密码变化（不是固定常量）
  const other = buildUbuntuAutoinstallUserData(input({ loginUsername: "ubu", rootPassword: "AnotherPw@99" }));
  const hashA = userData.match(/password: "([^"]+)"/)?.[1];
  const hashB = other.match(/password: "([^"]+)"/)?.[1];
  assert.ok(hashA && hashA.startsWith("$6$"), "密码应为 SHA-512 crypt");
  assert.notEqual(hashA, hashB, "不同密码应产生不同哈希");
  // 授予 sudo 并确保 ssh 服务启动
  assert.match(userData, /usermod -aG sudo ubu/);
  assert.match(userData, /systemctl enable ssh/);
});

test("sha512Crypt 与 openssl passwd -6 结果一致", () => {
  // 固定盐值下哈希必须稳定，保证与系统 crypt 兼容。
  const h = sha512Crypt("ubuntu", "vrcu24");
  assert.equal(h, "$6$vrcu24$TqH8iAtbyxAulEYDxaMO4UBUP7.PRT7YtXJahze4WKKfOmAZRviCVUa4Z20jlOebYPbKjIdUjcIv5J/yhloDS.");
});
