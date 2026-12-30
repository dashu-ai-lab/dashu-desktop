import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PartitionView } from '../src/app/PartitionView';
import { WorkbenchFrame, workspaceNavigation } from '../src/app/Workbench';
import { ManagedUsagePanel, ManagedUsageRows, SandboxStatusPanel } from '../src/pages/settings';
import { diagnosticFrom } from '../src/domain/partition';
import type { SandboxPort } from '../src/application/ports';
import { diagnosticFrom, unconnectedState, type PartitionState } from '../src/domain/partition';

const root = resolve(import.meta.dirname, '..');
const source = (path: string) => readFileSync(resolve(root, path), 'utf8');

const diagnostic = diagnosticFrom(undefined, 'dependencyUnavailable');
const states: PartitionState<{ items: string[] }>[] = [
  { status: 'loading', message: '正在读取…' },
  { status: 'ready', data: { items: [] }, message: '当前页没有可见交办。' },
  {
    status: 'denied',
    message: '当前账号无权访问该分区。',
    diagnostic: diagnosticFrom('srv-1', 'forbidden'),
  },
  unconnectedState('尚未接入对应权威服务。'),
  { status: 'dependencyError', message: '依赖服务暂不可用。', diagnostic },
  {
    status: 'sessionExpired',
    message: '会话已失效。',
    diagnostic: diagnosticFrom(undefined, 'unauthenticated'),
  },
];

