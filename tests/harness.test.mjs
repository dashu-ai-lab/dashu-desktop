import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import {
  discoverChatResources,
  publicChatResources,
  selectChatResources,
  composeResourceRows,
  discoverEnterpriseResources,
  resolveEnterpriseSelection,
} from '../runtime/chatResources.mjs';
import { stringify } from 'yaml';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import {
  assertChatProfile,
  chatModelOptions,
  createPlanningHarness,
  resolveChatTurn,
} from '../runtime/harness.mjs';
import { withLoginModelConfig } from '../runtime/environment.mjs';
import desktopAssistantStream from '../runtime/assistant-stream.mjs';

test('native stream adapter forwards only public answer text for the active session', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'harness-stream-filter-'));
  const file = join(home, 'frames.jsonl');
  const priorFile = process.env.ENTERPRISE_STREAM_FILE;
  const priorSession = process.env.ENTERPRISE_STREAM_SESSION;
  process.env.ENTERPRISE_STREAM_FILE = file;
  process.env.ENTERPRISE_STREAM_SESSION = 'target';
  t.after(() => {
    if (priorFile === undefined) delete process.env.ENTERPRISE_STREAM_FILE;
    else process.env.ENTERPRISE_STREAM_FILE = priorFile;
    if (priorSession === undefined) delete process.env.ENTERPRISE_STREAM_SESSION;
    else process.env.ENTERPRISE_STREAM_SESSION = priorSession;
    rmSync(home, { recursive: true, force: true });
  });
  let handler;
  desktopAssistantStream({
    on: (name, fn) => {
      assert.equal(name, 'agent/assistant-stream');
      handler = fn;
    },
  });
  const emit = (id, frame) => handler({ agent: { session: { id } }, frame });
  emit('target', { type: 'start' });
  emit('other', { type: 'chunk', chunk: { type: 'text-delta', text: 'wrong' } });
  emit('target', { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'private' } });
  emit('target', { type: 'chunk', chunk: { type: 'text-delta', text: '你好' } });
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse), [
    { kind: 'reset' },
    { kind: 'delta', text: '你好' },
  ]);
});

test('explicit model configuration takes precedence over login shell settings', () => {
  const env = {
    DEEPSEEK_API_KEY: 'test-only',
    DEEPSEEK_BASE_URL: 'https://example.invalid',
    DSH_MODEL: 'test-model',
  };
  assert.deepEqual(withLoginModelConfig(env), env);
});

const bridge = fileURLToPath(new URL('../runtime/harness.mjs', import.meta.url));
const env = {
  ...process.env,
  DEEPSEEK_API_KEY: '',
  HARNESS_DSH_BIN: '/nonexistent/harness-test-bin',
};
test('loads the official SDK and reports an unconfigured runtime without networking', () => {
  const child = spawnSync(process.execPath, [bridge, '--check'], { env, encoding: 'utf8' });
  assert.equal(child.status, 0);
  const result = JSON.parse(child.stdout);
  assert.equal(result.installed, true);
  assert.equal(result.version, '0.3.0-rc.4');
  assert.equal(result.configured, false);
  assert.equal(result.diagnostics.runtimeReady, false);
  assert.equal(result.diagnostics.keyPresent, false);
  assert.equal(result.diagnostics.nodeVersion, process.version);
});
test('does not fabricate a model result when runtime is not configured', () => {
  const child = spawnSync(process.execPath, [bridge, '--run-demo'], { env, encoding: 'utf8' });
  assert.equal(child.status, 0);
  const result = JSON.parse(child.stdout);
  assert.equal(typeof result.error, 'string');
  assert.equal(result.finalResponse, undefined);
});
test('creates a planning client using the installed TypeScript SDK launch contract', async () => {
  const harness = createPlanningHarness(DeepSeekHarness, {
    dshBin: '/nonexistent/harness-test-bin',
    cwd: process.cwd(),
    env: { PATH: '/usr/bin:/bin' },
    model: 'deepseek-v4-flash',
  });
  try {
    assert.ok(harness instanceof DeepSeekHarness);
    assert.equal(typeof harness.client.initialize, 'function');
  } finally {
    await harness.close();
  }
});

