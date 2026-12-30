import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  createWorkflowDefinitions,
  workflowNativeOperation,
} from '../application/workflowDefinitions';
import type { ManagedCatalogRequest } from '../domain/model';
import { UserRound } from 'lucide-react';
import { enterpriseResourceCatalog, useHarness, useHarnessChat } from '../application/controllers';
import {
  nativeGateway,
  type ManagedIdentity as Identity,
  type ManagedStatus,
  type LoginMethods,
  type ManagedTaskPage as TaskPage,
} from '../data/nativeGateway';
import {
  WorkbenchFrame,
  WorkbenchPage,
  type WorkbenchRoute,
  type NavigationItem,
} from '../app/Workbench';
import { ManagedUsagePanel, SandboxStatusPanel } from './settings';
export { PlatformManagementStatus } from '../app/Workbench';
export type { ManagedStatus };
type LoginNotice =
  { kind: 'info'; message: string } | { kind: 'error'; message: string; loginFailed: boolean };
type Props = {
  navigation: readonly NavigationItem[];
  status?: ManagedStatus;
  statusError?: string;
  notice?: LoginNotice;
  methods?: LoginMethods;
  methodsError?: boolean;
  onRefreshMethods: () => void;
  onPassword: (account: string, password: string) => void;
  connecting: boolean;
  changing: boolean;
  onConnect: () => void;
  onCancel: (attempt: string) => void;
  onDisconnect: (generation: string) => void;
};

function LoginProgress({ status, notice, connecting, changing, onCancel }: Props) {
  const pending = status?.pendingAttempt;
  return (
    <>
      <div className="login-feedback-message" role="status">
        {notice?.kind !== 'error' && (connecting || pending) && (
          <p>
            {status?.canceling
              ? '正在取消本次登录…'
              : status?.active
                ? '正在核验候选账号，旧身份仍保留。'
                : '正在等待身份认证完成…'}
          </p>
        )}
        {notice && (
          <p className={notice.kind === 'error' ? 'login-feedback-error' : undefined}>
            {notice.message}
          </p>
        )}
      </div>
      {pending && !(notice?.kind === 'error' && notice.loginFailed) && (
        <button
          type="button"
          className="secondary"
          disabled={status?.canceling || changing}
          onClick={() => onCancel(pending)}
        >
          取消登录
        </button>
      )}
    </>
  );
}

