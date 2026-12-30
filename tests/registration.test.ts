import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDemoRegistry } from '../src/data/demoRegistry';
import { controlApi, resourceKinds } from '../src/data/controlApi';
import { Admin } from '../src/pages/Admin';
import { WorkflowStudio } from '../src/pages/WorkflowStudio';
import { ManagedResources, ResourceCatalogPage } from '../src/pages/catalog';
import { HarnessWorkspace } from '../src/pages/harness';
import {
  enterpriseResourceCatalog,
  localResourceCatalog,
  useHarness,
  useHarnessChat,
} from '../src/application/controllers';
import {
  ManagedLoginView,
  ManagedWorkspaceContent,
  PlatformManagementStatus,
  type ManagedStatus,
} from '../src/pages/ManagedLogin';
import {
  WorkbenchFrame,
  WorkbenchPage,
  workspaceNavigation,
  type WorkbenchRoute,
} from '../src/app/Workbench';
import { registerDesktopWorkbenchSlots } from '../src/pages/registry';

registerDesktopWorkbenchSlots();

const loginMarkup = (
  status?: ManagedStatus,
  extra: Partial<Parameters<typeof ManagedLoginView>[0]> = {},
) =>
  renderToStaticMarkup(
    createElement(ManagedLoginView, {
      navigation: workspaceNavigation,
      status,
      connecting: false,
      changing: false,
      onConnect: () => {},
      onPassword: () => {},
      onRefreshMethods: () => {},
      onCancel: () => {},
      onDisconnect: () => {},
      ...extra,
    }),
  );

it('keeps a verified session during a policy outage and remounts operations only after recovery', () => {
  const actor = {
    generation: '1',
    employee: 'employee-42',
    tenant: 'tenant-a',
    environment: 'local-managed',
    profile: 'p',
    expiresAtMs: Date.now() + 60_000,
  };
  const degraded = loginMarkup({
    ...loginState,
    active: {
      ...actor,
      permissionIssue: 'policyUnavailable',
      adminNavigation: true,
      policyRevision: 'rev-1',
      capabilityCount: 1,
    },
  });
  expect(degraded).toContain('已登录，权限暂不可用');
  expect(degraded).toContain('重试权限核验');
  expect(degraded).toContain('退出登录');
  expect(degraded).not.toMatch(/登录大树工作台|交办列表|平台管理|rev-1|当前页没有可见交办/);
  const denied = loginMarkup({ ...loginState, active: { ...actor, permissionIssue: 'denied' } });
  expect(denied).toContain('当前账号被拒绝访问');
  expect(denied).not.toContain('权限暂不可用');
  const recovered = loginMarkup({
    ...loginState,
    active: { ...actor, policyRevision: 'rev-2', capabilityCount: 0, adminNavigation: false },
  });
  expect(recovered).toContain('交办列表');
  expect(recovered).toContain('rev-2');
  expect(recovered).not.toMatch(/权限暂不可用|平台管理/);
});

it('shows all management sections only for a current session projected by the server', () => {
  const active = {
    generation: '1',
    employee: 'admin',
    tenant: 'tenant-a',
    environment: 'local-managed',
    profile: 'p',
    expiresAtMs: Date.now() + 60_000,
  };
  expect(loginMarkup({ ...loginState, active })).not.toContain('<span>平台管理</span>');
  expect(
    loginMarkup({ ...loginState, active: { ...active, adminNavigation: true, expiresAtMs: 1 } }),
  ).not.toContain('<span>平台管理</span>');
  expect(
    loginMarkup({
      ...loginState,
      active: { ...active, employee: 'employee-42', adminNavigation: true },
    }),
  ).toContain('<span>平台管理</span>');
  const markup = renderToStaticMarkup(createElement(PlatformManagementStatus));
  for (const label of [
    '治理概览',
    '模型管理',
    'Skill 管理',
    'MCP 管理',
    '环境绑定',
    '审批管理',
    '发布回执',
    '授权与审计',
    '用量与额度',
  ])
    expect(markup).toContain(label);
  expect(markup).toContain('尚未连接治理服务');
  expect(markup).not.toMatch(/受管|受控|<form/);
  expect(loginMarkup()).toContain('正在检查企业登录配置');
  expect(loginMarkup()).not.toContain('受管身份');
});
const loginState: ManagedStatus = {
  availability: 'configured',
  active: null,
  pendingAttempt: null,
  canceling: false,
};
const managedContentMarkup = (page: WorkbenchRoute, adminNavigation = false) =>
  renderToStaticMarkup(
    createElement(ManagedWorkspaceContent, {
      page,
      active: {
        generation: '1',
        employee: 'employee-a',
        tenant: 'tenant-a',
        environment: 'pilot',
        profile: 'p',
        expiresAtMs: Date.now() + 60_000,
        adminNavigation,
      },
      onNavigate: () => {},
      onSignOut: () => {},
    }),
  );
