import { useEffect, useRef, useState } from 'react';
import { Bell, X } from 'lucide-react';
import { localResourceCatalog, useHarness, useHarnessChat } from '../application/controllers';
import type { Nav, TaskTab } from '../domain/model';
import type { ResourceKind } from './catalog';
import { DesktopSettings } from './settings';
import { Inbox, ProjectFixtureWorkspace, Projects } from './home';
import { ManagedResources } from './catalog';
import {
  WorkbenchFrame,
  WorkbenchPage,
  workspaceNavigation,
  type WorkbenchRoute,
  type ManagementView,
} from '../app/Workbench';
import { Admin } from './Admin';
import { WorkflowWorkspace } from './WorkflowStudio';
import { ControlLogin, EmployeeWork, type ControlSession } from './tasks';

declare const __PROJECT_FIXTURE_ENABLED__: boolean;
declare const __OFFLINE_TRIAL__: boolean;

function DevelopmentWorkflowWorkspace({
  session,
  onConnect,
  onResourceCenter,
}: {
  session?: ControlSession;
  onConnect: () => void;
  onResourceCenter: () => void;
}) {
  return (
    <WorkflowWorkspace
      tools={
        !session ? (
          <button type="button" className="secondary" onClick={onConnect}>
            连接开发控制面
          </button>
        ) : ['owner', 'reviewer', 'publisher'].includes(session.actor.Role) ? (
          <button type="button" className="secondary" onClick={onResourceCenter}>
            工作流资源
          </button>
        ) : undefined
      }
      render={
        session
          ? (tab) => (
              <>
                <div className="offline-status">
                  <span className="status-dot" />
                  本机模拟标准流程 · 尚未接入大树工作流引擎
                </div>
                <EmployeeWork session={session} view="workflow" workflowSection={tab} />
              </>
            )
          : undefined
      }
    />
  );
}