test('rejects the unrelated Distributed Shell dsh even when executable', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'harness-check-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'dsh');
  writeFileSync(
    bin,
    '#!/bin/sh\nprintf "Distributed Shell / Dancer’s shell version 0.25.10\\n"\n',
    { mode: 0o700 },
  );
  const child = spawnSync(process.execPath, [bridge, '--check'], {
    env: { ...env, HARNESS_DSH_BIN: bin, DEEPSEEK_API_KEY: 'test-only' },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0);
  const result = JSON.parse(child.stdout);
  assert.equal(result.configured, false);
  assert.match(result.detail, /Distributed Shell/);
});

test('chat refuses an effective profile with an active unexpected tool', () => {
  const profile = '- name: "@deepseek-ai/dsh-jsonrpc"\n';
  assert.doesNotThrow(() =>
    assertChatProfile(
      `${profile}- name: "@deepseek-ai/dsh-tool-bash-persistent"\n  disabled: true\n`,
    ),
  );
  assert.throws(() =>
    assertChatProfile(`${profile}- name: "@deepseek-ai/dsh-tool-bash-persistent"\n`),
  );
  assert.throws(() => assertChatProfile('plugins: []'));
});

test('chat resolves only allowed models and built-in text skills', () => {
  const custom = { DEEPSEEK_BASE_URL: 'https://example.invalid', DSH_MODEL: 'approved-alias' };
  assert.equal(chatModelOptions(custom).length, 1);
  assert.equal(resolveChatTurn({ text: 'hi' }, custom).model, 'approved-alias');
  assert.throws(
    () => resolveChatTurn({ text: 'hi', modelId: 'deepseek-v4-pro' }, custom),
    /所选模型/,
  );
  assert.throws(() => resolveChatTurn({ text: 'hi', skillId: 'external' }, {}), /技能/);
  assert.match(resolveChatTurn({ text: '/help' }, {}).prompt, /^请将下列内容/);
});

test('local resources are versioned and only selected rows are composed', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'harness-resource-test-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const skills = join(home, 'skills');
  mkdirSync(skills);
  const first = join(skills, 'first.md');
  writeFileSync(first, '---\nname: first\ndescription: First instruction\n---\nUse first.');
  writeFileSync(
    join(skills, 'second.md'),
    '---\nname: second\ndescription: Second instruction\n---\nUse second.',
  );
  const config = join(home, 'mcp.json');
  writeFileSync(config, JSON.stringify([{ name: 'local', url: 'http://127.0.0.1:4567/mcp' }]));
  const localEnv = {
    HOME: home,
    ENTERPRISE_LOCAL_SKILLS_DIR: skills,
    ENTERPRISE_DEV_MCP_CONFIG: config,
  };
  const catalog = discoverChatResources(localEnv);
  const id = catalog.skills.find((s) => s.label === 'first').id;
  const mcp = catalog.mcps[0].id;
  assert.equal(publicChatResources(catalog).enterpriseConnected, false);
  assert.equal(
    publicChatResources(catalog).localSkills.find((s) => s.id === id).contents,
    undefined,
  );
  const chosen = selectChatResources({ skillIds: [id], mcpIds: [mcp] }, catalog);
  const snapshot = join(home, 'selected');
  const rows = composeResourceRows(chosen, snapshot);
  assert.equal(rows.length, 4);
  assert.match(readFileSync(join(snapshot, 'first.md'), 'utf8'), /Use first/);
  const base = { name: '@deepseek-ai/dsh-jsonrpc' };
  assert.doesNotThrow(() => assertChatProfile(stringify([base, ...rows]), false, rows));
  assert.throws(() => assertChatProfile(stringify([base, ...rows]), false, []));
  assert.throws(() => assertChatProfile(stringify([base, ...rows.slice(0, -1)]), false, rows));
  assert.throws(() => selectChatResources({ skillIds: ['enterprise:fake'] }, catalog), /未授权/);
  writeFileSync(first, '---\nname: first\ndescription: Changed\n---\nNew version.');
  assert.throws(
    () => selectChatResources({ skillIds: [id] }, discoverChatResources(localEnv)),
    /已变更/,
  );
  writeFileSync(config, JSON.stringify([{ name: 'bad', url: 'https://example.invalid/mcp' }]));
  assert.equal(discoverChatResources(localEnv).mcps.length, 0);
  assert.deepEqual(composeResourceRows(selectChatResources({}, catalog), join(home, 'empty')), []);
});