it('renders the enterprise conversation full layout without a local model or send permission', () => {
  const markup = managedContentMarkup('harness');
  for (const label of [
    '新建对话',
    '搜索对话标题',
    '最近',
    '归档',
    '消息记录',
    '对话消息',
    '模型',
    '提示词模板',
    'Skill',
    'MCP',
    '插件',
    '运行诊断',
  ])
    expect(markup).toContain(label);
  expect(markup).toContain('等待模型目录');
  expect(markup).toContain('输入消息草稿');
  expect(markup).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>发送<\/button>/);
  expect(markup).not.toContain('默认模型');
  expect(markup).not.toContain('本机联调');
});
function EnterpriseResourcePage({ selection }: { selection: 'skillIds' | 'mcpIds' | 'plugin' }) {
  const harness = useHarness('enterprise'),
    chat = useHarnessChat('enterprise');
  return createElement(HarnessWorkspace, {
    enterprise: true,
    harness,
    chat,
    resourceSelection: selection,
    openSettings: () => {},
    openResourceSelection: () => {},
    closeResourceSelection: () => {},
  });
}
it.each([
  ['skillIds', '企业授权 Skill'],
  ['mcpIds', '企业授权 MCP'],
  ['plugin', '插件授权目录与运行服务尚未连接'],
] as const)(
  'renders enterprise resource picker %s without local catalog entries',
  (selection, label) => {
    const markup = renderToStaticMarkup(createElement(EnterpriseResourcePage, { selection }));
    expect(markup).toContain(label);
    expect(markup).toContain('返回对话');
    expect(markup).not.toContain('本地 Skill');
    expect(markup).not.toContain('本机联调 MCP');
  },
);
it.each([
  ['workflow', '可用流程', '运行记录', '流程名称'],
  ['projects', '我的项目', '项目任务', '项目名称'],
  ['inbox', '待处理', '已处理', '事项'],
  ['resources', 'Skill', 'MCP 工具', '资源名称'],
] as const)(
  'renders the %s directory structure without invented rows or enabled writes',
  (page, tabA, tabB, column) => {
    const markup = managedContentMarkup(page);
    const status = page === 'resources' ? '正在读取当前账号可见的资源' : '列表数据未读取';
    for (const text of [tabA, tabB, column, status]) expect(markup).toContain(text);
    expect(markup).toContain('<table');
    expect(markup).toMatch(/<button type="button" class="primary" disabled=""/);
  },
);
it('exposes a shared studio entry without enabling save, run or publish', () => {
  const workflow = managedContentMarkup('workflow');
  expect(workflow).toContain('创作台');
  expect(workflow).not.toContain('Dify');
  const studio = renderToStaticMarkup(createElement(WorkflowStudio));
  expect(studio).toContain('内存草稿');
  expect(studio).toContain('添加MCP 工具');
  for (const label of ['保存草稿', '校验', '试运行', '发布'])
    expect(studio).toMatch(new RegExp(`<button[^>]+disabled=""[^>]*>${label}</button>`));
});
it('uses the shared catalog layout but never renders example rows for a platform account', () => {
  const enterprise = managedContentMarkup('resources', true);
  const offline = renderToStaticMarkup(
    createElement(ResourceCatalogPage, {
      catalog: localResourceCatalog({ mode: 'offline' }),
      initialKind: '模型',
      openHarness: () => {},
    }),
  );
  for (const markup of [enterprise, offline]) {
    expect(markup).toContain('aria-label="资源列表"');
    expect(markup).toContain('aria-label="资源类型"');
    expect(markup).toMatch(/<button type="button" class="primary" disabled=""/);
  }
  expect(offline).toContain('DeepSeek 推理');
  expect(offline).not.toContain('订单状态查询');
  expect(enterprise).not.toMatch(/DeepSeek 推理|订单状态查询|离线示例|暂无匹配资源/);
  expect(enterprise).toContain('正在读取当前账号可见的资源');
  expect(enterprise).toContain('aria-label="资源可用范围"');
  expect(enterprise).toMatch(/aria-pressed="true">可使用/);
  expect(enterprise).toMatch(/aria-pressed="false">可申请/);
  expect(enterprise).toMatch(/aria-pressed="true">模型/);
  expect(enterprise).not.toContain('aria-label="资源来源"');
});

