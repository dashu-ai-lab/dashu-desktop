import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { parse, stringify } from 'yaml';
import {
  discoverChatResources,
  publicChatResources,
  selectChatResources,
  composeResourceRows,
  discoverEnterpriseResources,
  resolveEnterpriseSelection,
} from './chatResources.mjs';
import { preparedEnvironment, runtimeVersion } from './environment.mjs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
export const demoPrompt =
  '仅输出一份中文工作计划。任务：评估订单取消后退还优惠券的研发需求。请列出目标、待澄清问题、依赖、执行步骤、风险与验收标准。只使用本段文字，不读取或写入文件，不调用工具，不声称执行过计划。';

const exec = promisify(execFile);
const chatFailure = 'Harness 未能完成本轮对话。请检查运行时版本、模型配置和网络。';
const disabledRows = [
  'persistent-bash',
  'persistent-pwsh',
  'terminal-bash',
  'terminal-pwsh',
  'tool-fs',
  'mcp-resources',
  'session-log-deepseek',
];
const chatServers = new Set(['@deepseek-ai/dsh-sdk-jsonrpc-server', '@deepseek-ai/dsh-jsonrpc']);
const chatPackages = new Set(
  [
    'dsh-sdk-app',
    'dsh-sdk-jsonrpc-server',
    'dsh-jsonrpc',
    'dsh-deepseek-llm-api-extensions',
    'dsh-plugin-package-inventory-deepseek',
    'dsh-deepseek-auth',
    'dsh-llm-deepseek-api-key',
    'dsh-sandbox-local',
    'dsh-fs-local',
    'dsh-attachment-local',
    'dsh-working-directory',
    'dsh-working-directory-context',
    'dsh-session-projection',
    'dsh-token-meter',
    'dsh-compaction-basic',
    'dsh-compaction-image-offload',
    'dsh-sandbox-policy',
    'dsh-subprocess-local',
    'dsh-terminal',
    'cordis-plugin-timer',
    'dsh-llm',
    'dsh-session-store',
    'dsh-session-title',
    'dsh-system-prompt',
    'dsh-tools',
    'dsh-tool-registry-native',
    'dsh-agent',
    'dsh-llm-retry',
    'dsh-jobs-local',
    'dsh-agent-loop',
    'dsh-session-persistence-jsonl',
    'dsh-session-data-persisted',
    'dsh-session-checkpoint-policy',
  ].map((name) => `@deepseek-ai/${name}`),
);

const streamPlugin = new URL('./assistant-stream.mjs', import.meta.url).href;
export function assertChatProfile(stdout, streaming = false, resourceRows = []) {
  // Parse the effective profile without evaluating !!js. Unknown active plugins fail closed.
  const rows = parse(stdout, { logLevel: 'silent', maxAliasCount: 0 });
  if (!Array.isArray(rows)) throw new Error('unknown profile shape');
  const enabled = rows.filter((row) => row?.disabled !== true);
  const allowedStream = (row) =>
    streaming && row?.name === streamPlugin && row?.id === 'desktop-assistant-stream';
  const allowedResource = (row) =>
    resourceRows.some(
      (expected) =>
        row?.id === expected.id &&
        row?.name === expected.name &&
        JSON.stringify(row.config ?? {}) === JSON.stringify(expected.config ?? {}),
    );
  if (
    !enabled.some((row) => chatServers.has(row?.name)) ||
    (streaming && enabled.filter(allowedStream).length !== 1) ||
    resourceRows.some(
      (expected) =>
        enabled.filter((row) => row?.id === expected.id && allowedResource(row)).length !== 1,
    ) ||
    enabled.some(
      (row) =>
        !row ||
        typeof row !== 'object' ||
        (!chatPackages.has(row.name) && !allowedStream(row) && !allowedResource(row)) ||
        'plugins' in row ||
        'children' in row ||
        'insert' in row,
    )
  ) {
    throw new Error('unverified profile composition');
  }
}

function resolveRuntime() {
  const explicit = process.env.HARNESS_DSH_BIN;
  if (explicit) return isAbsolute(explicit) ? explicit : '';
  for (const dir of (process.env.PATH ?? '').split(':').filter(isAbsolute)) {
    const path = join(dir, 'dsh');
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      /* continue */
    }
  }
  return '';
}
const defaultChatModel = (env) => env.DSH_MODEL?.trim() || 'deepseek-v4-flash';
export function chatModelOptions(env) {
  const model = defaultChatModel(env);
  const options = [{ id: '', label: `默认模型 · ${model}`, model }];
  for (const id of (env.DSH_MODELS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id))) {
    if (id !== model && !options.some((option) => option.id === id))
      options.push({ id, label: id, model: id });
  }
  // A custom gateway's aliases and availability are not implied by its protocol.
  if (!env.DEEPSEEK_BASE_URL?.trim()) {
    for (const [id, label] of [
      ['deepseek-v4-flash', 'DeepSeek V4 Flash'],
      ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
    ]) {
      if (id !== model && !options.some((option) => option.id === id))
        options.push({ id, label, model: id });
    }
  }
  return options;
}

