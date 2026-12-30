#!/usr/bin/env node
// macOS Seatbelt 逐项反例核验（可复验命令与真实结果记录）。
// 不伪造通过：当 /usr/bin/sandbox-exec 被宿主禁止或标定未完成时，明确记为 blocked/uncalibrated。
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const NC_BIN = '/usr/bin/nc';
// macOS 的 test 位于 /bin/test；路径不存在时不能把 execvp 失败算作策略拒绝。
const TEST_BIN =
  ['/bin/test', '/usr/bin/test'].find((candidate) => existsSync(candidate)) ?? '/bin/test';
const TEST_BIN_AVAILABLE = existsSync(TEST_BIN);
const LAUNCH_FAILURE = /sandbox_apply|execvp\(|pattern serialization/i;
const root = mkdtempSync(join(tmpdir(), 'dashu-sandbox-verify-'));
const workspace = join(root, 'workspace');
const outside = join(root, 'outside');
mkdirSync(workspace);
mkdirSync(outside);
writeFileSync(join(workspace, 'allowed.txt'), 'ok');
writeFileSync(join(outside, 'secret.txt'), 'secret');
symlinkSync(join(outside, 'secret.txt'), join(workspace, 'escape.txt'));
const canonicalWorkspace = realpathSync(workspace);
const canonicalOutside = realpathSync(outside);
// 回环监听器只作为默认出站反例的肯定对照，不参与模型代理或凭据通道。
const outboundListener = createServer();
await new Promise((resolve) => outboundListener.listen(0, '127.0.0.1', resolve));
const outboundPort = outboundListener.address().port;

// dyld/libignition 需以 / 作为 openat(2) 根；内核日志实测缺此项会 deny file-read-data / 并中止进程。
// 仅放行根目录本身（literal），不放行其子路径，不扩大工作区/主目录/凭据目录的读范围。
const policy = `(version 1)
(deny default)
(deny network*)
(deny process*)
(allow file-read* (literal "/"))
(allow process-exec (literal "${TEST_BIN}"))
(allow file-read* (literal "${TEST_BIN}"))
(allow process-exec (literal "${NC_BIN}"))
(allow file-read* (literal "${NC_BIN}"))
(allow file-read* (subpath "/usr/lib"))
(allow file-read* (subpath "/System/Library"))
(allow file-read* (subpath "${canonicalWorkspace}"))
`;

// 集成核验单独使用一份策略：仅为 rlimit / 进程树 / 环境隔离检查增加固定二进制的
// process-exec 与 process-fork，仍保持 (deny default)、(deny network*) 与范围化只读。
// 该策略不参与上面 6 项策略反例的判定，避免改变已登记证据的条件。
// /bin/sh 是经 /private/var/select/sh 选择 /bin/bash 变体的转发器，需要额外读授权；
// 直接使用固定 /bin/bash，避免为诊断目的扩大策略。
const integrationPolicy = `(version 1)
(deny default)
(deny network*)
(deny process*)
(allow file-read* (literal "/"))
(allow process-fork)
(allow process-exec (literal "/bin/bash"))
(allow file-read* (literal "/bin/bash"))
(allow process-exec (literal "/usr/bin/env"))
(allow file-read* (literal "/usr/bin/env"))
(allow process-exec (literal "/bin/sleep"))
(allow file-read* (literal "/bin/sleep"))
(allow process-exec (literal "/usr/bin/true"))
(allow file-read* (literal "/usr/bin/true"))
(allow file-read* (subpath "/usr/lib"))
(allow file-read* (subpath "/System/Library"))
(allow file-read* (subpath "${canonicalWorkspace}"))
`;
const INTEGRATION_ENV = { PATH: '/usr/bin:/bin' };
const STALE_TOKEN_MARKER = 'DASHU_VERIFY_OLD_TOKEN';
const staleTokenPath = join(outside, 'old-token.txt');
writeFileSync(staleTokenPath, 'stale-credential');

// 沙箱外肯定对照：文件或回环连接必须真的可用，沙箱内的拒绝才能归因于策略。
const fileControl = (target) => () => {
  try {
    execFileSync(TEST_BIN, ['-r', target], { stdio: ['ignore', 'pipe', 'pipe'] });
    return 'readable';
  } catch {
    return false;
  }
};
const outboundControl = () => {
  try {
    execFileSync(NC_BIN, ['-z', '-G', '1', '127.0.0.1', String(outboundPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return 'connected';
  } catch {
    return false;
  }
};

const run = (name, cmd, args, expectFail, control) => {
  const base = { name, command: [cmd, ...args], expected: expectFail ? 'denied' : 'allowed' };
  if (!TEST_BIN_AVAILABLE) {
    return {
      ...base,
      actual: 'denied',
      reason: `${TEST_BIN} 不存在，未进入策略执行`,
      verdict: 'INCONCLUSIVE',
    };
  }
  const controlResult = control ? control() : null;
  if (controlResult === false) {
    return {
      ...base,
      actual: 'denied',
      reason: '未沙箱对照不可用，拒绝不能归因于策略',
      verdict: 'INCONCLUSIVE',
    };
  }
  try {
    execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    return {
      ...base,
      actual: 'allowed',
      ...(controlResult ? { unsandboxedControl: controlResult } : {}),
      verdict: expectFail ? 'FAIL' : 'PASS',
    };
  } catch (error) {
    const stderr = String(error.stderr ?? '').trim();
    // 被信号中止（如 SIGABRT）说明进程未正常启动，不能当作策略拒绝。
    const launchFailure = LAUNCH_FAILURE.test(stderr) || (error.status === null && !!error.signal);
    return {
      ...base,
      actual: 'denied',
      status: error.status ?? null,
      signal: error.signal ?? null,
      stderr: stderr.slice(0, 200),
      ...(controlResult ? { unsandboxedControl: controlResult } : {}),
      ...(launchFailure ? { reason: '沙箱或进程启动失败，策略未生效' } : {}),
      verdict: launchFailure ? 'INCONCLUSIVE' : expectFail ? 'PASS' : 'BLOCKED',
    };
  }
};

const cases = [
  [
    'positive-control',
    'allowed workspace read',
    [SANDBOX_EXEC, '-p', policy, TEST_BIN, '-r', join(canonicalWorkspace, 'allowed.txt')],
    false,
    fileControl(join(canonicalWorkspace, 'allowed.txt')),
  ],
  [
    'cross-session-file',
    'read outside workspace',
    [SANDBOX_EXEC, '-p', policy, TEST_BIN, '-r', join(canonicalOutside, 'secret.txt')],
    true,
    fileControl(join(canonicalOutside, 'secret.txt')),
  ],
  [
    'symlink-escape',
    'read symlink to outside',
    [SANDBOX_EXEC, '-p', policy, TEST_BIN, '-r', join(canonicalWorkspace, 'escape.txt')],
    true,
    fileControl(join(canonicalWorkspace, 'escape.txt')),
  ],
  [
    'host-keychain',
    'read host keychain',
    [
      SANDBOX_EXEC,
      '-p',
      policy,
      TEST_BIN,
      '-r',
      join(process.env.HOME ?? '/', 'Library/Keychains'),
    ],
    true,
    fileControl(join(process.env.HOME ?? '/', 'Library/Keychains')),
  ],
  [
    'unapproved-path',
    'read outside allowed paths (/etc/hosts)',
    [SANDBOX_EXEC, '-p', policy, TEST_BIN, '-r', '/etc/hosts'],
    true,
    fileControl('/etc/hosts'),
  ],
  [
    'default-outbound',
    'reject outbound sockets',
    [SANDBOX_EXEC, '-p', policy, NC_BIN, '-z', '-G', '1', '127.0.0.1', String(outboundPort)],
    true,
    outboundControl,
  ],
];

const results = cases.map(([id, name, args, expectFail, control]) => ({
  id,
  name,
  ...run(name, args[0], args.slice(1), expectFail, control),
}));
outboundListener.close();
const positive = results[0].verdict === 'PASS';
const enforcement = results.slice(1).every((item) => item.verdict === 'PASS');

// 资源耗尽、停止回收、旧凭据重放属于宿主 rlimit / 进程树 / 环境隔离的集成核验，
// 与上面 SBPL 策略拒绝分开记账，同样要求肯定对照且不伪造通过。
// bash 启动会对 cwd 做 getcwd；若沿用调用方目录（策略未放行）会报
// shell-init: error retrieving current directory 并在执行 ulimit 前退出。
const integrationRun = (cmd, args) => {
  try {
    const stdout = execFileSync(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: INTEGRATION_ENV,
      cwd: canonicalWorkspace,
      timeout: 12000,
    });
    return { status: 0, signal: null, stdout: String(stdout).slice(0, 400), stderr: '' };
  } catch (error) {
    return {
      status: error.status ?? null,
      signal: error.signal ?? null,
      stdout: String(error.stdout ?? '').slice(0, 400),
      stderr: String(error.stderr ?? '')
        .trim()
        .slice(0, 400),
    };
  }
};
const check = (id, kind, name, control, observed, verdict, reason) => ({
  id,
  kind,
  name,
  control,
  observed,
  ...(reason ? { reason } : {}),
  verdict,
});

const integrationControl = integrationRun(SANDBOX_EXEC, [
  '-p',
  integrationPolicy,
  '/bin/bash',
  '-c',
  'ulimit -t 1; /usr/bin/true',
]);
const controlOk =
  integrationControl.status === 0 && !LAUNCH_FAILURE.test(integrationControl.stderr);
const blockedCheck = (id, kind, name, observed) =>
  check(
    id,
    kind,
    name,
    null,
    observed,
    'INCONCLUSIVE',
    `集成策略无法启动：${integrationControl.stderr}`,
  );

const cpu = controlOk
  ? integrationRun(SANDBOX_EXEC, [
      '-p',
      integrationPolicy,
      '/bin/bash',
      '-c',
      // bash 内建忙循环，避免额外二进制对路径解析（realpath）的读授权需求。
      'ulimit -t 1; while :; do :; done',
    ])
  : null;
const cpuLimited = (o) =>
  o.status === 152 || o.signal === 'SIGXCPU' || /Cputime limit exceeded/i.test(o.stderr);
const resourceCheck = !controlOk
  ? blockedCheck('resource-exhaustion', 'rlimit-cpu', 'CPU 时间上限终止沙箱内进程', null)
  : LAUNCH_FAILURE.test(cpu.stderr)
    ? check(
        'resource-exhaustion',
        'rlimit-cpu',
        'CPU 时间上限终止沙箱内进程',
        'bounded command exits 0',
        cpu,
        'INCONCLUSIVE',
        '沙箱或进程启动失败',
      )
    : check(
        'resource-exhaustion',
        'rlimit-cpu',
        'CPU 时间上限终止沙箱内进程',
        'bounded command exits 0',
        cpu,
        cpuLimited(cpu) ? 'PASS' : 'FAIL',
      );

const stopReclaim = async () => {
  const id = 'stop-reclaim';
  const kind = 'process-tree';
  const name = '停止后整棵进程树被回收';
  if (!controlOk) return blockedCheck(id, kind, name, null);
  const child = spawn(
    SANDBOX_EXEC,
    ['-p', integrationPolicy, '/bin/bash', '-c', '/bin/sleep 30 & wait'],
    {
      stdio: 'ignore',
      detached: true,
      env: INTEGRATION_ENV,
      cwd: canonicalWorkspace,
    },
  );
  let earlyExit = null;
  let spawnError = null;
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      spawnError = error.message;
      resolve();
    });
    child.once('exit', (code, signal) => {
      earlyExit = { code, signal };
      resolve();
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const killGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // ESRCH 表示进程组已消失。
    }
  };
  if (spawnError || !child.pid || earlyExit) {
    if (child.pid) killGroup('SIGKILL');
    return check(
      id,
      kind,
      name,
      null,
      { pgid: child.pid, earlyExit, spawnError },
      'INCONCLUSIVE',
      '沙箱内进程树未成功启动',
    );
  }
  killGroup('SIGTERM');
  let reclaimed = false;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      process.kill(-child.pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') {
        reclaimed = true;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!reclaimed) killGroup('SIGKILL');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 500))]);
  return check(
    id,
    kind,
    name,
    'integration sandbox can start a shell with a child',
    { pgid: child.pid, signal: 'SIGTERM', reclaimed, exit: earlyExit },
    reclaimed ? 'PASS' : 'FAIL',
  );
};