it('does not replace a configured or failed local catalog with examples or stale grants', () => {
  const option = { id: 'grant', label: '历史授权 Skill', description: 'not current' };
  const status = {
    installed: true,
    configured: true,
    detail: '',
    chatResources: {
      localSkills: [{ id: 'local', label: '本机 Skill', description: 'local' }],
      devMcps: [],
      warnings: [],
      enterpriseConfigured: true,
      enterpriseConnected: false,
      enterpriseSkills: [option],
    },
  };
  const harness = { status, checking: false, error: '', probe: async () => {} };
  const local = (override: Partial<typeof harness>) =>
    localResourceCatalog({
      mode: 'development',
      connected: false,
      harness: { ...harness, ...override },
    }).snapshot;
  expect(local({})).toMatchObject({
    state: 'ready',
    partial: true,
    rows: [{ id: 'local', scope: 'local' }],
  });
  expect(
    local({ status: { ...status, chatResources: { ...status.chatResources, localSkills: [] } } }),
  ).toMatchObject({ state: 'unconnected' });
  expect(local({ checking: true })).not.toHaveProperty('rows');
  expect(
    localResourceCatalog({
      mode: 'development',
      connected: false,
      harness: { ...harness, status: undefined, error: 'offline' },
    }).snapshot,
  ).toMatchObject({ state: 'error' });
});

it('distinguishes catalog read denial, unsupported categories and an authorized empty list', () => {
  const markup = (
    catalog: Parameters<typeof ResourceCatalogPage>[0]['catalog'],
    initialKind: '模型' | 'Skill' = 'Skill',
  ) =>
    renderToStaticMarkup(
      createElement(ResourceCatalogPage, { catalog, initialKind, openHarness: () => {} }),
    );
  const empty = {
    snapshot: { state: 'ready', rows: [], kinds: ['Skill'], message: '目录已连接' },
  } as const;
  expect(markup(empty)).toContain('暂无匹配资源');
  expect(markup(empty, '模型')).toContain('该类资源的可用目录尚未接入');
  const denied = markup({
    snapshot: { state: 'forbidden', message: '当前账号不能读取资源目录。' },
  });
  expect(denied).toContain('当前账号不能读取资源目录');
  expect(denied).not.toContain('暂无匹配资源');
});