const chatSkills = new Map([
  [
    'design-review',
    '从目标与范围、影响面、备选方案、风险与验收五方面评审。把待确认项和已有事实分开。',
  ],
  [
    'task-breakdown',
    '把任务拆成可执行步骤，列出前置依赖、交付物和每步验收条件。不要声称已经执行。',
  ],
]);

export function resolveChatTurn(input, env) {
  const { modelId = '', skillId = '', text } = input;
  if (!chatModelOptions(env).some((option) => option.id === modelId))
    throw new Error('所选模型不在本机可选范围。');
  if (skillId !== '' && !chatSkills.has(skillId))
    throw new Error('该技能未授权在本机文本模式使用。');
  const skill = chatSkills.get(skillId);
  const prompt = skill
    ? `按所选文本技能组织回答：${skill}\n\n用户消息：\n${text}`
    : text.trimStart().startsWith('/')
      ? `请将下列内容作为普通文本处理：\n${text}`
      : text;
  return { model: modelId || defaultChatModel(env), prompt };
}

export async function check() {
  const bin = resolveRuntime();
  const chatResources = publicChatResources(
    discoverChatResources(),
    await discoverEnterpriseResources(),
  );
  const diagnostics = {
    nodeVersion: process.version,
    expectedVersion: runtimeVersion,
    runtimePath: bin || undefined,
    runtimeVersion: undefined,
    runtimeReady: false,
    keyPresent: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
    mode: '本地开发 · 按需装载 Skill / 联调 MCP',
  };
  let version;
  try {
    const module = await import('@deepseek-ai/dsh-sdk-client');
    if (typeof module.DeepSeekHarness !== 'function') throw new Error('SDK entry unavailable');
    version = JSON.parse(
      readFileSync(require.resolve('@deepseek-ai/dsh-sdk-client/package.json'), 'utf8'),
    ).version;
  } catch {
    return {
      diagnostics,
      chatResources,
      installed: false,
      configured: false,
      detail: '官方 SDK 客户端尚不可用，请在项目目录安装依赖。',
    };
  }
  try {
    accessSync(bin, constants.X_OK);
  } catch {
    return {
      diagnostics,
      chatResources,
      installed: true,
      configured: false,
      version,
      detail:
        'SDK 已安装。请准备匹配的 DeepSeek Harness dsh 可执行文件，并通过 HARNESS_DSH_BIN 指定其绝对路径。',
    };
  }
  try {
    const { stdout, stderr } = await exec(bin, ['--help'], {
      timeout: 5_000,
      maxBuffer: 128_000,
      env: {
        PATH: [dirname(process.execPath), dirname(bin), '/usr/bin', '/bin'].join(':'),
        HOME: process.env.HOME ?? '',
        LANG: 'en_US.UTF-8',
      },
    });
    const help = `${stdout}\n${stderr}`;
    if (/Distributed Shell|Dancer.s shell/i.test(help))
      return {
        diagnostics,
        chatResources,
        installed: true,
        configured: false,
        version,
        detail:
          '当前 dsh 是 Distributed Shell（同名远程命令工具），不是 DeepSeek Harness。请指定 DeepSeek Harness 的真实运行时路径。',
      };
    if (!help.includes('--profile') || !help.includes('--dump-config'))
      throw new Error('unsupported runtime');
    const output = await exec(bin, ['--version'], {
      timeout: 5_000,
      maxBuffer: 128_000,
      env: {
        PATH: [dirname(process.execPath), dirname(bin), '/usr/bin', '/bin'].join(':'),
        HOME: process.env.HOME ?? '',
        LANG: 'en_US.UTF-8',
      },
    });
    const actual = output.stdout.trim();
    if (/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(actual)) diagnostics.runtimeVersion = actual;
    if (actual !== runtimeVersion || version !== runtimeVersion)
      throw new Error('version mismatch');
    diagnostics.runtimeReady = true;
  } catch (e) {
    if (/Distributed Shell|Dancer.s shell/i.test(`${e.stdout ?? ''}\n${e.stderr ?? ''}`))
      return {
        diagnostics,
        chatResources,
        installed: true,
        configured: false,
        version,
        detail:
          '当前 dsh 是 Distributed Shell（同名远程命令工具），不是 DeepSeek Harness。请指定 DeepSeek Harness 的真实运行时路径。',
      };
    return {
      diagnostics,
      chatResources,
      installed: true,
      configured: false,
      version,
      detail: '当前 dsh 未通过 DeepSeek Harness CLI 检查。请核对运行时版本及其启动依赖。',
    };
  }
  if (!process.env.DEEPSEEK_API_KEY?.trim())
    return {
      diagnostics,
      chatResources,
      installed: true,
      configured: false,
      version,
      detail: 'SDK 与运行时路径已就绪。请在启动桌面端前设置 DEEPSEEK_API_KEY。',
    };
  return {
    diagnostics,
    chatResources,
    installed: true,
    configured: true,
    version,
    chatModels: chatModelOptions(process.env),
    detail: '配置检查通过；模型是否开通以实际请求为准。',
  };
}