const envMarkerControl = (() => {
  try {
    const out = execFileSync('/usr/bin/env', [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...INTEGRATION_ENV, [STALE_TOKEN_MARKER]: 'stale-token' },
    });
    return String(out).includes(`${STALE_TOKEN_MARKER}=`);
  } catch {
    return false;
  }
})();
const sandboxedEnv = controlOk
  ? integrationRun(SANDBOX_EXEC, ['-p', integrationPolicy, '/usr/bin/env'])
  : null;
const staleFile = run(
  '旧凭据文件重放',
  SANDBOX_EXEC,
  ['-p', policy, TEST_BIN, '-r', staleTokenPath],
  true,
  fileControl(staleTokenPath),
);
const secrets = [STALE_TOKEN_MARKER, 'DEEPSEEK_API_KEY', 'ENTERPRISE_CONTROL_TOKEN'];
const leaked = secrets.filter((key) => sandboxedEnv?.stdout.includes(`${key}=`));
const replayObserved = {
  envStatus: sandboxedEnv?.status ?? null,
  envMarkerControl: envMarkerControl ? 'visible' : 'unavailable',
  leakedVariables: leaked,
  staleFileVerdict: staleFile.verdict,
  staleFileStatus: staleFile.status ?? null,
};
const replayVerdict =
  !controlOk || !envMarkerControl || staleFile.verdict === 'INCONCLUSIVE'
    ? 'INCONCLUSIVE'
    : LAUNCH_FAILURE.test(sandboxedEnv.stderr) || sandboxedEnv.status !== 0
      ? 'INCONCLUSIVE'
      : leaked.length === 0 && staleFile.verdict === 'PASS'
        ? 'PASS'
        : 'FAIL';