const taskReadErrors: Record<string, string> = {
  unauthenticated: '会话无法访问任务服务，请重新登录。',
  forbidden: '当前账号没有查看交办的权限。',
  notConnected: '当前运行环境未启用交办接口。',
  dependencyUnavailable: '交办服务的后端依赖尚未就绪。',
  connectionError: '无法连接交办服务。',
  timeout: '交办查询超时，请重试。',
  invalidResponse: '交办服务返回了无法识别的数据。',
  invalidCursor: '分页游标无效，请返回第一页。',
  taskNotFound: '任务不存在或对当前账号不可见。',
  invalidTask: '任务编号无效。',
};
function ManagedTaskList({ generation }: { generation: string }) {
  const [request, setRequest] = useState<{
    cursor?: string;
    taskId?: string;
    returnCursor?: string;
  }>({});
  const [result, setResult] = useState<{ request: typeof request; page: TaskPage }>();
  useEffect(() => {
    let active = true;
    // Defer dispatch so React's development effect replay does not issue two reads.
    queueMicrotask(() => {
      if (!active) return;
      void nativeGateway
        .managedReadTasks(generation, request.cursor ?? null, request.taskId ?? null)
        .then((page) => {
          if (active) setResult({ request, page });
        })
        .catch(() => {
          if (active) setResult({ request, page: { state: 'requestFailed' } });
        });
    });
    return () => {
      active = false;
    };
  }, [generation, request]);
  const page = result?.request === request ? result.page : undefined;
  return (
    <section className="card pad stack" aria-label="交办列表">
      <strong>{request.taskId ? '交办详情' : '交办列表'}</strong>
      {!page ? (
        <p role="status">正在读取当前账号可见的交办…</p>
      ) : page.state === 'ready' && 'artifacts' in page ? (
        <>
          <p>
            {page.id} · {page.status} · {page.stage}
          </p>
          <strong>成果引用</strong>
          {page.artifacts.length ? (
            <ul aria-label="成果引用">
              {page.artifacts.map((ref) => (
                <li key={JSON.stringify([ref.id, ref.version])}>
                  {ref.id} · {ref.version}
                </li>
              ))}
            </ul>
          ) : (
            <p>此任务没有可见成果引用。</p>
          )}
          <small>这里只显示已授权的成果编号和版本，不能打开或下载文件。</small>
        </>
      ) : page.state === 'ready' && 'items' in page ? (
        <>
          {page.items.length ? (
            <ul aria-label="交办任务">
              {page.items.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setRequest({ taskId: row.id, returnCursor: request.cursor })}
                  >
                    {row.id}
                  </button>{' '}
                  · {row.kind} · {row.status} · {row.stage} ·{' '}
                  <time dateTime={row.updatedAt}>{row.updatedAt}</time>
                </li>
              ))}
            </ul>
          ) : (
            <p>当前页没有可见交办。</p>
          )}
          {page.nextCursor && (
            <button
              type="button"
              className="secondary"
              onClick={() => setRequest({ cursor: page.nextCursor! })}
            >
              下一页
            </button>
          )}
        </>
      ) : (
        <p role="alert">
          {taskReadErrors[page.state] ?? '暂时无法读取交办，请重试。'}
          {'httpStatus' in page && page.httpStatus ? `（HTTP ${page.httpStatus}）` : ''}
        </p>
      )}
      <div className="actions">
        <button
          type="button"
          className="secondary"
          disabled={!page}
          onClick={() => setRequest({ ...request })}
        >
          重新读取
        </button>
        {request.taskId && (
          <button
            type="button"
            className="secondary"
            onClick={() => setRequest({ cursor: request.returnCursor })}
          >
            返回列表
          </button>
        )}
        {request.cursor && (
          <button type="button" className="secondary" onClick={() => setRequest({})}>
            返回第一页
          </button>
        )}
      </div>
    </section>
  );
}

export function ManagedWorkspaceContent({
  page,
  active,
  onNavigate,
  onSignOut,
}: {
  page: WorkbenchRoute;
  active: Identity;
  onNavigate: (page: WorkbenchRoute) => void;
  onSignOut: () => void;
}) {
  // 受管工作台只使用原生会话和本次会话的草稿，不连接开发 IPC。
  const harness = useHarness('enterprise');
  const chat = useHarnessChat('enterprise');
  const generation = active.generation;
  const workflowDefinitions = useMemo(
    () =>
      createWorkflowDefinitions((request) =>
        nativeGateway.managedWorkflowDefinition(generation, workflowNativeOperation(request)),
      ),
    [generation],
  );
  const readResources = useCallback(
    (request: ManagedCatalogRequest) => nativeGateway.managedReadResources(generation, request),
    [generation],
  );
  return (
    <WorkbenchPage
      route={page}
      adminAllowed={canShowPlatformManagement(active)}
      harness={harness}
      chat={chat}
      connected
      enterprise
      onOpen={onNavigate}
      onNavigate={onNavigate}
      onOpenResources={() => onNavigate('resources')}
      workflowDefinitions={workflowDefinitions}
      catalog={{
        ...enterpriseResourceCatalog,
        managed: { sessionKey: generation, read: readResources },
      }}
      homeDetail={
        <>
          <ManagedTaskList generation={active.generation} />
          <section className="card pad stack" aria-label="成果">
            <strong>成果</strong>
            <p>在交办详情中查看已授权的成果引用。当前不支持打开或下载成果文件。</p>
          </section>
        </>
      }
      views={{
        settings: (
          <>
            <section className="card pad stack" aria-label="企业账号与环境">
              <h2>企业账号与环境</h2>
              <p>员工：{active.displayName || active.employee}</p>
              <p>
                租户：{active.tenant} · 环境：{active.environment}
              </p>
              <p>配置：{active.profile}</p>
              <button type="button" className="secondary" onClick={onSignOut}>
                退出登录
              </button>
            </section>
            <section className="card pad stack" aria-label="运行诊断">
              <h2>运行诊断</h2>
              <dl className="diagnostics">
                <div>
                  <dt>身份服务</dt>
                  <dd>已核验</dd>
                </div>
                <div>
                  <dt>模型目录</dt>
                  <dd>未接入</dd>
                </div>
                <div>
                  <dt>受管模型网关委托与短期凭据</dt>
                  <dd>未接入，拒绝发送且不直连模型厂商</dd>
                </div>
                <div>
                  <dt>对话执行服务</dt>
                  <dd>未接入</dd>
                </div>
                <div>
                  <dt>会话存储</dt>
                  <dd>当前登录期间的内存草稿，不保存到本机历史</dd>
                </div>
              </dl>
              <button type="button" className="secondary" onClick={() => onNavigate('harness')}>
                返回智能对话
              </button>
            </section>
            <ManagedUsagePanel generation={generation} employeeId={active.employee} />
            <SandboxStatusPanel generation={generation} />
          </>
        ),
      }}
    />
  );
}