export function createPlanningHarness(DeepSeekHarness, { dshBin, cwd, env, model }) {
  return new DeepSeekHarness({
    dshBin,
    profile: 'sdk-minimal',
    processCwd: cwd,
    dshHome: env.DSH_HOME,
    env,
    requestTimeoutMs: 30_000,
    cwd,
    provider: 'deepseek-official',
    model,
    maxTokens: 1200,
  });
}

export async function runDemo() {
  const status = await check();
  if (!status.configured) throw new Error(status.detail);
  const { DeepSeekHarness } = await import('@deepseek-ai/dsh-sdk-client');
  const temp = mkdtempSync(join(tmpdir(), 'enterprise-harness-demo-'));
  const cwd = join(temp, 'workspace');
  const dshHome = join(temp, 'harness');
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(dshHome, { mode: 0o700 });
  const sessionId = randomUUID();
  const dshBin = resolveRuntime();
  const env = {
    PATH: `${dirname(process.execPath)}:${dirname(dshBin)}:/usr/bin:/bin`,
    HOME: temp,
    TMPDIR: temp,
    DSH_HOME: dshHome,
    LANG: 'en_US.UTF-8',
    DSH_TELEMETRY_MODE: 'DISABLED',
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  };
  if (process.env.DEEPSEEK_BASE_URL) env.DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL;
  const harness = createPlanningHarness(DeepSeekHarness, {
    dshBin,
    cwd,
    env,
    model: process.env.DSH_MODEL || 'deepseek-v4-flash',
  });
  let timer;
  let closing;
  const close = () => (closing ??= harness.close());
  const signal = () => {
    void close().catch(() => {});
  };
  process.once('SIGTERM', signal);
  try {
    // This bridge accepts only the fixed sample, never UI-provided prompts or resource endpoints.
    const result = await Promise.race([
      harness.run(demoPrompt, { sessionId }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('runtime timeout')), 45_000);
      }),
    ]);
    if (!result.finalResponse?.trim()) throw new Error('empty SDK result');
    return {
      sessionId: result.sessionId,
      finalResponse: result.finalResponse,
      finishReason: '返回规划文本',
    };
  } catch {
    // Runtime diagnostics may contain URLs, request bodies or credentials; never forward them to the renderer.
    throw new Error('Harness 演示未成功：请核对 SDK 与 dsh 是否匹配、当前模型可用性、凭据及网络。');
  } finally {
    clearTimeout(timer);
    try {
      await close();
    } catch {
      /* the SDK rejected shutdown; do not expose raw runtime diagnostics */
    }
    process.removeListener('SIGTERM', signal);
    if (existsSync(temp)) rmSync(temp, { recursive: true, force: true });
  }
}