test('enterprise catalog exposes only metadata and context rejects revoked or substituted artifacts', async (t) => {
  const prior = globalThis.fetch;
  t.after(() => (globalThis.fetch = prior));
  const a = 'a'.repeat(32),
    b = 'b'.repeat(32),
    c = 'c'.repeat(32),
    e = 'd'.repeat(32),
    f = 'e'.repeat(32),
    g = 'f'.repeat(32);
  const skill = {
    id: 'enterprise:' + a,
    resource_id: b,
    version_id: c,
    kind: 'SKILL',
    label: 'plan',
    description: 'Plan',
  };
  const mcp = {
    id: 'enterprise:' + e,
    resource_id: f,
    version_id: g,
    kind: 'MCP',
    label: 'Read',
    description: 'Read',
    tools: ['lookup'],
  };
  const contents = '---\nname: plan\ndescription: Plan\n---\nInstructions';
  const digest = createHash('sha256').update(contents).digest('hex');
  let revoked = false,
    tampered = false;
  globalThis.fetch = async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, 'Bearer test-only-employee-token-123');
    if (url.endsWith('/me')) return Response.json({ Role: 'employee', ID: 'demo-employee' });
    if (url.endsWith('/catalog')) return Response.json([skill, mcp]);
    const input = JSON.parse(opts.body);
    if (revoked) return new Response('', { status: 403 });
    return Response.json({
      expires_at: new Date(Date.now() + 60000).toISOString(),
      items: [
        { ...skill, contents: tampered ? 'changed' : contents, digest },
        { ...mcp, lease: a },
      ].filter((row) => input.ids.includes(row.id)),
    });
  };
  const env = {
    ENTERPRISE_CONTROL_URL: 'http://127.0.0.1:8081',
    ENTERPRISE_CONTROL_TOKEN: 'test-only-employee-token-123',
  };
  const catalog = await discoverEnterpriseResources(env);
  assert.equal(catalog.connected, true);
  assert.equal(catalog.skills[0].contents, undefined);
  assert.equal(catalog.mcps[0].lease, undefined);
  const input = { skillIds: [skill.id], mcpIds: [mcp.id] };
  const selected = await resolveEnterpriseSelection(input, [], env);
  assert.equal(selected.skills[0].contents, contents);
  assert.match(selected.mcps[0].url, /\/api\/v1\/mcp\//);
  assert.equal(selected.mcps[0].headers.Authorization, 'Bearer ' + a);
  tampered = true;
  await assert.rejects(resolveEnterpriseSelection(input, [], env), /校验失败/);
  revoked = true;
  await assert.rejects(resolveEnterpriseSelection({}, [skill.id], env), /授权已撤销/);
});

test(
  'chat uses the SDK protocol, resumes the same conversation and can stop',
  { timeout: 15_000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'harness-bridge-test-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const bin = join(home, 'fake-dsh');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--help')) { console.log('--profile --dump-config'); process.exit(0); }
