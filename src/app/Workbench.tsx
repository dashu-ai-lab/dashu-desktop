import { useState, type ReactNode } from 'react';
import {
  Boxes,
  ClipboardList,
  FolderKanban,
  House,
  PanelLeftClose,
  PanelLeftOpen,
  Settings2,
  ShieldCheck,
  Sparkles,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { Nav, ResourceCatalog, TaskTab } from '../domain/model';
import { unconnectedState } from '../domain/partition';
import { PartitionView } from './PartitionView';

export const workspaceNavigation = [
  { id: 'home', label: '工作首页', icon: House },
  { id: 'harness', label: '智能对话', icon: Sparkles },
  { id: 'workflow', label: '流程编排', icon: Workflow },
  { id: 'projects', label: '项目空间', icon: FolderKanban },
  { id: 'inbox', label: '我的待办', icon: ClipboardList },
  { id: 'resources', label: '资源中心', icon: Boxes },
  { id: 'admin', label: '平台管理', icon: ShieldCheck },
] as const;
export type WorkbenchRoute =
  Nav | 'harness' | 'settings' | 'harness-skill' | 'harness-mcp' | 'harness-plugin';
export type NavigationItem = { id: Nav | 'harness'; label: string; icon: LucideIcon };
export type ResourceSelection = 'skillIds' | 'mcpIds' | 'plugin';
export const chatRoute = (selection?: ResourceSelection): WorkbenchRoute =>
  selection === 'skillIds'
    ? 'harness-skill'
    : selection === 'mcpIds'
      ? 'harness-mcp'
      : selection === 'plugin'
        ? 'harness-plugin'
        : 'harness';
const chatRoutes: Partial<Record<WorkbenchRoute, ResourceSelection>> = {
  'harness-skill': 'skillIds',
  'harness-mcp': 'mcpIds',
  'harness-plugin': 'plugin',
};
function isChat(route: WorkbenchRoute) {
  return route === 'harness' || !!chatRoutes[route];
}
function pageTitle(route: WorkbenchRoute, navigation: readonly NavigationItem[]) {
  const selection = chatRoutes[route];
  return selection
    ? `智能对话 · 选择 ${selection === 'skillIds' ? 'Skill' : selection === 'mcpIds' ? 'MCP' : '插件'}`
    : route === 'settings'
      ? '客户端设置'
      : (navigation.find((item) => item.id === route)?.label ?? '工作首页');
}

export type WorkbenchSlots<H = unknown, C = unknown> = {
  harness?: (props: {
    harness: H;
    chat: C;
    enterprise: boolean;
    offlineTrial: boolean;
    resourceSelection?: ResourceSelection;
    openSettings: () => void;
    openResourceSelection: (selection: ResourceSelection) => void;
    closeResourceSelection: () => void;
  }) => ReactNode;
  home?: (props: {
    open: (page: Nav, task?: TaskTab) => void;
    pending: number;
    openHarness: (id?: string) => void;
    openResources: (
      kind: '全部' | 'MCP 工具' | 'Skill' | '模型' | '知识库' | '插件' | '代码' | '服务' | '工作流',
    ) => void;
    chat: C;
    connected: boolean;
  }) => ReactNode;
  resources?: (props: {
    catalog: ResourceCatalog;
    initialKind:
      '全部' | 'MCP 工具' | 'Skill' | '模型' | '知识库' | '插件' | '代码' | '服务' | '工作流';
    openHarness: () => void;
  }) => ReactNode;
  workflow?: (props: { enabled: boolean }) => ReactNode;
};

// 页面通过 registerWorkbenchSlots 注入，app/Workbench 不直接依赖任何业务页面。
let registeredSlots: WorkbenchSlots<any, any> | undefined;
export function registerWorkbenchSlots<H, C>(slots: WorkbenchSlots<H, C>): void {
  registeredSlots = slots;
}
function activeSlots<H, C>(provided?: WorkbenchSlots<H, C>): WorkbenchSlots<H, C> | undefined {
  return (provided ?? registeredSlots) as WorkbenchSlots<H, C> | undefined;
}

export function WorkbenchFrame({
  route,
  navigation = workspaceNavigation,
  adminAllowed,
  connected,
  connectionLabel,
  connectionTitle,
  headerActions,
  chatActive,
  onNavigate,
  children,
  overlay,
}: {
  route: WorkbenchRoute;
  navigation?: readonly NavigationItem[];
  adminAllowed: boolean;
  connected: boolean;
  connectionLabel: string;
  connectionTitle?: string;
  headerActions?: ReactNode;
  chatActive?: boolean;
  onNavigate: (route: WorkbenchRoute) => void;
  children: ReactNode;
  overlay?: ReactNode;
}) {
  const [navHidden, setNavHidden] = useState(false);
  const current = route === 'admin' && !adminAllowed ? 'home' : route;
  const management = navigation.find((item) => item.id === 'admin');
  return (
    <div className={`app${navHidden ? ' nav-hidden' : ''}`}>
      <aside id="main-navigation" className="sidebar" hidden={navHidden}>
        <div className="brand">
          <span className="brand-icon">
            <img src="/dashu-mark.svg" width={26} height={26} alt="" />
          </span>
          <div>
            <strong>大树工作台</strong>
            <small>Dashu · 企业 AI 平台</small>
          </div>
        </div>
        <nav className="main-nav" aria-label="主导航">
          {navigation
            .filter((item) => item.id !== 'admin')
            .map((item) => (
              <button
                type="button"
                key={item.id}
                aria-current={
                  (item.id === 'harness' ? isChat(current) : item.id === current)
                    ? 'page'
                    : undefined
                }
                onClick={() => onNavigate(item.id)}
              >
                <item.icon size={18} />
                <span>{item.label}</span>
                {item.id === 'harness' && chatActive && <small>生成中</small>}
              </button>
            ))}
        </nav>
        <div className="sidebar-footer">
          <nav aria-label="管理与设置">
            {adminAllowed && management && (
              <button
                type="button"
                aria-current={current === 'admin' ? 'page' : undefined}
                onClick={() => onNavigate('admin')}
              >
                <management.icon size={18} />
                <span>{management.label}</span>
              </button>
            )}
            <button
              type="button"
              aria-current={current === 'settings' ? 'page' : undefined}
              onClick={() => onNavigate('settings')}
            >
              <Settings2 size={18} />
              <span>客户端设置</span>
            </button>
          </nav>
          <small
            className={`sidebar-connection${connected ? ' connected' : ''}`}
            title={connectionTitle}
          >
            <span className="status-dot" />
            {connectionLabel}
          </small>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="topbar-title">
            <button
              type="button"
              className="iconbutton nav-toggle"
              aria-label={navHidden ? '展开主导航' : '隐藏主导航'}
              aria-controls="main-navigation"
              aria-expanded={!navHidden}
              onClick={() => setNavHidden((value) => !value)}
            >
              {navHidden ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
            </button>
            <span>{pageTitle(current, navigation)}</span>
          </div>
          {headerActions}
        </header>
        <main className={`content${current === 'harness' ? ' content-chat' : ''}`}>{children}</main>
      </div>
      {overlay}
    </div>
  );
}

const directories = {
  workflow: {
    label: '流程编排',
    service: '工作流服务',
    tabs: ['可用流程', '运行记录', '流程编排'],
    columns: ['流程名称', '版本', '状态', '更新时间'],
    action: '发起流程',
  },
  projects: {
    label: '项目空间',
    service: '项目服务',
    tabs: ['我的项目', '项目任务'],
    columns: ['项目名称', '负责人', '状态', '更新时间'],
    action: '新建项目',
  },
  inbox: {
    label: '我的待办',
    service: '待办服务',
    tabs: ['待处理', '已处理'],
    columns: ['事项', '类型', '发起人', '状态', '时间'],
    action: '办理待办',
  },
} as const;
export type DirectoryRoute = keyof typeof directories;
const managementSections = [
  ['overview', '治理概览', '治理服务', ['治理对象', '状态', '更新时间'], '查看治理详情'],
  ['models', '模型管理', '企业模型目录', ['模型名称', '版本', '发布状态'], '查看模型'],
  ['skills', 'Skill 管理', '企业 Skill 目录', ['Skill 名称', '版本', '发布状态'], '查看 Skill'],
  ['mcps', 'MCP 管理', '企业 MCP 目录', ['MCP 名称', '版本', '发布状态'], '查看 MCP'],
  ['bindings', '环境绑定', '环境绑定服务', ['资源', '环境', '绑定状态'], '新增绑定'],
  ['approvals', '审批管理', '审批服务', ['审批事项', '申请人', '审批状态'], '办理审批'],
  ['operations', '发布回执', '发布回执服务', ['发布对象', '版本', '回执状态'], '查看回执'],
  ['audit', '授权与审计', '授权与审计服务', ['授权对象', '权限', '状态'], '管理授权'],
  ['usage', '用量与额度', '计量及额度服务', ['计量对象', '用量', '额度'], '查看账本'],
] as const;
export type ManagementSection = (typeof managementSections)[number][0];
export type ManagementView = (
  section: ManagementSection,
  onSelect: (section: ManagementSection) => void,
) => ReactNode;

function UnconnectedDirectory({
  label,
  service,
  columns,
  action,
  status,
}: {
  label: string;
  service: string;
  columns: readonly string[];
  action: string;
  status: string;
}) {
  return (
    <section className="card pad stack" aria-label={label}>
      <div className="spread">
        <h2>{label}</h2>
        <button type="button" className="primary" disabled title={`尚未连接${service}`}>
          {action}
        </button>
      </div>
      <div className="actions">
        <input type="search" aria-label={`搜索${label}`} placeholder={`搜索${label}`} disabled />
        <button type="button" className="secondary" disabled>
          刷新
        </button>
      </div>
      <table className="managed-directory-table" aria-label={`${label}列表`}>
        <thead>
          <tr>
            {columns.map((name) => (
              <th key={name} scope="col">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td colSpan={columns.length} role="status">
              尚未连接{service}，{status}
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}
export function DirectoryPage({ page }: { page: DirectoryRoute }) {
  const spec = directories[page];
  const [tab, setTab] = useState<string>(spec.tabs[0]);
  return (
    <section className="stack" aria-label={spec.label}>
      <nav className="tabs" aria-label={`${spec.label}分类`}>
        {spec.tabs.map((name) => (
          <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
            {name}
          </button>
        ))}
      </nav>
      <UnconnectedDirectory
        label={tab}
        service={spec.service}
        columns={spec.columns}
        action={spec.action}
        status="列表数据未读取。"
      />
    </section>
  );
}
export function PlatformManagementStatus({ view }: { view?: ManagementView } = {}) {
  const [section, setSection] = useState<ManagementSection>('overview');
  const [, label, service, columns, action] = managementSections.find(
    (item) => item[0] === section,
  )!;
  return (
    <>
      <nav className="tabs" aria-label="平台管理模块">
        {managementSections.map(([id, name]) => (
          <button
            type="button"
            key={id}
            aria-pressed={section === id}
            onClick={() => setSection(id)}
          >
            {name}
          </button>
        ))}
      </nav>
      {view?.(section, setSection) ?? (
        <UnconnectedDirectory
          label={label}
          service={service}
          columns={columns}
          action={action}
          status="当前无法读取数据或办理操作。"
        />
      )}
    </>
  );
}

export function WorkbenchPage<H = unknown, C = unknown>({
  route,
  adminAllowed,
  harness,
  chat,
  connected,
  pending = 0,
  enterprise = false,
  offlineTrial = false,
  onOpen,
  onNavigate,
  onOpenResources,
  homePrefix,
  homeDetail,
  views,
  managementView,
  catalog,
  catalogKind = '全部',
  catalogTools,
  registrationPanel,
  workflowDefinitions,
  slots: providedSlots,
}: {
  route: WorkbenchRoute;
  adminAllowed: boolean;
  harness: H;
  chat: C;
  connected: boolean;
  pending?: number;
  enterprise?: boolean;
  offlineTrial?: boolean;
  onOpen: (page: Nav, task?: TaskTab) => void;
  onNavigate: (route: WorkbenchRoute) => void;
  onOpenResources: (
    kind: '全部' | 'MCP 工具' | 'Skill' | '模型' | '知识库' | '插件' | '代码' | '服务' | '工作流',
  ) => void;
  homePrefix?: ReactNode;
  homeDetail?: ReactNode;
  views?: Partial<Record<DirectoryRoute | 'settings', ReactNode>>;
  managementView?: ManagementView;
  catalog: ResourceCatalog;
  catalogKind?:
    '全部' | 'MCP 工具' | 'Skill' | '模型' | '知识库' | '插件' | '代码' | '服务' | '工作流';
  catalogTools?: ReactNode;
  registrationPanel?: ReactNode;
  workflowDefinitions?: unknown;
  slots?: WorkbenchSlots<H, C>;
}) {
  if (route === 'admin' && !adminAllowed) return null;
  const slots = activeSlots(providedSlots);
  if (isChat(route))
    return (
      slots?.harness?.({
        harness,
        chat,
        enterprise,
        offlineTrial,
        resourceSelection: chatRoutes[route],
        openSettings: () => onNavigate('settings'),
        openResourceSelection: (selection) => onNavigate(chatRoute(selection)),
        closeResourceSelection: () => onNavigate('harness'),
      }) ?? (
        <PartitionView
          state={unconnectedState('本机 Harness 工作台尚未注入，列表数据未读取。')}
          label="智能对话"
        />
      )
    );
  if (route === 'home')
    return (
      <>
        {homePrefix}
        {slots?.home?.({
          open: onOpen,
          pending,
          openHarness: (id) => {
            if (
              id &&
              chat &&
              typeof chat === 'object' &&
              'select' in chat &&
              typeof (chat as { select?: unknown }).select === 'function'
            )
              (chat as { select: (id: string) => void }).select(id);
            onNavigate('harness');
          },
          openResources: onOpenResources,
          chat,
          connected,
        }) ?? <PartitionView state={unconnectedState('工作首页数据未读取。')} label="交办列表" />}
        {homeDetail}
      </>
    );
  if (route === 'admin') return <PlatformManagementStatus view={managementView} />;
  if (route === 'settings') return views?.settings ?? null;
  if (route === 'resources')
    return (
      <>
        {catalogTools}
        {(adminAllowed ? registrationPanel : null) ??
          slots?.resources?.({
            catalog,
            initialKind: catalogKind,
            openHarness: () => onNavigate('harness'),
          }) ?? <PartitionView state={unconnectedState('资源目录未读取。')} label="资源中心" />}
      </>
    );
  if (route === 'workflow')
    return (
      views?.workflow ??
      slots?.workflow?.({ enabled: !offlineTrial }) ?? (
        <PartitionView state={unconnectedState('工作流目录未读取。')} label="流程编排" />
      )
    );
  if (Object.prototype.hasOwnProperty.call(directories, route))
    return (
      views?.[route as DirectoryRoute] ?? (
        <DirectoryPage key={route} page={route as DirectoryRoute} />
      )
    );
  return null;
}