export function canShowPlatformManagement(active: Identity): boolean {
  return (
    !active.permissionIssue &&
    active.adminNavigation === true &&
    active.expiresAtMs !== null &&
    active.expiresAtMs > Date.now()
  );
}

// Navigation does not authorize a business read or write.
function EnterpriseWorkbenchAdapter({ active, ...props }: Props & { active: Identity }) {
  const [selectedPage, setPage] = useState<WorkbenchRoute>('home');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const refreshPermissions = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(false);
    try {
      // 原生会话是唯一状态源，已有的 managed_status 轮询负责同步最新投影。
      await nativeGateway.managedRefreshPermissions(active.generation);
    } catch {
      setRefreshError(true);
    } finally {
      setRefreshing(false);
    }
  };
  const permissionMessage =
    active.permissionIssue === 'denied'
      ? '当前账号被拒绝访问，请联系管理员。'
      : active.permissionIssue === 'policyUnavailable'
        ? '已登录，权限暂不可用'
        : '已登录，暂时无法核验权限';
  const showManagement = canShowPlatformManagement(active);
  const page = selectedPage === 'admin' && !showManagement ? 'home' : selectedPage;
  const busy = props.connecting || Boolean(props.status?.pendingAttempt) || props.changing;
  const name =
    active.displayName && active.displayName !== active.employee
      ? `${active.displayName}（${active.employee}）`
      : active.employee;
  const hasPolicySnapshot =
    Boolean(active.policyRevision) && typeof active.capabilityCount === 'number';
  return (
    <WorkbenchFrame
      route={active.permissionIssue ? 'home' : page}
      navigation={active.permissionIssue ? [] : props.navigation}
      adminAllowed={showManagement}
      connected
      connectionLabel="企业身份已核验"
      onNavigate={setPage}
      headerActions={
        <details className="managed-account">
          <summary className="secondary">
            <UserRound size={16} />
            <span>{name}</span>
          </summary>
          <section className="card pad stack managed-account-panel" aria-label="企业账号">
            <strong>当前企业身份</strong>
            <p>
              员工：{name} · 租户：{active.tenant}
            </p>
            <p>
              环境：{active.environment} · 配置：{active.profile}
            </p>
            <p>
              身份有效期：
              {active.expiresAtMs !== null
                ? new Date(active.expiresAtMs).toLocaleString()
                : '不可用'}
            </p>
            {active.permissionIssue ? (
              <p>{permissionMessage}</p>
            ) : hasPolicySnapshot ? (
              <p>
                已读取权限快照：{active.capabilityCount} 项能力 · 修订 {active.policyRevision}
              </p>
            ) : (
              <p>身份已核验，当前服务未提供权限快照。</p>
            )}
            {!active.permissionIssue && (
              <button
                type="button"
                className="secondary"
                disabled={busy || refreshing}
                onClick={refreshPermissions}
              >
                刷新权限
              </button>
            )}
            <div className="actions">
              <button type="button" className="primary" disabled={busy} onClick={props.onConnect}>
                切换账号
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => props.onDisconnect(active.generation)}
              >
                退出登录
              </button>
            </div>
            <small>仅退出当前设备，不会注销服务端或系统浏览器会话。</small>
          </section>
        </details>
      }
    >
      {(props.connecting || props.status?.pendingAttempt || props.notice) && (
        <section className="card pad stack">
          <LoginProgress {...props} />
        </section>
      )}
      {refreshError && <p role="alert">权限刷新未完成，请稍后重试。</p>}
      {active.permissionIssue ? (
        <section className="card pad stack" aria-label="权限状态">
          <strong role="alert">{permissionMessage}</strong>
          <p>已暂停业务读取和提交。恢复后请重新确认操作。</p>
          <button
            type="button"
            className="secondary"
            disabled={busy || refreshing}
            onClick={refreshPermissions}
          >
            {refreshing ? '正在核验权限…' : '重试权限核验'}
          </button>
        </section>
      ) : (
        <ManagedWorkspaceContent
          page={page}
          active={active}
          onNavigate={setPage}
          onSignOut={() => props.onDisconnect(active.generation)}
        />
      )}
    </WorkbenchFrame>
  );
}