describe('single workbench shell', () => {
  it('keeps one navigation catalog and one frame for managed and local labels', () => {
    expect(workspaceNavigation.map((item) => item.id)).toEqual([
      'home',
      'harness',
      'workflow',
      'projects',
      'inbox',
      'resources',
      'admin',
    ]);
    const render = (label: string) =>
      renderToStaticMarkup(
        createElement(WorkbenchFrame, {
          route: 'home',
          adminAllowed: false,
          connected: true,
          connectionLabel: label,
          onNavigate: () => {},
          children: 'content',
        }),
      );
    const local = render('本机控制面已连接');
    const managed = render('企业身份已核验');
    expect(local).toContain('id="main-navigation"');
    expect(managed).toContain('id="main-navigation"');
    expect(local.replace('本机控制面已连接', 'X')).toBe(managed.replace('企业身份已核验', 'X'));
  });

  it('renders six distinct partition states without treating unread as zero rows', () => {
    const markup = states.map((state) =>
      renderToStaticMarkup(
        createElement(PartitionView, {
          state,
          label: '交办列表',
          children: (data) => createElement('ul', null, data.items.length),
        }),
      ),
    );
    expect(markup[0]).toContain('正在读取交办列表');
    expect(markup[1]).toContain('当前页没有可见交办');
    expect(markup[2]).toContain('当前账号无权访问该分区');
    expect(markup[2]).toContain('srv-1');
    expect(markup[2]).toContain('本地诊断号');
    expect(markup[3]).toContain('尚未接入对应权威服务');
    expect(markup[3]).toContain('列表数据未读取，不以 0 条表示未接入或无权限');
    expect(markup[4]).toContain('依赖服务暂不可用');
    expect(markup[5]).toContain('会话已失效');
    expect(markup[3]).not.toMatch(/<ul|>\s*0\s*</);
  });

  it('shows only the local diagnostic number for native read-only failures without forging a request id', () => {
    const info = diagnosticFrom(undefined, 'dependencyUnavailable');
    const markup = renderToStaticMarkup(
      createElement(PartitionView, {
        state: { status: 'dependencyError', message: '依赖服务暂不可用。', diagnostic: info },
        label: '交办列表',
      }),
    );
    expect(markup).toContain(info.localDiagnosticId);
    expect(markup).toContain('服务端请求号不可用');
    expect(markup).not.toContain('服务端请求号：');
    expect(markup).not.toMatch(/凭证|password|Bearer/);
  });

  it('removes Dify production entry points and the old vendor studio command', () => {
    for (const file of [
      'src-tauri/src/main.rs',
      'runtime/desktop.mjs',
      'src/pages/harness/HarnessWorkspace.tsx',
      'src/data/controlApi.ts',
    ]) {
      expect(source(file)).not.toMatch(/Dify|DIFY|open_dify_studio|CONTROL_DIFY_STUDIO_URL/);
    }
  });

  it('renders managed read-only usage with unknown settlement and no direct vendor send', () => {
    const rows = renderToStaticMarkup(
      createElement(ManagedUsageRows, {
        rows: [
          {
            employeeId: 'employee_1',
            invocationCount: 2,
            unknownCount: 1,
            confirmedCost: null,
            estimatedCost: null,
            costUnknownCount: 1,
          },
        ],
      }),
    );
    expect(rows).toContain('未知（未结算）');
    expect(rows).not.toMatch(/>\s*0\s*<\/td>/);
    const panel = renderToStaticMarkup(
      createElement(ManagedUsagePanel, {
        generation: '7',
        employeeId: 'employee_1',
      }),
    );
    expect(panel).toContain('个人用量（只读）');
    expect(panel).not.toContain('直连厂商');
  });

  it('shows sandbox lifecycle phases and isolation-unavailable reason without a bypass switch', () => {
    const state = {
      available: false,
      phase: 'ensure' as const,
      reason: '尚未完成本机 Harness 资源上限标定。',
      diagnostic: diagnosticFrom(undefined, 'dependencyUnavailable'),
    };
    const port = {
      ensure: async () => state,
      inspect: async () => state,
      attach: async () => state,
      stop: async () => state,
      reclaim: async () => state,
    } satisfies SandboxPort;
    const markup = renderToStaticMarkup(
      createElement(SandboxStatusPanel, { generation: '7', sandbox: port, initialState: state }),
    );
    expect(markup).toContain('准备中');
    expect(markup).toContain('不可用，拒绝受管执行');
    expect(markup).not.toMatch(/绕过隔离|跳过沙箱|无沙箱运行/);
    expect(markup).toContain('本地诊断号');
  });

  it('renders preparing, running and stop-verification phases without any bypass action', () => {
    const phases = [
      { phase: 'ensure', label: '准备中' },
      { phase: 'attach', label: '运行中' },
      { phase: 'stop', label: '停止核对中' },
    ] as const;
    for (const { phase, label } of phases) {
      const state = {
        available: phase !== 'stop',
        phase,
        ...(phase === 'stop' ? { reason: '无法确认旧运行停止，阻断新启动。' } : {}),
        diagnostic: diagnosticFrom(undefined, 'externalUnknown'),
      };
      const port = {
        ensure: async () => state,
        inspect: async () => state,
        attach: async () => state,
        stop: async () => state,
        reclaim: async () => state,
      } satisfies SandboxPort;
      const markup = renderToStaticMarkup(
        createElement(SandboxStatusPanel, { generation: '7', sandbox: port, initialState: state }),
      );
      expect(markup).toContain(label);
      expect(markup).not.toMatch(/绕过隔离|跳过沙箱|无沙箱运行|禁用沙箱/);
      expect(markup).toContain('无无沙箱绕过开关');
      if (phase === 'attach') expect(markup).toContain('停止并回收');
      if (phase === 'stop') expect(markup).toContain('无法确认旧运行停止');
    }
  });

  it('uses the §3.1 window baseline and a sidebar within the suggested width range', () => {
    const config = JSON.parse(source('src-tauri/tauri.conf.json'));
    expect(config.app.windows[0]).toMatchObject({
      width: 1440,
      height: 900,
      minWidth: 1024,
      minHeight: 700,
    });
    const styles = source('src/app/styles.css');
    expect(styles).toContain('grid-template-columns:224px minmax(0,1fr)');
    expect(source('src-tauri/capabilities/main.json')).not.toMatch(/fs:|shell:|http:/);
  });

  it('keeps app shell free of direct page imports and pages free of raw transport calls', () => {
    const shell = source('src/app/Workbench.tsx');
    expect(shell).not.toMatch(/from '\.\.\/pages\//);
    for (const file of ['src/pages/ManagedLogin.tsx', 'src/pages/LocalWorkbenchAdapter.tsx']) {
      expect(source(file)).not.toMatch(/\binvoke\(|\bfetch\(/);
    }
    for (const file of ['src/app/App.tsx', 'src/pages/ManagedLogin.tsx']) {
      expect(source(file)).not.toMatch(/controlApi|demoRegistry/);
    }
  });
});
