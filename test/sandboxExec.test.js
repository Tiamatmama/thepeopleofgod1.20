'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SandboxExec = require('../src/core/sandboxExec');
const CodeIntegrity = require('../src/tools/codeIntegrity');

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-exec-'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts', 'sandbox-run.ps1'), '# stub\n');
  return root;
}

function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

// 沙箱不可用时，策略必须先于通道生效：不能因为没沙箱就把关机命令直接丢给宿主
test('沙箱不可用 + 关机命令：policyBlocked=true，且不走宿主通道', async () => {
  const root = makeRoot();
  try {
    const sandbox = new SandboxExec({
      projectRoot: root,
      available: false,
      tmpDir: path.join(root, 'data', 'tmp'),
      env: { SANDBOX_ENABLED: 'true', SANDBOX_MODE: 'account' }
    });
    let hostCalled = false;
    sandbox.execOnHost = () => {
      hostCalled = true;
      return Promise.resolve({ success: true });
    };

    const result = await sandbox.run('shutdown /s /t 0');

    assert.equal(hostCalled, false, '不允许落到宿主通道');
    assert.equal(result.success, false);
    assert.equal(result.sandbox.policyBlocked, true);
  } finally {
    cleanup(root);
  }
});

// 凭据文件缺失时不能静默降级成本机执行，必须可判定
test('账户模式但凭据缺失：degraded=true 且拒绝执行', async () => {
  const root = makeRoot();
  try {
    const sandbox = new SandboxExec({
      projectRoot: root,
      available: true,
      tmpDir: path.join(root, 'data', 'tmp'),
      env: {
        SANDBOX_ENABLED: 'true',
        SANDBOX_MODE: 'account',
        SANDBOX_CREDENTIAL_FILE: path.join(root, 'data', 'missing-credential.json')
      }
    });
    let hostCalled = false;
    sandbox.execOnHost = () => {
      hostCalled = true;
      return Promise.resolve({ success: true });
    };

    const result = await sandbox.run('echo hi');

    assert.equal(hostCalled, false);
    assert.equal(result.success, false);
    assert.equal(result.sandbox.degraded, true);
    assert.equal(result.sandbox.policyBlocked, false);
  } finally {
    cleanup(root);
  }
});

// 空签名 {"files":{}} 不能算「校验通过」
test('codeIntegrity：空签名文件必须判定为不通过', () => {
  const root = makeRoot();
  try {
    fs.writeFileSync(path.join(root, '.code-signature'), JSON.stringify({ files: {} }), 'utf8');
    const integrity = new CodeIntegrity(root);
    const result = integrity.verifyIntegrity();
    assert.equal(result.valid, false);
  } finally {
    cleanup(root);
  }
});

// cmd 的重定向失败不改 ERRORLEVEL：只能靠 stderr 判出来，否则「没写成」会被报成成功
test('redirectionFailure：只认重定向类错误，普通 stderr 不误判', () => {
  assert.equal(SandboxExec.redirectionFailure('Access is denied.'), 'Access is denied');
  assert.equal(SandboxExec.redirectionFailure('拒绝访问。'), '拒绝访问');
  assert.equal(SandboxExec.redirectionFailure('系统找不到指定的路径。'), '找不到指定的路径');
  assert.equal(SandboxExec.redirectionFailure(''), null);
  assert.equal(SandboxExec.redirectionFailure(undefined), null);
  assert.equal(SandboxExec.redirectionFailure('warning: deprecated api'), null);
});