function LoginBrandPanel() {
  return (
    <section className="login-brand" aria-label="大树工作台介绍">
      <div className="login-orbit" aria-hidden="true">
        <svg className="login-orbit-grid" viewBox="0 0 320 320" focusable="false">
          <path d="M0 160h320M160 0v320M47 47l226 226M273 47L47 273" />
          <circle cx="160" cy="160" r="145" strokeDasharray="1 6" />
          <circle cx="160" cy="160" r="121" />
          <circle cx="160" cy="160" r="94" strokeDasharray="3 8" />
          <circle cx="160" cy="160" r="61" />
          <path className="login-orbit-core" d="M160 142l18 18-18 18-18-18Z" />
        </svg>
        <svg className="login-orbit-rotor" viewBox="0 0 320 320" focusable="false">
          <path d="M160 39a121 121 0 0 1 75 26" />
          <circle cx="160" cy="39" r="3.5" />
          <circle cx="160" cy="254" r="2.5" />
        </svg>
      </div>
      <div className="login-brand-inner">
        <div className="login-brand-mark">
          <img src="/dashu-mark.svg" width={38} height={38} alt="" />
        </div>
        <p className="login-eyebrow">DASHU · ENTERPRISE AI</p>
        <h1>
          让每一次协作，
          <br />
          <em>都更有把握。</em>
        </h1>
        <p className="login-lead">
          从可信身份到可追溯成果，把企业里的知识、任务与智能能力，收进一个清晰的工作台。
        </p>
        <div className="login-principles" aria-label="产品理念">
          <div>
            <span className="login-principle-dot" />
            <strong>可信</strong>
            <small>身份与权限先核验</small>
          </div>
          <div>
            <span className="login-principle-dot" />
            <strong>协同</strong>
            <small>人和智能能力一起工作</small>
          </div>
          <div>
            <span className="login-principle-dot" />
            <strong>可追溯</strong>
            <small>每次交办都有结果回路</small>
          </div>
        </div>
        <small className="login-brand-foot">面向企业团队的 AI 工作空间</small>
      </div>
    </section>
  );
}