if (process.argv.includes('--version')) { console.log('0.3.0-rc.4'); process.exit(0); }
if (process.argv.includes('--dump-config')) {
  const patch = fs.readFileSync(process.argv[process.argv.indexOf('--patch')+1],'utf8');
  if (!patch.includes('persistent-bash\\n  disabled: true')) process.exit(2);
  console.log('- name: "@deepseek-ai/dsh-jsonrpc"');
  const plugin=patch.split('\\n').find(line=>line.includes('assistant-stream.mjs'));
  if (plugin) console.log('- id: desktop-assistant-stream\\n  '+plugin.trim());
  process.exit(0);
}
const rl = require('node:readline').createInterface({input:process.stdin});
const send = value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
rl.on('line', line=>{
  const {id,method,params} = JSON.parse(line);
  if (method==='initialize') { fs.writeFileSync(path.join(process.env.HOME,'model-used'),params.model); send({id,result:{serverInfo:{name:'deepseek-harness-sdk-runtime',version:'test'}}}); }
  if (method==='shutdown') { send({id,result:{}}); rl.close(); process.stdin.destroy(); }
  if (method==='session/resume') { send({id,result:{}}); return; }
  if (method==='session/wait') { send({id,result:{}}); return; }
  if (method!=='session/query'&&method!=='session/prompt') return;
  const {sessionId,contentBlocks} = params;
  const prompt=contentBlocks[0].text;
  const file=path.join(process.env.DSH_HOME,sessionId);
  const previous=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
  const event=(type,data)=>send({method:'session.event',params:{sessionId,event:{type,data}}});
  send({id,result:{kind:'prompt',messageId:'m1'}});
  event('agent/inbox/spliced',{inserted:[{id:'m1'}]});
  send({method:'session.status',params:{sessionId,status:'running'}});
  const stream=frame=>fs.appendFileSync(process.env.ENTERPRISE_STREAM_FILE,JSON.stringify(frame)+'\\n');
  stream({kind:'reset'});
  stream({kind:'delta',text:previous+'|'});
  if (prompt==='hang') { fs.writeFileSync(path.join(process.env.HOME,'running'),'yes'); return; }
  setTimeout(()=>{
    stream({kind:'delta',text:prompt});
    fs.writeFileSync(file,prompt);
    event('assistant/message',{message:{content:[{type:'text',text:previous+'|'+prompt}]}});
    event('turn/end',{reason:{kind:'completed'}});
    send({method:'session.status',params:{sessionId,status:'idle'}});
  },120);
});
`,
      { mode: 0o700 },
    );
    const sessionId = randomUUID();
    const start = (text, id = sessionId, options = {}) => {
      const child = spawn(process.execPath, [bridge, '--chat'], {
        env: {
          ...env,
          HARNESS_DSH_BIN: bin,
          ENTERPRISE_CHAT_HOME: home,
          DEEPSEEK_API_KEY: 'test-only',
          DEEPSEEK_BASE_URL: options.endpoint ?? '',
          DSH_MODEL: 'deepseek-v4-flash',
        },
      });
      t.after(() => {
        child.stdin.destroy();
        if (child.exitCode === null) child.kill();
      });
      let stdout = '';
      let firstDeltaBeforeExit = false;
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk;
        if (
          stdout.includes('"kind":"delta"') &&
          !stdout.includes('"finalResponse"') &&
          child.exitCode === null
        )
          firstDeltaBeforeExit = true;
      });
      const result = once(child, 'close').then(([code]) => {
        assert.equal(code, 0);
        const frames = stdout.trim().split('\n').map(JSON.parse);
        if (text !== 'hang' && !frames.at(-1)?.error) {
          const final = frames.at(-1);
          assert.equal(firstDeltaBeforeExit, true);
          assert.equal(
            frames
              .filter((f) => f.kind === 'delta')
              .map((f) => f.text)
              .join(''),
            final.finalResponse,
          );
        }
        return frames.at(-1);
      });
      child.stdin.write(`${JSON.stringify({ sessionId: id, text, ...options })}\n`);
      return { child, result };
    };
    assert.deepEqual(await start('第一问').result, { finalResponse: '|第一问' });
    assert.deepEqual(await start('第二问', sessionId, { requireResume: true }).result, {
      finalResponse: '第一问|第二问',
    });
    assert.match(
      (await start('缺失上下文', randomUUID(), { requireResume: true }).result).error,
      /历史上下文不可恢复/,
    );
    assert.match(
      (
        await start('切换服务', sessionId, {
          requireResume: true,
          endpoint: 'https://example.invalid',
        }).result
      ).error,
      /模型服务已变更/,
    );
    assert.deepEqual(await start('独立', randomUUID()).result, { finalResponse: '|独立' });
    assert.deepEqual(
      await start('换模型', sessionId, { modelId: 'deepseek-v4-pro', requireResume: true }).result,
      { finalResponse: '第二问|换模型' },
    );
    assert.equal(readFileSync(join(home, 'model-used'), 'utf8'), 'deepseek-v4-pro');
    const other = await start('检查需求', randomUUID(), {
      modelId: 'deepseek-v4-pro',
      skillId: 'design-review',
    }).result;
    assert.match(other.finalResponse, /按所选文本技能组织回答：[\s\S]*用户消息：\n检查需求/);
    assert.equal(readFileSync(join(home, 'model-used'), 'utf8'), 'deepseek-v4-pro');
    const hanging = start('hang');
    const { watch, readFile } = await import('node:fs/promises');
    const signal = AbortSignal.timeout(4000);
    const changes = watch(home, { signal });
    const started = async () =>
      (await readFile(join(home, 'running'), 'utf8').catch(() => '')) === 'yes';
    try {
      if (!(await started()))
        for await (const _ of changes) {
          if (await started()) break;
        }
    } finally {
      await changes.return();
    }
    hanging.child.stdin.end();
    assert.deepEqual(await hanging.result, { stopped: true });
  },
);