function SharedPageProbe({
  route,
  mode,
  allowed = true,
}: {
  route: WorkbenchRoute;
  mode: 'local' | 'enterprise';
  allowed?: boolean;
}) {
  const harness = useHarness(mode),
    chat = useHarnessChat(mode);
  return createElement(WorkbenchPage, {
    route,
    adminAllowed: allowed,
    harness,
    chat,
    connected: true,
    enterprise: mode === 'enterprise',
    onOpen: () => {},
    onNavigate: () => {},
    onOpenResources: () => {},
    catalog: enterpriseResourceCatalog,
  });
}
it.each(['workflow', 'projects', 'inbox', 'resources', 'admin'] as const)(
  'shares the exact unconnected %s page in both environments',
  (route) => {
    const render = (mode: 'local' | 'enterprise') =>
      renderToStaticMarkup(createElement(SharedPageProbe, { route, mode }));
    expect(render('local')).toBe(render('enterprise'));
  },
);
it('uses one navigation frame and one home view without leaking example tasks into enterprise', () => {
  const renderFrame = (connected: boolean) =>
    renderToStaticMarkup(
      createElement(WorkbenchFrame, {
        route: 'harness-skill',
        adminAllowed: true,
        connected,
        connectionLabel: connected ? '企业身份已核验' : '本机控制面已连接',
        onNavigate: () => {},
        children: 'content',
      }),
    );
  for (const markup of [renderFrame(true), renderFrame(false)]) {
    expect(markup).toContain('id="main-navigation"');
    expect(markup).toContain('智能对话 · 选择 Skill');
    expect(markup).toContain('aria-current="page"');
    expect(markup).toContain('<span>平台管理</span>');
  }
  for (const mode of ['local', 'enterprise'] as const) {
    const home = renderToStaticMarkup(createElement(SharedPageProbe, { route: 'home', mode }));
    expect(home).toContain('新建对话');
    expect(home).toContain('最近对话');
    expect(home).not.toContain('订单取消后退券');
  }
});
it('does not mount management content when the navigation grant is absent', () => {
  expect(
    renderToStaticMarkup(
      createElement(SharedPageProbe, { route: 'admin', mode: 'enterprise', allowed: false }),
    ),
  ).toBe('');
});
it('renders settings and prevents direct entry into ungranted management content', () => {
  expect(managedContentMarkup('settings')).toContain('运行诊断');
  expect(managedContentMarkup('settings')).toContain('不保存到本机历史');
  expect(managedContentMarkup('admin')).toBe('');
  expect(managedContentMarkup('admin', true)).toContain('模型管理');
});
it('shows the workbench for a verified identity regardless of permission snapshot without unlocking work', () => {
  const active = {
    generation: '1',
    employee: 'employee-a',
    tenant: 'tenant-a',
    environment: 'pilot',
    profile: 'p',
    expiresAtMs: 2000000000000,
  };
  const identityOnly = loginMarkup({ ...loginState, active });
  const emptyProjection = loginMarkup({
    ...loginState,
    active: { ...active, displayName: '员工甲', policyRevision: 'rev-1', capabilityCount: 0 },
  });
  expect(identityOnly).toContain('当前服务未提供权限快照');
  expect(emptyProjection).toContain('员工甲（employee-a）');
  expect(emptyProjection).toContain('0 项能力 · 修订 rev-1');
  for (const markup of [identityOnly, emptyProjection]) {
    expect(markup).toContain('aria-label="主导航"');
    expect(markup).toContain('aria-current="page"');
    for (const item of workspaceNavigation.filter((item) => item.id !== 'admin'))
      expect(markup).toContain(`<span>${item.label}</span>`);
    expect(markup).not.toContain('<span>平台管理</span>');
    expect(markup).toContain('aria-label="交办列表"');
    expect(markup).toContain('正在读取当前账号可见的交办');
    expect(markup).toContain('在交办详情中查看已授权的成果引用');
    expect(markup).not.toContain('当前页没有可见交办');
    expect(markup).toContain('aria-label="企业账号"');
    expect(markup).toContain('退出登录');
    expect(markup).toContain('仅退出当前设备，不会注销服务端或系统浏览器会话');
    expect(markup).not.toContain('模拟成果');
    expect(markup).not.toContain('登录企业账号');
  }
});
it('keeps managed login closed while configuration is unavailable', () => {
  for (const status of [
    undefined,
    { ...loginState, availability: 'invalid' as const },
    { ...loginState, availability: 'unconfigured' as const },
  ]) {
    const markup = loginMarkup(status, { methods: { browser: true, password: true } });
    expect(markup).not.toContain('继续登录');
    expect(markup).not.toContain('type="password"');
    expect(markup).not.toContain('aria-label="主导航"');
  }
  expect(loginMarkup(loginState)).toContain('正在检查可用的登录方式');
  expect(
    loginMarkup(loginState, {
      statusError: '无法连接',
      methods: { browser: true, password: true },
    }),
  ).not.toContain('type="password"');
  expect(loginMarkup(loginState, { methodsError: true })).toContain('重新检查登录方式');
  expect(loginMarkup(loginState, { methods: { browser: false, password: false } })).toContain(
    '没有已启用的登录方式',
  );
});
it('only presents discovered browser login without inventing a provider or password availability', () => {
  const methods = { browser: true, password: false };
  const markup = loginMarkup(loginState, { methods });
  expect(markup).toContain('继续登录');
  expect(markup).toContain('系统浏览器');
  expect(markup).not.toContain('企业微信登录');
  expect(markup).not.toContain('type="password"');
  expect(loginMarkup({ ...loginState, pendingAttempt: '2' }, { methods })).toContain(
    'disabled="">继续登录',
  );
});
it('keeps login feedback in a dedicated slot across idle, pending and failed states', () => {
  const methods = { browser: true, password: true };
  const slot = '<div class="login-feedback"><div class="login-feedback-message" role="status">';
  const idle = loginMarkup(loginState, { methods });
  const pending = loginMarkup({ ...loginState, pendingAttempt: '2' }, { methods });
  const failed = loginMarkup(loginState, {
    methods,
    notice: { kind: 'error', loginFailed: true, message: '账号或密码不正确。' },
  });
  const info = loginMarkup(loginState, {
    methods,
    notice: { kind: 'info', message: '已请求取消。' },
  });
  expect(idle).toContain(`${slot}</div></div>`);
  expect(pending).toContain(`${slot}<p>正在等待身份认证完成…</p></div><button`);
  expect(pending).toContain('>取消登录</button>');
  expect(failed).toContain(
    `${slot}<p class="login-feedback-error">账号或密码不正确。</p></div></div>`,
  );
  expect(info).toContain(`${slot}<p>已请求取消。</p></div></div>`);
  for (const markup of [idle, pending, failed]) {
    expect(markup.indexOf('</form>')).toBeLessThan(markup.indexOf(slot));
  }
});

