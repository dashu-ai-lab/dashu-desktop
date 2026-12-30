import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const runtimeVersion = '0.3.0-rc.4';
export const nodeVersion = '24.22.3';
const toolchain = join(root, '.toolchain', 'harness');
const binDir = join(toolchain, 'node_modules', '.bin');
const managedNode = join(binDir, process.platform === 'win32' ? 'node.exe' : 'node');
const managedDsh = join(
  root,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'dsh.cmd' : 'dsh',
);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const versionOf = (base, name) => {
  try {
    return JSON.parse(readFileSync(join(base, 'node_modules', name, 'package.json'), 'utf8'))
      .version;
  } catch {
    return undefined;
  }
};
const executable = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const matchesNodeVersion = (version) => version.replace(/^v/, '') === nodeVersion;
const sanitized = (env) => {
  const copy = { ...env };
  delete copy.DEEPSEEK_API_KEY;
  delete copy.DEEPSEEK_BASE_URL;
  return copy;
};
const nodePath = (env) => `${binDir}${delimiter}${env.PATH ?? ''}`;
function checkedVersion(command, env) {
  const reply = spawnSync(command, ['--version'], {
    env: sanitized(env),
    encoding: 'utf8',
    timeout: 15_000,
    shell: false,
  });
  return reply.status === 0 ? `${reply.stdout}\n${reply.stderr}`.trim() : '';
}
function runtimeMatches(command, env) {
  if (!command || !isAbsolute(command) || !executable(command)) return false;
  const version = checkedVersion(command, env);
  if (/Distributed Shell|Dancer.s shell/i.test(version)) return false;
  return (
    version.split(/\s+/).includes(runtimeVersion) ||
    version.split(/\s+/).includes(`v${runtimeVersion}`)
  );
}
// GUI launchers may not inherit variables exported in the user's zsh startup files.
// Read only the model settings, capture stderr/stdout privately, and never print their values.
export function withLoginModelConfig(base = process.env) {
  const env = { ...base };
  if (env.DEEPSEEK_API_KEY?.trim() || process.platform !== 'darwin' || !executable('/bin/zsh'))
    return env;
  const tag = '__ENTERPRISE_MODEL_CONFIG__';
  const script = `${tag}`;
  const code = `const keys=['DEEPSEEK_API_KEY','DEEPSEEK_BASE_URL','DSH_MODEL','DSH_MODELS','ENTERPRISE_LOCAL_SKILLS_DIR','ENTERPRISE_DEV_MCP_CONFIG']; console.log('${tag}'+JSON.stringify(Object.fromEntries(keys.map(k=>[k,process.env[k]]))));`;
  const result = spawnSync('/bin/zsh', ['-lic', '"$1" -e "$2"', script, process.execPath, code], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 128_000,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) return env;
  const line = result.stdout.split(/\r?\n/).findLast((value) => value.startsWith(tag));
  if (!line) return env;
  try {
    const settings = JSON.parse(line.slice(tag.length));
    if (typeof settings.DEEPSEEK_API_KEY === 'string' && settings.DEEPSEEK_API_KEY.trim()) {
      for (const key of [
        'DEEPSEEK_API_KEY',
        'DEEPSEEK_BASE_URL',
        'DSH_MODEL',
        'DSH_MODELS',
        'ENTERPRISE_LOCAL_SKILLS_DIR',
        'ENTERPRISE_DEV_MCP_CONFIG',
      ]) {
        if (!env[key] && typeof settings[key] === 'string') env[key] = settings[key];
      }
    }
  } catch {
    /* Missing or malformed shell output is treated as unconfigured. */
  }
  return env;
}
export function preparedEnvironment(base = process.env) {
  const env = { ...withLoginModelConfig(base), PATH: nodePath(base) };
  const node =
    executable(managedNode) && matchesNodeVersion(checkedVersion(managedNode, env))
      ? managedNode
      : process.execPath;
  env.PATH = [dirname(node), env.PATH].join(delimiter);
  // An explicit override is accepted only after identity/version validation; a same-name system command is never selected.
  const explicit = base.HARNESS_DSH_BIN;
  const dsh = runtimeMatches(explicit, env)
    ? explicit
    : runtimeMatches(managedDsh, env)
      ? managedDsh
      : undefined;
  if (dsh) env.HARNESS_DSH_BIN = dsh;
  else delete env.HARNESS_DSH_BIN;
  return {
    env,
    node,
    dsh,
    nodeReady: matchesNodeVersion(checkedVersion(node, env)),
    sdkReady: versionOf(root, '@deepseek-ai/dsh-sdk-client') === runtimeVersion,
  };
}
function install(args, env) {
  const result = spawnSync(npm, ['install', ...args, '--no-audit', '--no-fund'], {
    cwd: root,
    env: sanitized(env),
    stdio: 'inherit',
    shell: false,
  });
  if (result.status !== 0) throw new Error('依赖安装失败，请检查 npm 仓库连通性及安装日志。');
}
export function ensureEnvironment(base = process.env) {
  mkdirSync(toolchain, { recursive: true });
  let state = preparedEnvironment(base);
  if (!state.nodeReady) {
    console.log(`[环境准备] 安装项目专用 Node.js ${nodeVersion}`);
    install(['--prefix', toolchain, '--save-exact', `node@${nodeVersion}`], base);
    state = preparedEnvironment(base);
    if (!state.nodeReady) throw new Error('项目专用 Node.js 安装后仍不可用。');
  }
  if (!state.sdkReady || !state.dsh || !existsSync(join(root, 'node_modules', '.bin', 'tauri'))) {
    console.log('[环境准备] 安装客户端锁定依赖');
    const result = spawnSync(npm, ['ci', '--no-audit', '--no-fund'], {
      cwd: root,
      env: sanitized(state.env),
      stdio: 'inherit',
      shell: false,
    });
    if (result.status !== 0) throw new Error('客户端依赖安装失败。');
  }
  state = preparedEnvironment(base);
  if (!state.sdkReady || !state.dsh || !state.nodeReady)
    throw new Error('运行环境未通过最终检查，未启动客户端。');
  console.log(
    `[环境准备] Node ${checkedVersion(state.node, state.env)}；Harness ${runtimeVersion}；SDK ${runtimeVersion}`,
  );
  if (!state.env.DEEPSEEK_API_KEY?.trim())
    console.log('[环境准备] 未检测到 DEEPSEEK_API_KEY，客户端仍可打开，但对话暂不可用。');
  return state;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.includes('--check')) {
      const state = preparedEnvironment();
      console.log(
        JSON.stringify({
          nodeReady: state.nodeReady,
          sdkReady: state.sdkReady,
          runtimeReady: !!state.dsh,
          apiKeyReady: !!state.env.DEEPSEEK_API_KEY?.trim(),
          node: state.node,
          dsh: state.dsh ?? null,
        }),
      );
      if (!state.nodeReady || !state.sdkReady || !state.dsh) process.exitCode = 1;
    } else if (process.argv.includes('--sdk-check')) {
      const state = preparedEnvironment();
      const result = spawnSync(state.node, [join(root, 'runtime', 'harness.mjs'), '--check'], {
        env: state.env,
        stdio: 'inherit',
      });
      process.exitCode = result.status ?? 1;
    } else ensureEnvironment();
  } catch (e) {
    console.error(`[环境准备] ${e.message}`);
    process.exitCode = 1;
  }
}
