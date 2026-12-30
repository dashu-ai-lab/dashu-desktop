import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureEnvironment } from './environment.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const trial = process.argv[2] === '--offline-trial';
const demo = process.argv[2] === '--local-demo';
const managed = !trial && !demo;
if (managed && process.platform !== 'darwin') {
  console.error('受管桌面入口目前仅支持 macOS，不会回退到本机演示。');
  process.exit(1);
}
if (
  trial &&
  (process.platform !== 'darwin' || process.arch !== 'arm64' || process.argv.length !== 3)
) {
  console.error('离线试用包目前只支持在 Apple 芯片 Mac 上原生构建，且不接受额外参数。');
  process.exit(1);
}
let prepared;
try {
  prepared = demo ? ensureEnvironment() : { env: process.env };
} catch (e) {
  console.error(`[启动失败] ${e.message}`);
  process.exit(1);
}
const cargo = join(root, '.toolchain', 'cargo');
const rustup = join(root, '.toolchain', 'rustup');
const cli = join(root, 'node_modules', '.bin', 'tauri');
if (!existsSync(cli)) {
  console.error('请先运行 npm ci。');
  process.exit(1);
}

const inheritedPath = prepared.env.PATH ?? '';
const userCargoBin = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin');
const userEnv = {
  ...prepared.env,
  PATH: [inheritedPath, userCargoBin].filter(Boolean).join(delimiter),
};
const projectEnv = {
  ...prepared.env,
  CARGO_HOME: cargo,
  RUSTUP_HOME: rustup,
  PATH: [join(cargo, 'bin'), inheritedPath].filter(Boolean).join(delimiter),
};
const rustVersion = '1.100.1';
const projectPinnedEnv = {
  ...projectEnv,
  RUSTUP_TOOLCHAIN: rustVersion,
  PATH: [join(cargo, 'bin'), userCargoBin, inheritedPath].join(delimiter),
};
const candidates = [
  { ...userEnv, RUSTUP_TOOLCHAIN: rustVersion },
  ...(existsSync(join(rustup, 'toolchains')) ? [projectPinnedEnv] : []),
  userEnv,
];
const rustReady = (env) =>
  ['cargo', 'rustc'].every((command) => {
    const result = spawnSync(command, ['--version'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return result.status === 0 && result.stdout?.trim().split(/\s+/, 3)[1] === rustVersion;
  });
let toolchainEnv = candidates.find(rustReady);
if (!toolchainEnv) {
  const rustupBin = [join(cargo, 'bin', 'rustup'), join(userCargoBin, 'rustup')].find(existsSync);
  if (rustupBin) {
    console.log(`[环境准备] 安装项目专用 Rust ${rustVersion} 工具链`);
    const setupEnv = { ...projectPinnedEnv };
    delete setupEnv.DEEPSEEK_API_KEY;
    delete setupEnv.DEEPSEEK_BASE_URL;
    const install = spawnSync(
      rustupBin,
      ['toolchain', 'install', rustVersion, '--profile', 'minimal'],
      { cwd: root, env: setupEnv, stdio: 'inherit' },
    );
    if (install.status === 0 && rustReady(projectPinnedEnv)) toolchainEnv = projectPinnedEnv;
  }
}
if (!toolchainEnv) {
  console.error(`无法启动 Mac 原生版：需要 Rust ${rustVersion}（cargo 和 rustc）。`);
  console.error(
    `请运行 rustup toolchain install ${rustVersion} --profile minimal，再运行 npm run desktop。`,
  );
  console.error('如果只看界面，可以运行 npm run dev。');
  process.exit(1);
}
if (!existsSync(join(root, 'src-tauri', 'icons', 'icon.png'))) {
  const icon = spawnSync(
    cli,
    ['icon', join(root, 'runtime', 'icon.svg'), '--output', join(root, 'src-tauri', 'icons')],
    { cwd: root, stdio: 'inherit' },
  );
  if (icon.status !== 0) process.exit(icon.status ?? 1);
}
const trialConfig = {
  productName: '大树工作台-离线试用',
  identifier: 'com.enterpriseai.desktop.offline-trial',
  app: {
    windows: [
      {
        label: 'main',
        title: '大树工作台 · 离线试用',
        width: 1180,
        height: 790,
        minWidth: 750,
        minHeight: 550,
      },
    ],
  },
  bundle: { active: true, targets: ['app'] },
};
const childEnv = { ...toolchainEnv };
delete childEnv.ENTERPRISE_OFFLINE_TRIAL;
if (trial) {
  // Build from a dedicated profile without passing access or model settings to build hooks.
  for (const key of Object.keys(childEnv)) {
    if (/^(ENTERPRISE_|CONTROL_|DEEPSEEK_|DSH_|HARNESS_|APPLE_|TAURI_SIGNING_)/.test(key))
      delete childEnv[key];
  }
  childEnv.ENTERPRISE_OFFLINE_TRIAL = '1';
  childEnv.APPLE_SIGNING_IDENTITY = '-';
} else if (demo) {
  delete childEnv.ENTERPRISE_MANAGED_LOGIN;
  childEnv.ENTERPRISE_LOCAL_DEMO = '1';
  childEnv.ENTERPRISE_DESKTOP_NODE = prepared.node;
  childEnv.ENTERPRISE_DESKTOP_BRIDGE = join(root, 'runtime', 'harness.mjs');
} else {
  delete childEnv.ENTERPRISE_LOCAL_DEMO;
  for (const key of Object.keys(childEnv)) {
    if (/^(ENTERPRISE_DESKTOP_|DEEPSEEK_|DSH_|HARNESS_)/.test(key)) delete childEnv[key];
  }
  childEnv.ENTERPRISE_MANAGED_LOGIN = '1';
}
const args = trial
  ? [
      'build',
      '--features',
      'offline-trial',
      '--target',
      'aarch64-apple-darwin',
      '--bundles',
      'app',
      '--config',
      JSON.stringify(trialConfig),
    ]
  : demo
    ? ['dev', ...process.argv.slice(3)]
    : [
        'dev',
        '--features',
        'managed-login-ui,task-recovery-native,sandbox-macos',
        ...process.argv.slice(2),
      ];
const child = spawn(cli, args, { cwd: root, stdio: 'inherit', env: childEnv });
child.on('error', () => {
  console.error('无法启动 Tauri。请先安装项目依赖。');
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