it('hides pending login text and cancel action immediately when login fails', () => {
  const methods = { browser: false, password: true };
  const notice = { kind: 'error', loginFailed: true, message: '账号或密码不正确。' } as const;
  for (const { connecting, pendingAttempt } of [
    { connecting: true, pendingAttempt: null },
    { connecting: false, pendingAttempt: '2' },
    { connecting: true, pendingAttempt: '2' },
  ]) {
    const markup = loginMarkup({ ...loginState, pendingAttempt }, { methods, connecting, notice });
    expect(markup).toContain('<p class="login-feedback-error">账号或密码不正确。</p>');
    expect(markup).not.toContain('正在等待身份认证完成');
    expect(markup).not.toContain('>取消登录</button>');
  }
  const cancelFailed = loginMarkup(
    { ...loginState, pendingAttempt: '2' },
    {
      methods,
      notice: { kind: 'error', loginFailed: false, message: '取消失败，请重试。' },
    },
  );
  expect(cancelFailed).toContain('>取消登录</button>');
});

it('shows a window password form before the browser option and disables it during an attempt', () => {
  const methods = { browser: true, password: true };
  const both = loginMarkup(loginState, { methods });
  expect(both).toContain('aria-label="平台账号登录"');
  expect(both).toContain('autoComplete="current-password"');
  expect(both.indexOf('type="password"')).toBeLessThan(both.indexOf('继续登录'));
  expect(loginMarkup(loginState, { methods: { browser: false, password: true } })).not.toContain(
    '系统浏览器',
  );
  expect(loginMarkup({ ...loginState, pendingAttempt: '2' }, { methods })).toContain(
    'disabled="">登录',
  );
});
it('keeps the previous identity visible during candidate login without exposing business actions', () => {
  const status: ManagedStatus = {
    ...loginState,
    active: {
      generation: '1',
      employee: 'employee-a',
      tenant: 'tenant-a',
      environment: 'pilot',
      profile: 'p',
      expiresAtMs: 2000000000000,
    },
    pendingAttempt: '2',
  };
  const markup = loginMarkup(status, { connecting: true });
  expect(markup).toContain('employee-a');
  expect(markup).toContain('旧身份仍保留');
  expect(markup).toContain('>取消登录</button>');
  expect(markup).toContain('disabled="">切换账号');
  expect(markup).not.toContain('<span>平台管理</span>');
  expect(loginMarkup({ ...status, canceling: true })).toContain('disabled="">取消登录');
});