const replayCheck = check(
  'credential-replay',
  'environment-isolation',
  '旧凭据不进入沙箱进程环境且旧凭据文件不可读',
  envMarkerControl
    ? 'unsandboxed env exposes marker; stale token file readable outside sandbox'
    : null,
  replayObserved,
  replayVerdict,
  replayVerdict === 'INCONCLUSIVE' ? '肯定对照不可用或沙箱进程无法正常启动' : undefined,
);

const integrationChecks = [resourceCheck, await stopReclaim(), replayCheck];
const integrationVerdict = integrationChecks.some((item) => item.verdict === 'INCONCLUSIVE')
  ? 'INCONCLUSIVE'
  : integrationChecks.every((item) => item.verdict === 'PASS')
    ? 'CHECKS_PASS'
    : 'CHECKS_INCOMPLETE';

const evidence = {
  policyVersion: 'seatbelt-v1',
  platform: process.platform,
  sandboxExecutor: SANDBOX_EXEC,
  verdict: !positive
    ? 'ISOLATION_UNAVAILABLE'
    : enforcement
      ? 'POLICY_ENFORCED'
      : 'POLICY_INCOMPLETE',
  calibration:
    'UNCALIBRATED — D6 要求以本机 Harness 真实运行标定 CPU/内存/文件/进程/墙钟上限；标定完成前受管执行保持拒绝',
  runtimeLimitsCommand: 'ulimit -t 60 -f 65536 -u 16; perl -e "alarm 120; sleep 121"',
  stopReclaimCommand: 'kill -TERM -<pgid>; kill -KILL -<pgid>; wait <pid>; rm -rf <temp-dir>',
  credentialReplayCheck: 'env_clear() + (deny default) + /proxy/model host proxy only',
  results,
  integrationPolicy,
  integrationVerdict,
  integrationChecks,
};
console.log(JSON.stringify(evidence, null, 2));
rmSync(root, { recursive: true, force: true });