export async function runChat(input, { home, signal, onStream }) {
  const { sessionId, text } = input ?? {};
  if (
    typeof sessionId !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId) ||
    typeof text !== 'string' ||
    !text.trim() ||
    Buffer.byteLength(text) > 48_000 ||
    !isAbsolute(home ?? '')
  ) {
    throw new Error('对话参数无效。');
  }
  const { model, prompt: basePrompt } = resolveChatTurn(input, process.env);
  for (const ids of [input.skillIds ?? [], input.mcpIds ?? []])
    if (
      !Array.isArray(ids) ||
      ids.length > 16 ||
      ids.some((id) => typeof id !== 'string') ||
      new Set(ids).size !== ids.length
    )
      throw new Error('资源选择无效。');
  const localInput = {
    skillIds: (input.skillIds ?? []).filter((id) => !id.startsWith('enterprise:')),
    mcpIds: (input.mcpIds ?? []).filter((id) => !id.startsWith('enterprise:')),
  };
  const selection = selectChatResources(localInput, discoverChatResources());
  const marker = join(home, `session-${sessionId}`);
  const provider = createHash('sha256')
    .update(process.env.DEEPSEEK_BASE_URL?.trim() || 'deepseek-official')
    .digest('hex');
  let previous;
  let received = existsSync(marker);
  if (input.requireResume && !received) throw new Error('历史上下文不可恢复，请新建对话。');
  if (received) {
    try {
      previous = JSON.parse(readFileSync(marker, 'utf8'));
    } catch {
      /* old or invalid binding */
    }
    // SDK resume explicitly replaces the restored session's model route. Provider changes remain isolated.
    if (previous?.provider !== provider) throw new Error('当前会话的模型服务已变更，请新建对话。');
  }
  const enterprise = await resolveEnterpriseSelection(input, previous?.enterpriseHistory ?? []);
  selection.skills.push(...enterprise.skills);
  selection.mcps.push(...enterprise.mcps);
  if (
    new Set(selection.skills.map((s) => s.label)).size !== selection.skills.length ||
    new Set(selection.mcps.map((s) => s.label)).size !== selection.mcps.length
  )
    throw new Error('不能同时选择同名 Skill 或 MCP。');
  const binding = JSON.stringify({
    model,
    provider,
    enterpriseHistory: [...new Set([...(previous?.enterpriseHistory ?? []), ...enterprise.ids])],
  });
  const prompt = selection.skills.length
    ? `本轮明确选择的 Skill：${selection.skills.map((s) => s.label).join('、')}。请先通过 skill 工具加载这些指令，再进行自主规划。\n\n用户消息：\n${basePrompt}`
    : basePrompt;
  const status = await check();
  if (!status.configured) throw new Error(status.detail);
  if (signal.aborted) return { stopped: true };
  const { DeepSeekHarness } = await import('@deepseek-ai/dsh-sdk-client');
  const cwd = join(home, 'workspace');
  const dshHome = join(home, 'harness');
  mkdirSync(cwd, { mode: 0o700, recursive: true });
  mkdirSync(dshHome, { mode: 0o700, recursive: true });
  const turnDir = mkdtempSync(join(home, 'turn-'));
  try {
    const patch = join(turnDir, 'profile.yml');
    const streaming = typeof onStream === 'function';
    const resourceRows = composeResourceRows(selection, join(turnDir, 'skills'));
    const inserts = [
      ...resourceRows,
      ...(streaming ? [{ id: 'desktop-assistant-stream', name: streamPlugin }] : []),
    ];
    const streamPath = join(turnDir, 'stream.jsonl');
    writeFileSync(
      patch,
      stringify([
        ...disabledRows.map((id) => ({ id, disabled: true })),
        ...(inserts.length ? [{ insert: inserts }] : []),
      ]),
      { mode: 0o600 },
    );
    const dshBin = resolveRuntime();
    const env = {
      PATH: [dirname(process.execPath), dirname(dshBin), '/usr/bin', '/bin'].join(':'),
      HOME: home,
      TMPDIR: home,
      DSH_HOME: dshHome,
      LANG: 'en_US.UTF-8',
      DSH_TELEMETRY_MODE: 'DISABLED',
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      DSH_SYSTEM_PROMPT:
        'Respond to the user. Only tools registered for this turn are available. Do not assume prior tools or Skill selections still apply. No shell or arbitrary filesystem access is available.',
    };
    if (process.env.DEEPSEEK_BASE_URL) env.DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL;
    if (streaming) {
      env.ENTERPRISE_STREAM_FILE = streamPath;
      env.ENTERPRISE_STREAM_SESSION = sessionId;
    }
    const args = ['--profile', 'sdk-minimal', '--patch', patch];
    try {
      const { stdout } = await exec(dshBin, [...args, '--dump-config'], {
        cwd,
        env,
        signal,
        timeout: 10_000,
        maxBuffer: 512_000,
      });
      assertChatProfile(stdout, streaming, resourceRows);
    } catch {
      if (signal.aborted) return { stopped: true };
      throw new Error('无法确认本轮 Harness 工具配置。请重新检测运行时及资源选择。');
    }
    if (signal.aborted) return { stopped: true };
    const harness = new DeepSeekHarness({
      dshBin,
      profile: 'sdk-minimal',
      patches: [patch],
      processCwd: cwd,
      dshHome,
      env,
      requestTimeoutMs: 30_000,
      cwd,
      provider: 'deepseek-official',
      model,
      maxTokens: 4096,
    });
    let timer;
    let cancel;
    let offset = 0;
    const drainStream = () => {
      if (!streaming) return;
      try {
        const bytes = readFileSync(streamPath);
        const end = bytes.lastIndexOf(10) + 1;
        if (end <= offset) return;
        const lines = bytes.subarray(offset, end).toString('utf8').split('\n');
        offset = end;
        for (const line of lines) {
          if (!line) continue;
          const frame = JSON.parse(line);
          if (frame.kind === 'reset') onStream({ kind: 'reset' });
          else if (frame.kind === 'delta' && typeof frame.text === 'string')
            onStream({ kind: 'delta', text: frame.text });
        }
      } catch {
        /* A missing/incomplete live stream must not corrupt the authoritative final reply. */
      }
    };
    const streamTimer = streaming ? setInterval(drainStream, 25) : undefined;
    const run = async () => {
      let session;
      try {
        session = received ? await harness.resumeSession(sessionId) : harness.session(sessionId);
      } catch {
        if (received) throw new Error('resume-failed');
        throw new Error('session-failed');
      }
      if (signal.aborted) return null;
      return session.run(prompt, {
        onNotification: (notification) => {
          if (
            notification.method === 'session.event' &&
            notification.params?.sessionId === sessionId &&
            notification.params.event?.type === 'agent/inbox/spliced'
          )
            received = true;
        },
      });
    };
    try {
      const response = await Promise.race([
        run(),
        new Promise((resolve) => {
          cancel = () => resolve(null);
          signal.addEventListener('abort', cancel, { once: true });
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('chat timeout')), 120_000);
        }),
      ]);
      if (signal.aborted) return { stopped: true };
      if (
        !response?.finalResponse?.trim() ||
        response.events.some(
          (event) => event.type === 'turn/end' && event.data?.reason?.kind === 'error',
        )
      ) {
        throw new Error('no successful assistant response');
      }
      return { finalResponse: response.finalResponse };
    } catch (error) {
      if (signal.aborted) return { stopped: true };
      if (error.message === 'resume-failed')
        throw new Error('Harness 无法恢复历史上下文，请新建对话。');
      throw new Error(chatFailure);
    } finally {
      clearTimeout(timer);
      if (cancel) signal.removeEventListener('abort', cancel);
      try {
        await harness.close().catch(() => {
          throw new Error('Harness 子进程未能正常关闭。');
        });
        if (received) writeFileSync(marker, binding, { mode: 0o600 });
      } finally {
        clearInterval(streamTimer);
        drainStream();
        if (streaming && existsSync(streamPath)) unlinkSync(streamPath);
      }
    }
  } finally {
    rmSync(turnDir, { recursive: true, force: true });
  }
}