const noop = () => {};
const managed = (owner: boolean) =>
  renderToStaticMarkup(
    createElement(ManagedResources, {
      api: controlApi('test-token'),
      owner,
      initialKind: '工作流',
      addOnEntry: false,
      onAddHandled: noop,
      openAdmin: noop,
      openHarness: noop,
    }),
  );

describe('managed resource entry', () => {
  it('shows one add button with all supported types and respects the workflow shortcut', () => {
    const markup = managed(true);
    expect(markup.match(/aria-haspopup="dialog"/g)).toHaveLength(1);
    expect(markup).toContain('aria-pressed="true">工作流');
    expect(markup).toContain('流程应用引用');
    for (const kind of Object.keys(resourceKinds))
      expect(markup).toContain(`<option value="${kind}"`);
  });
  it('shows host-specific plugin registration fields and filters', () => {
    const markup = renderToStaticMarkup(
      createElement(ManagedResources, {
        api: controlApi('test-token'),
        owner: true,
        initialKind: '插件',
        addOnEntry: false,
        onAddHandled: noop,
        openAdmin: noop,
        openHarness: noop,
      }),
    );
    expect(markup).toContain('安装范围');
    expect(markup).toContain('仅登记 Harness 插件制品元数据');
    expect(markup).not.toContain('插件宿主');
    expect(markup).not.toContain('Dify');
    expect(markup).toContain('plugin_package_ref');
    expect(markup).toContain('plugin_digest');
    expect(markup).toContain('plugin_compatibility');
    expect(markup).toContain('不下载、安装或启用插件');
  });
  it('keeps read-only reviewers and the admin approval panel free of registration forms', () => {
    expect(managed(false)).not.toContain('新增资源');
    const markup = renderToStaticMarkup(createElement(Admin, { api: controlApi('test-token') }));
    expect(markup).toContain('治理概览');
    expect(markup).toContain('审批管理');
    expect(markup).toContain('发布回执');
    expect(markup).not.toContain('流程编排');
    expect(markup).not.toContain('新增资源');
    const inbox = renderToStaticMarkup(
      createElement(Admin, { api: controlApi('test-token'), approvalsOnly: true }),
    );
    expect(inbox).toContain('当前可办理的发布审批');
    expect(inbox).not.toContain('治理概览');
    expect(inbox).not.toContain('新增资源');
  });
});

const input = { name: '库存', team: '商品组', endpoint: 'https://example.com/stock' };
const fixture = (wait: (ms: number) => Promise<void> = async () => {}) => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, val: string) => {
      values.set(key, val);
    },
  };
  return { store, registry: createDemoRegistry(store, wait) };
};