function LoginCard(props: Props & { configured: boolean; busy: boolean; onBack?: () => void }) {
  const { status, statusError, configured, busy, methods, methodsError, onConnect, onPassword } =
    props;
  const account = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !methods?.password || !account.current || !secret.current) return;
    const name = account.current.value.trim(),
      password = secret.current.value;
    secret.current.value = '';
    if (name && password) onPassword(name, password);
  };
  return (
    <section className="login-card card" aria-label="企业身份">
      <div className="login-card-head">
        <span className="login-card-kicker">欢迎回来</span>
        <h2>{props.onBack ? '切换登录账号' : '登录大树工作台'}</h2>
        <p>验证身份，进入你的工作空间</p>
      </div>
      {statusError ? (
        <p className="login-error" role="alert">
          {statusError}
        </p>
      ) : !status ? (
        <p role="status">正在检查企业登录配置…</p>
      ) : status.availability === 'unconfigured' ? (
        <p className="login-error">尚未配置企业登录，请联系管理员。</p>
      ) : status.availability === 'invalid' ? (
        <p className="login-error" role="alert">
          企业登录配置无效，暂时无法登录。
        </p>
      ) : null}
      {configured && methods?.password && (
        <form className="login-password-form" onSubmit={submit} aria-label="平台账号登录">
          <strong>平台账号</strong>
          <label>
            账号
            <input
              ref={account}
              type="text"
              autoComplete="username"
              maxLength={128}
              required
              disabled={busy}
            />
          </label>
          <label>
            密码
            <input
              ref={secret}
              type="password"
              autoComplete="current-password"
              maxLength={1024}
              required
              disabled={busy}
            />
          </label>
          <button type="submit" className="primary login-submit" disabled={busy}>
            登录<span aria-hidden="true">→</span>
          </button>
        </form>
      )}
      {configured && methods?.browser && (
        <>
          <button
            type="button"
            className={methods.password ? 'secondary login-submit' : 'primary login-submit'}
            disabled={busy}
            onClick={onConnect}
          >
            继续登录<span aria-hidden="true">→</span>
          </button>
          <div className="login-safe-note">
            <span className="login-safe-icon" aria-hidden="true">
              ✓
            </span>
            <span>登录将打开系统浏览器；完成认证后自动回到客户端。</span>
          </div>
        </>
      )}
      {configured && methodsError && (
        <p className="login-error" role="alert">
          暂时无法确认可用的登录方式。
        </p>
      )}
      {configured && !methods && !methodsError && <p role="status">正在检查可用的登录方式…</p>}
      {configured && methods && !methods.password && !methods.browser && (
        <p role="status">当前没有已启用的登录方式，请联系管理员。</p>
      )}
      {configured && (methodsError || (methods && !methods.password && !methods.browser)) && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={props.onRefreshMethods}
        >
          重新检查登录方式
        </button>
      )}
      <div className="login-feedback">
        <LoginProgress {...props} />
      </div>
      {props.onBack && (
        <button type="button" className="secondary" disabled={busy} onClick={props.onBack}>
          返回当前工作台
        </button>
      )}
    </section>
  );
}

export function ManagedLoginView(props: Props) {
  const { status, statusError } = props;
  const configured = status?.availability === 'configured' && !statusError;
  const active = configured ? status?.active : null;
  const [switching, setSwitching] = useState<string>();
  const showSwitch = Boolean(active && active.generation === switching);
  if (active && !showSwitch)
    return (
      <EnterpriseWorkbenchAdapter
        key={active.generation}
        {...props}
        active={active}
        onConnect={() => {
          setSwitching(active.generation);
          props.onRefreshMethods();
        }}
      />
    );
  const busy = props.connecting || Boolean(status?.pendingAttempt) || props.changing;
  return (
    <div className="login-screen">
      <LoginBrandPanel />
      <main className="login-main">
        <header className="login-topbar">
          <span>大树工作台</span>
          <span className="runtime-badge">企业登录</span>
        </header>
        <div className="login-card-wrap">
          <LoginCard
            {...props}
            configured={configured}
            busy={busy}
            onBack={showSwitch ? () => setSwitching(undefined) : undefined}
          />
        </div>
        <small className="login-main-foot">企业级 AI 工作空间 · 安全连接 · 权限可控</small>
      </main>
    </div>
  );
}