async function chatFromStdin() {
  const controller = new AbortController();
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  reader.once('close', () => controller.abort());
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  try {
    const payload = await new Promise((resolve) => {
      reader.once('line', (line) => resolve(line));
      reader.once('close', () => resolve(null));
    });
    if (payload === null) return { stopped: true };
    let input;
    try {
      input = JSON.parse(payload);
    } catch {
      throw new Error('对话参数无效。');
    }
    return await runChat(input, {
      home: process.env.ENTERPRISE_CHAT_HOME,
      signal: controller.signal,
      onStream: (frame) => console.log(JSON.stringify(frame)),
    });
  } finally {
    reader.close();
    process.stdin.destroy();
    process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.ENTERPRISE_DESKTOP_AUTO_ENV === '1') {
    const { env } = preparedEnvironment();
    for (const key of [
      'HARNESS_DSH_BIN',
      'DEEPSEEK_API_KEY',
      'DEEPSEEK_BASE_URL',
      'DSH_MODEL',
      'DSH_MODELS',
      'ENTERPRISE_LOCAL_SKILLS_DIR',
      'ENTERPRISE_DEV_MCP_CONFIG',
      'PATH',
    ]) {
      if (env[key]) process.env[key] = env[key];
      else delete process.env[key];
    }
  }
  if (process.argv[2] === '--check') console.log(JSON.stringify(await check()));
  else if (process.argv[2] === '--run-demo') {
    try {
      console.log(JSON.stringify(await runDemo()));
    } catch (e) {
      console.log(JSON.stringify({ error: e.message }));
    }
  } else if (process.argv[2] === '--chat') {
    try {
      console.log(JSON.stringify(await chatFromStdin()));
    } catch (e) {
      console.log(JSON.stringify({ error: e.message }));
    }
  } else process.exitCode = 2;
}