describe('MCP registry demo', () => {
  it.each([{ hasCurrent: false }, { hasCurrent: true }])(
    'keeps registrations on rename: %o',
    ({ hasCurrent }) => {
      const { store } = fixture();
      const currentKey = 'dashu-ai-desktop:registrations:v1';
      const previousKey = ['enterprise', 'ai-desktop:registrations:v1'].join('-');
      const previous = JSON.stringify([
        { ...input, id: 'MCP-PREVIOUS', stage: 'draft', audit: [] },
      ]);
      const current = JSON.stringify([{ ...input, id: 'MCP-CURRENT', stage: 'draft', audit: [] }]);
      store.setItem(previousKey, previous);
      if (hasCurrent) store.setItem(currentKey, current);

      const registry = createDemoRegistry(store);
      expect(registry.list()[0].id).toBe(hasCurrent ? 'MCP-CURRENT' : 'MCP-PREVIOUS');
      expect(store.getItem(currentKey)).toBe(hasCurrent ? current : previous);
      expect(store.getItem(previousKey)).toBe(previous);
    },
  );

  it('requires approval and reuses the same operation on partial failure', async () => {
    const { registry } = fixture();
    const item = registry.create({ ...input, nacosRef: 'demo/stock@v1' });
    await expect(registry.publish(item.id)).rejects.toThrow();
    registry.advance(item.id, 'review');
    registry.advance(item.id, 'approved');
    await registry.publish(item.id, 'Higress');
    const failed = registry.list()[0];
    expect(failed.stage).toBe('reconcile');
    expect(failed.release).toMatchObject({
      version: 1,
      results: { HiMarket: 'confirmed', Nacos: 'confirmed', Higress: 'unconfirmed' },
    });
    await registry.publish(item.id, 'HiMarket');
    const done = registry.list()[0];
    expect(done.stage).toBe('published');
    expect(done.release?.operationId).toBe(failed.release?.operationId);
    expect(done.release?.results.HiMarket).toBe('confirmed');
    expect(done.audit.filter((event) => event.includes('HiMarket：已确认'))).toHaveLength(1);
    await expect(registry.publish(item.id)).rejects.toThrow();
  });
  it('skips Nacos for a fixed endpoint', async () => {
    const { registry } = fixture();
    const item = registry.create(input);
    registry.advance(item.id, 'review');
    registry.advance(item.id, 'approved');
    await registry.publish(item.id, 'Nacos');
    expect(registry.list()[0]).toMatchObject({
      stage: 'published',
      release: { results: { Nacos: 'skipped' } },
    });
  });
  it('requires a return reason and resubmission after editing', async () => {
    const { registry } = fixture();
    const item = registry.create(input);
    registry.advance(item.id, 'review');
    expect(() => registry.edit(item.id, input)).toThrow('只有草稿');
    expect(() => registry.advance(item.id, 'draft', '  ')).toThrow('原因');
    registry.advance(item.id, 'draft', '补充服务范围');
    expect(registry.edit(item.id, { ...input, name: '库存查询' }).version).toBe(2);
    expect(registry.edit(item.id, { ...input, name: '库存查询' }).version).toBe(2);
    await expect(registry.publish(item.id)).rejects.toThrow();
    registry.advance(item.id, 'review');
    registry.advance(item.id, 'approved');
    expect(() => registry.edit(item.id, input)).toThrow('只有草稿');
    await registry.publish(item.id);
    expect(registry.list()[0].release?.version).toBe(2);
  });
  it('validates endpoints and prevents duplicate registration', () => {
    const { registry } = fixture();
    expect(() => registry.create({ ...input, endpoint: 'http://example.com' })).toThrow();
    expect(() =>
      registry.create({ ...input, endpoint: 'https://user:pass@example.com/stock' }),
    ).toThrow();
    expect(() => registry.create({ ...input, endpoint: 'https://mcp.example.com/orders' })).toThrow(
      '已登记',
    );
  });
  it('recovers interrupted publishing as reconciliation-required', async () => {
    let finish!: () => void;
    const { registry, store } = fixture(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    registry.advance('MCP-101', 'approved');
    const pending = registry.publish('MCP-101');
    const operationId = registry.list()[0].release?.operationId;
    const restarted = createDemoRegistry(store);
    expect(restarted.list()[0]).toMatchObject({
      stage: 'reconcile',
      release: { operationId, results: { Higress: 'unconfirmed' } },
    });
    finish();
    await pending;
    expect(restarted.list()[0].stage).toBe('reconcile');
  });
});