export function LocalWorkbenchAdapter() {
  const [page, setPage] = useState<Nav>('home');
  const [session, setSession] = useState<ControlSession>();
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [addResourceRequested, setAddResourceRequested] = useState(false);
  const connectionDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = connectionDialog.current;
    if (!__OFFLINE_TRIAL__ && connectionOpen && !dialog?.open) dialog?.showModal();
    else if (!connectionOpen && dialog?.open) dialog.close();
  }, [connectionOpen]);
  const adminAllowed = Boolean(
    session && ['owner', 'reviewer', 'publisher'].includes(session.actor.Role),
  );
  const changeSession = (next?: ControlSession) => {
    session?.close();
    if (connectionDialog.current?.open) connectionDialog.current.close();
    setSession(next);
    setProjectFixture(false);
    setApproved(false);
    setTask(null);
    setProjectEntry((value) => value + 1);
    setInboxView('workflow');
    setConnectionOpen(false);
    if (next?.actor.Role !== 'owner') setAddResourceRequested(false);
    if (next?.actor.Role === 'owner' && addResourceRequested) setResourceView('managed');
    if (
      page === 'admin' &&
      (!next || !['owner', 'reviewer', 'publisher'].includes(next.actor.Role))
    )
      setPage('home');
  };
  const [task, setTask] = useState<TaskTab | null>(null);
  const [projectEntry, setProjectEntry] = useState(0);
  const [projectFixture, setProjectFixture] = useState(false);
  const [approved, setApproved] = useState(false);
  const [panel, setPanel] = useState<WorkbenchRoute | null>(null);
  const route: WorkbenchRoute = panel ?? page;
  const [resourceKind, setResourceKind] = useState<ResourceKind>('全部');
  const [resourceView, setResourceView] = useState<'available' | 'managed'>('available');
  const [inboxView, setInboxView] = useState<'workflow' | 'release'>('workflow');
  const harness = useHarness();
  const chat = useHarnessChat();
  const enterpriseConnected = harness.status?.chatResources?.enterpriseConnected === true;
  const harnessSurface =
    panel !== null || (page === 'resources' && (!adminAllowed || resourceView === 'available'));
  const environmentLabel = __OFFLINE_TRIAL__
    ? '离线试用'
    : session
      ? `${session.actor.Scope.Environment === 'test' ? '测试' : session.actor.Scope.Environment} · 本机联调（模拟）`
      : '本地未连接';
  const open = (next: Nav, tab?: TaskTab) => {
    if (next === 'admin' && !adminAllowed) {
      if (!session) setConnectionOpen(true);
      return;
    }
    setTask(tab ?? null);
    setPage(next);
    setPanel(null);
    if (next === 'resources') {
      setResourceKind('全部');
      setResourceView(adminAllowed ? 'managed' : 'available');
    }
    if (next === 'projects') {
      setProjectEntry((value) => value + 1);
      setProjectFixture(false);
    }
  };
  const openResources = (kind: ResourceKind) => {
    open('resources');
    setResourceKind(kind);
  };
  const requestResourceConnection = () => {
    setAddResourceRequested(true);
    setConnectionOpen(true);
  };
  const openWorkflowResources = () => openResources('工作流');
  const pending = Number(!approved);
  const openHarness = (id?: string) => {
    if (id) chat.select(id);
    setPanel('harness');
  };
  const navigate = (next: WorkbenchRoute) => {
    if (
      next === 'harness' ||
      next === 'harness-skill' ||
      next === 'harness-mcp' ||
      next === 'harness-plugin' ||
      next === 'settings'
    )
      setPanel(next);
    else open(next);
  };
  const views = {
    settings: __OFFLINE_TRIAL__ ? (
      <section className="card pad stack">
        <strong>离线试用版</strong>
        <p>可浏览工作台与本机示例。不连接企业服务，不调用模型，不保存跨重启对话。</p>
      </section>
    ) : (
      <DesktopSettings
        harness={harness}
        chat={chat}
        connectionLabel={environmentLabel}
        onConnect={() => setConnectionOpen(true)}
      />
    ),
    projects:
      __PROJECT_FIXTURE_ENABLED__ && projectFixture ? (
        <ProjectFixtureWorkspace onExit={() => setProjectFixture(false)} />
      ) : (
        <>
          <div className="workflow-page-tools spread">
            <small className="offline-status">
              <span className="status-dot" />
              本地项目示例 · 尚未接入项目系统
            </small>
            <div className="actions">
              {__PROJECT_FIXTURE_ENABLED__ && (
                <button className="secondary" onClick={() => setProjectFixture(true)}>
                  项目联调
                </button>
              )}
              <button className="secondary" onClick={() => open('workflow')}>
                发起流程
              </button>
            </div>
          </div>
          <Projects
            key={projectEntry}
            task={task}
            setTask={setTask}
            approved={approved}
            approve={() => setApproved(true)}
            harness={harness}
          />
        </>
      ),
    inbox: session ? (
      <>
        {adminAllowed && (
          <div className="tabs" aria-label="待办分类">
            <button
              aria-pressed={inboxView === 'workflow'}
              onClick={() => setInboxView('workflow')}
            >
              流程审批
            </button>
            <button aria-pressed={inboxView === 'release'} onClick={() => setInboxView('release')}>
              发布审批
            </button>
          </div>
        )}
        {adminAllowed && inboxView === 'release' ? (
          <Admin key={`${session.generation}:release`} api={session.api} approvalsOnly />
        ) : (
          <EmployeeWork key={`${session.generation}:inbox`} session={session} view="inbox" />
        )}
      </>
    ) : (
      <>
        <div className="offline-status">
          <span className="status-dot" />
          离线开发数据 · 未同步控制面
        </div>
        <Inbox open={open} approved={approved} />
      </>
    ),
    workflow: __OFFLINE_TRIAL__ ? undefined : (
      <DevelopmentWorkflowWorkspace
        key={session?.generation ?? 'offline'}
        session={session}
        onConnect={() => setConnectionOpen(true)}
        onResourceCenter={openWorkflowResources}
      />
    ),
  };
  const catalog = localResourceCatalog(
    __OFFLINE_TRIAL__
      ? { mode: 'offline' }
      : {
          mode: 'development',
          connected: !!session,
          harness,
          register: !session ? requestResourceConnection : undefined,
        },
  );
  const catalogTools = adminAllowed && (
    <div className="tabs" aria-label="资源目录">
      <button
        aria-pressed={resourceView === 'available'}
        onClick={() => setResourceView('available')}
      >
        可用资源
      </button>
      <button aria-pressed={resourceView === 'managed'} onClick={() => setResourceView('managed')}>
        登记治理
      </button>
    </div>
  );
  const registrationPanel =
    adminAllowed && session && resourceView === 'managed' ? (
      <ManagedResources
        key={`${session.generation}:${resourceKind}`}
        api={session.api}
        owner={session.actor.Role === 'owner'}
        initialKind={resourceKind}
        addOnEntry={addResourceRequested}
        onAddHandled={() => setAddResourceRequested(false)}
        openAdmin={() => open('admin')}
        openHarness={openHarness}
      />
    ) : undefined;
  const managementView: ManagementView = (section, select) => {
    if (!adminAllowed || !session) return undefined;
    if (section === 'skills' || section === 'mcps')
      return (
        <section className="card pad stack">
          <h2>{section === 'skills' ? 'Skill' : 'MCP'} 治理</h2>
          <p>通过资源中心的唯一登记治理入口查看及管理版本。</p>
          <button
            className="secondary"
            onClick={() => openResources(section === 'skills' ? 'Skill' : 'MCP 工具')}
          >
            打开资源中心
          </button>
        </section>
      );
    if (
      section === 'overview' ||
      section === 'bindings' ||
      section === 'approvals' ||
      section === 'operations'
    )
      return (
        <Admin
          key={session.generation}
          api={session.api}
          sectionControl={{
            section,
            onSelect: (next) => select(next === 'governance' ? 'audit' : next),
          }}
        />
      );
    return undefined;
  };
  return (
    <WorkbenchFrame
      route={route}
      adminAllowed={adminAllowed}
      connected={!!session}
      connectionLabel={
        __OFFLINE_TRIAL__ ? '不连接企业服务' : session ? '本机控制面已连接' : '本机控制面未连接'
      }
      connectionTitle={environmentLabel}
      chatActive={!!chat.active}
      onNavigate={navigate}
      headerActions={
        <div className="topbar-actions">
          {!__OFFLINE_TRIAL__ && harnessSurface && (
            <small
              className="runtime-badge"
              title="独立 Harness 环境，不继承办公 Mock 角色；尚未统一企业身份与计量"
            >
              {enterpriseConnected ? 'Harness 独立联调' : 'Harness 本机开发'}
            </small>
          )}
          {__OFFLINE_TRIAL__ ? (
            <span className="runtime-badge">离线试用</span>
          ) : (
            <button
              type="button"
              className={`env connection-status${session ? ' connected' : ''}`}
              title={
                session
                  ? `当前办公身份：${session.actor.ID}；本机模拟数据重启后清空，不调用生产服务。点击管理连接`
                  : '点击连接本地控制面'
              }
              aria-haspopup="dialog"
              onClick={() => setConnectionOpen(true)}
            >
              <span className="status-dot" />
              {environmentLabel}
            </button>
          )}
          <button className="iconbutton" aria-label="查看待办" onClick={() => open('inbox')}>
            <Bell size={18} />
          </button>
        </div>
      }
      overlay={
        <dialog
          ref={connectionDialog}
          className="connection-dialog"
          aria-labelledby="connection-title"
          onCancel={() => {
            setConnectionOpen(false);
            setAddResourceRequested(false);
          }}
          onClose={() => setConnectionOpen(false)}
        >
          {!__OFFLINE_TRIAL__ && connectionOpen && (
            <>
              <header className="spread dialog-header">
                <h2 id="connection-title">本地控制面连接</h2>
                <button
                  type="button"
                  className="iconbutton"
                  aria-label="关闭连接窗口"
                  onClick={() => {
                    setConnectionOpen(false);
                    setAddResourceRequested(false);
                  }}
                >
                  <X size={20} />
                </button>
              </header>
              <ControlLogin session={session} onChange={changeSession} />
            </>
          )}
        </dialog>
      }
    >
      <WorkbenchPage
        route={route}
        adminAllowed={adminAllowed}
        harness={harness}
        chat={chat}
        connected={!!session}
        pending={pending}
        offlineTrial={__OFFLINE_TRIAL__}
        onOpen={open}
        onNavigate={navigate}
        onOpenResources={openResources}
        views={views}
        managementView={managementView}
        catalog={catalog}
        catalogKind={resourceKind}
        catalogTools={catalogTools}
        registrationPanel={registrationPanel}
        homePrefix={
          !session && (
            <div className="offline-status">
              <span className="status-dot" />
              离线开发数据 · 未同步控制面
            </div>
          )
        }
        homeDetail={
          session && (
            <EmployeeWork key={`${session.generation}:home`} session={session} view="home" />
          )
        }
      />
    </WorkbenchFrame>
  );
}