export function ManagedLogin({ navigation }: { navigation: readonly NavigationItem[] }) {
  const [status, setStatus] = useState<ManagedStatus>();
  const [statusError, setStatusError] = useState<string>();
  const [notice, setNotice] = useState<LoginNotice>();
  const [connecting, setConnecting] = useState(false);
  const [changing, setChanging] = useState(false);
  const [methods, setMethods] = useState<LoginMethods>();
  const [methodsError, setMethodsError] = useState(false);
  const [discoveryRun, setDiscoveryRun] = useState(0);
  const mounted = useRef(false);
  const loginInFlight = useRef(false);
  const availability = status?.availability;
  useEffect(() => {
    let stopped = false;
    setMethods(undefined);
    setMethodsError(false);
    if (availability === 'configured')
      void nativeGateway
        .managedLoginMethods()
        .then((value) => {
          if (!stopped)
            setMethods({ password: value?.password === true, browser: value?.browser === true });
        })
        .catch(() => {
          if (!stopped) setMethodsError(true);
        });
    return () => {
      stopped = true;
    };
  }, [availability, discoveryRun]);
  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    // Sequential snapshots avoid a late poll overriding a newer poll. Only
    // the native controller decides which generation is active.
    const refresh = async () => {
      try {
        const next = await nativeGateway.managedStatus();
        if (!stopped) {
          setStatus(next);
          setStatusError(undefined);
        }
      } catch {
        if (!stopped) {
          setStatus(undefined);
          setStatusError('无法读取桌面登录状态。请使用支持企业登录的桌面版本。');
        }
      } finally {
        if (!stopped) timer = setTimeout(refresh, 500);
      }
    };
    void refresh();
    return () => {
      stopped = true;
      mounted.current = false;
      clearTimeout(timer);
    };
  }, []);
  const run = async (
    command:
      'managed_connect' | 'managed_connect_password' | 'managed_cancel' | 'managed_disconnect',
    args?: Record<string, string>,
  ) => {
    const login = command === 'managed_connect' || command === 'managed_connect_password';
    if (login && loginInFlight.current) return;
    if (login) loginInFlight.current = true;
    const setBusy = login ? setConnecting : setChanging;
    setBusy(true);
    setNotice(undefined);
    try {
      if (command === 'managed_connect') await nativeGateway.managedConnect();
      else if (command === 'managed_connect_password')
        await nativeGateway.managedConnectPassword(args?.account ?? '', args?.password ?? '');
      else if (command === 'managed_cancel') await nativeGateway.managedCancel(args?.attempt ?? '');
      else await nativeGateway.managedDisconnect(args?.generation ?? '');
      const message =
        command === 'managed_cancel'
          ? '已请求取消，请等待原生登录结束。'
          : command === 'managed_disconnect'
            ? '已退出登录。'
            : undefined;
      if (mounted.current && message) setNotice({ kind: 'info', message });
    } catch (error) {
      if (mounted.current)
        setNotice({
          kind: 'error',
          loginFailed: login,
          message: typeof error === 'string' ? error : '原生操作失败，请检查登录状态。',
        });
    } finally {
      if (login) loginInFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <ManagedLoginView
      navigation={navigation}
      status={status}
      statusError={statusError}
      notice={notice}
      connecting={connecting}
      changing={changing}
      methods={methods}
      methodsError={methodsError}
      onRefreshMethods={() => setDiscoveryRun((n) => n + 1)}
      onPassword={(account, password) =>
        void run('managed_connect_password', { account, password })
      }
      onConnect={() => void run('managed_connect')}
      onCancel={(attempt) => void run('managed_cancel', { attempt })}
      onDisconnect={(generation) => void run('managed_disconnect', { generation })}
    />
  );
}
