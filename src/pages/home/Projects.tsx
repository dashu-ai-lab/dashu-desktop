import {
  Activity,
  ArrowRight,
  Boxes,
  Check,
  ClipboardCheck,
  FileText,
  GitBranch,
  Layers3,
  Plus,
  Rocket,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  connectProjectFixture,
  controlApi,
  PROJECT_SEARCH_MAX,
  UnknownMutationError,
  type ProjectFixtureSession,
  type ProjectPage,
} from '../../data/controlApi';
import type { Nav, TaskTab } from '../../domain/model';
import type { useHarness } from '../../application/controllers';

type Open = (page: Nav, task?: TaskTab) => void;

const tabs: { id: TaskTab; label: string }[] = [
  { id: 'impact', label: '影响分析' },
  { id: 'spec', label: '技术方案' },
  { id: 'verify', label: '开发验证' },
];
const services = {
  order: {
    name: '订单服务',
    team: '交易平台组',
    repos: ['order-service · 主应用', 'order-contracts · 接口契约'],
    env: '订单测试环境 · 专用验证目标',
    pipeline: '订单 CI：构建 / 部署测试 / 接口验证',
  },
  coupon: {
    name: '优惠券服务',
    team: '营销平台组',
    repos: ['coupon-service · 主应用', 'coupon-events · 退券事件'],
    env: '优惠券联调环境',
    pipeline: '优惠券 CI：构建 / 幂等回归',
  },
  payment: { name: '支付服务', team: '支付平台组' },
  cart: { name: '购物车服务', team: '交易平台组' },
  checkout: { name: '结算服务', team: '交易平台组' },
  inventory: {
    name: '库存中心',
    team: '商品平台组',
    repos: ['inventory-service · 主应用', 'inventory-events · 事件契约'],
    env: '库存联调环境 · 独立数据集',
    pipeline: '库存 CI：契约检查 / 部署联调 / 一致性验证',
  },
  fulfillment: { name: '履约服务', team: '履约平台组' },
  risk: { name: '风控服务', team: '风险平台组' },
  notify: { name: '消息通知服务', team: '基础平台组' },
  member: { name: '会员服务', team: '用户平台组' },
  event: { name: '交易事件服务', team: '交易平台组' },
  ledger: { name: '对账服务', team: '财务平台组' },
  warehouse: {
    name: '仓储协同服务',
    team: '供应链组',
    repos: ['warehouse-sync · 仓储同步'],
    env: '仓储联调环境',
    pipeline: '仓储 CI：同步回归验证',
  },
  knowledge: {
    name: '研发知识平台',
    team: '工程效能组',
    repos: ['engineering-knowledge · 文档来源'],
    env: '知识解析测试环境',
    pipeline: '知识索引：文档解析 / 增量构建',
  },
  access: {
    name: '知识访问服务',
    team: '工程效能组',
    repos: ['knowledge-access · 检索授权服务'],
    env: '检索授权测试环境',
    pipeline: '知识访问 CI：文档权限回归',
  },
} satisfies Record<
  string,
  { name: string; team: string; repos?: string[]; env?: string; pipeline?: string }
>;
type ServiceId = keyof typeof services;
type Relation = '主责' | '上游' | '下游' | '协作' | '待确认';
type ServiceLink = readonly [ServiceId, Relation];
const projects = [
  {
    id: 'order',
    name: '交易体验升级',
    team: '交易平台组',
    status: '进行中',
    links: [
      ['order', '主责'],
      ['cart', '上游'],
      ['checkout', '上游'],
      ['coupon', '下游'],
      ['notify', '下游'],
      ['fulfillment', '下游'],
      ['payment', '协作'],
      ['inventory', '协作'],
      ['risk', '协作'],
      ['member', '协作'],
      ['event', '协作'],
      ['ledger', '待确认'],
    ],
    task: '订单取消后退券',
    taskRef: 'REQ-0241 · 技术方案 v3',
  },
  {
    id: 'stock',
    name: '库存协同改造',
    team: '商品平台组',
    status: '进行中',
    links: [
      ['inventory', '主责'],
      ['order', '上游'],
      ['warehouse', '下游'],
      ['fulfillment', '协作'],
    ],
    task: '库存预占超时释放',
    taskRef: 'REQ-0318 · 待需求确认',
  },
  {
    id: 'knowledge',
    name: '研发知识治理',
    team: '工程效能组',
    status: '规划中',
    links: [
      ['knowledge', '主责'],
      ['access', '下游'],
    ],
    task: '检查政策文档的检索权限',
    taskRef: 'REQ-0426 · 待排期',
  },
] as const satisfies ReadonlyArray<{
  id: string;
  name: string;
  team: string;
  status: string;
  links: readonly ServiceLink[];
  task: string;
  taskRef: string;
}>;
type ProjectId = (typeof projects)[number]['id'];

type ProjectLoad<T> =
  { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; message: string };
function ProjectRead<T>({
  load,
  children,
}: {
  load: (signal: AbortSignal) => Promise<T>;
  children: (value: T) => ReactNode;
}) {
  const [state, setState] = useState<ProjectLoad<T>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return load(signal);
      })
      .then((value) => {
        if (!signal.aborted) setState({ status: 'ready', value });
      })
      .catch((error) => {
        if (!signal.aborted)
          setState({
            status: 'error',
            message: error instanceof Error ? error.message : '项目数据读取失败。',
          });
      });
    return () => controller.abort();
  }, [load, attempt]);
  if (state.status === 'loading') return <p role="status">正在读取联调数据…</p>;
  if (state.status === 'error')
    return (
      <div className="error" role="alert">
        {state.message}{' '}
        <button
          type="button"
          className="secondary"
          onClick={() => {
            setState({ status: 'loading' });
            setAttempt((v) => v + 1);
          }}
        >
          重试
        </button>
      </div>
    );
  return <>{children(state.value)}</>;
}

type ProjectPageLoader<T> = (
  cursor: string | undefined,
  signal: AbortSignal,
) => Promise<ProjectPage<T>>;
function ProjectPages<T>({
  load,
  empty,
  children,
}: {
  load: ProjectPageLoader<T>;
  empty: string;
  children: (items: T[]) => ReactNode;
}) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const index = cursors.length - 1;
  const cursor = cursors[index];
  const read = useCallback((signal: AbortSignal) => load(cursor, signal), [cursor, load]);
  return (
    <>
      {index > 0 && (
        <div className="actions">
          <button type="button" className="secondary" onClick={() => setCursors([undefined])}>
            返回第一页
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            上一页
          </button>
        </div>
      )}
      <ProjectRead key={JSON.stringify([index, cursor])} load={read}>
        {(page) => {
          const next = page.nextCursor;
          const repeated = next !== null && cursors.includes(next);
          return (
            <>
              {page.items.length ? (
                children(page.items)
              ) : (
                <p>{index === 0 && next === null ? empty : '本页没有可显示的记录。'}</p>
              )}
              {repeated && (
                <p className="error" role="alert">
                  分页游标重复，请返回第一页核对。
                </p>
              )}
              {(next !== null || index > 0) && (
                <div className="actions">
                  <small>第 {index + 1} 页</small>
                  <button
                    type="button"
                    className="secondary"
                    disabled={next === null || repeated}
                    onClick={() => {
                      if (next !== null && !repeated) setCursors([...cursors, next]);
                    }}
                  >
                    下一页
                  </button>
                </div>
              )}
            </>
          );
        }}
      </ProjectRead>
    </>
  );
}

function ProjectTaskDetail({
  session,
  projectId,
  taskId,
  onBack,
}: {
  session: ProjectFixtureSession;
  projectId: string;
  taskId: string;
  onBack: () => void;
}) {
  const [revision, refresh] = useState(0);
  const task = useCallback(
    (signal: AbortSignal) => session.task(projectId, taskId, signal),
    [session, projectId, taskId],
  );
  const events = useCallback(
    (cursor: string | undefined, signal: AbortSignal) =>
      session.taskEvents(taskId, { cursor, signal }),
    [session, taskId],
  );
  return (
    <section className="stack" aria-label="项目任务详情">
      <div className="actions">
        <button type="button" className="secondary" onClick={onBack}>
          返回项目任务
        </button>
        <button type="button" className="secondary" onClick={() => refresh((value) => value + 1)}>
          刷新任务
        </button>
      </div>
      <ProjectRead key={revision} load={task}>
        {(item) => (
          <>
            <section className="card pad stack">
              <strong>{item.stage}</strong>
              <small>
                任务：{item.id} · 状态：{item.status}
              </small>
              <small>
                计划执行位置：{item.executionMode === 'LOCAL' ? '本机' : '后台'}（仅展示联调记录）
              </small>
              <small>
                操作编号：{item.operationID} · 更新：{new Date(item.updatedAt).toLocaleString()}
              </small>
            </section>
            <strong>任务事件</strong>
            <ProjectPages load={events} empty="暂无任务事件。">
              {(items) => (
                <ol className="stack">
                  {items.map((event) => (
                    <li className="row card" key={event.id}>
                      <span className="rowtext">
                        <strong>{event.summary || event.type}</strong>
                        <small>
                          #{event.sequence} · {event.type} ·{' '}
                          {new Date(event.occurredAt).toLocaleString()}
                        </small>
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </ProjectPages>
          </>
        )}
      </ProjectRead>
    </section>
  );
}

function ProjectFixtureDetail({
  session,
  id,
  onBack,
}: {
  session: ProjectFixtureSession;
  id: string;
  onBack: () => void;
}) {
  const [tab, setTab] = useState<'tasks' | 'services'>('tasks');
  const [taskId, setTaskId] = useState<string>();
  const project = useCallback((signal: AbortSignal) => session.project(id, signal), [session, id]);
  const tasks = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => session.tasks(id, { cursor, signal }),
    [session, id],
  );
  const services = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => session.services(id, { cursor, signal }),
    [session, id],
  );
  return (
    <div className="stack">
      <div className="actions">
        <button className="secondary" onClick={onBack}>
          返回项目列表
        </button>
      </div>
      <ProjectRead load={project}>
        {(item) => (
          <>
            <section className="card pad">
              <strong>{item.name}</strong>
              <p>{item.description || '暂无项目说明。'}</p>
              <small>{item.id}</small>
            </section>
            <div hidden={taskId !== undefined}>
              <div className="stack">
                <div className="tabs" aria-label="项目视图">
                  <button aria-pressed={tab === 'tasks'} onClick={() => setTab('tasks')}>
                    项目任务
                  </button>
                  <button aria-pressed={tab === 'services'} onClick={() => setTab('services')}>
                    关联服务
                  </button>
                </div>
                {tab === 'tasks' ? (
                  <ProjectPages key="tasks" load={tasks} empty="当前项目暂无可见任务。">
                    {(items) => (
                      <div className="stack">
                        {items.map((item) => (
                          <button
                            type="button"
                            className="row card"
                            key={item.id}
                            onClick={() => setTaskId(item.id)}
                          >
                            <span className="rowtext">
                              <strong>{item.stage}</strong>
                              <small>{item.id}</small>
                            </span>
                            <span className="pill">{item.status}</span>
                            <ArrowRight size={16} />
                          </button>
                        ))}
                      </div>
                    )}
                  </ProjectPages>
                ) : (
                  <ProjectPages key="services" load={services} empty="当前项目暂无可见关联服务。">
                    {(items) => (
                      <div className="stack">
                        {items.map((item) => (
                          <div className="row card" key={item.id}>
                            <span className="rowtext">
                              <strong>{item.name}</strong>
                              <small>{item.description || item.id}</small>
                            </span>
                            <span className="pill">{item.status}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </ProjectPages>
                )}
              </div>
            </div>
            {taskId && (
              <ProjectTaskDetail
                key={taskId}
                session={session}
                projectId={id}
                taskId={taskId}
                onBack={() => setTaskId(undefined)}
              />
            )}
          </>
        )}
      </ProjectRead>
    </div>
  );
}

export function ProjectFixtureWorkspace({ onExit }: { onExit: () => void }) {
  const [session, setSession] = useState<ProjectFixtureSession>();
  const [projectId, setProjectId] = useState<string>();
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState({ query: '', version: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const connecting = useRef<AbortController | null>(null);
  useEffect(() => () => connecting.current?.abort(), []);
  const loadProjects = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => {
      if (!session) throw new Error('项目联调尚未连接。');
      return session.projects({ cursor, signal, query: search.query });
    },
    [session, search],
  );
  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSearch((previous) => ({ query: query.trim(), version: previous.version + 1 }));
  }
  function clearSearch() {
    setQuery('');
    setSearch((previous) => ({ query: '', version: previous.version + 1 }));
  }
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget,
      token = String(new FormData(form).get('token') ?? '').trim();
    if (!token || connecting.current) return;
    const controller = new AbortController();
    connecting.current = controller;
    form.reset();
    setBusy(true);
    setError('');
    try {
      const next = await connectProjectFixture(token, controller.signal);
      if (!controller.signal.aborted) setSession(next);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : '项目联调连接失败。');
    } finally {
      connecting.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  function disconnect() {
    setSession(undefined);
    setProjectId(undefined);
    clearSearch();
    setError('');
  }
  return (
    <div className="stack">
      <div className="workflow-page-tools spread">
        <small className="offline-status">
          <span className="status-dot" />
          隔离项目联调 · 模拟数据 · 只读
        </small>
        <div className="actions">
          {session && (
            <button className="secondary" onClick={disconnect}>
              断开
            </button>
          )}
          <button className="secondary" onClick={onExit}>
            返回本地示例
          </button>
        </div>
      </div>
      {!session ? (
        <section className="card pad stack">
          <strong>连接项目联调服务</strong>
          <p>使用独立联调令牌，不沿用办公控制面或智能对话身份。离开项目页面即断开。</p>
          <form className="form connection-form" onSubmit={connect}>
            <label>
              项目联调令牌
              <input name="token" type="password" autoComplete="off" required disabled={busy} />
            </label>
            <div className="actions">
              <button className="primary" type="submit" disabled={busy}>
                {busy ? '正在验证…' : '连接项目联调'}
              </button>
            </div>
          </form>
          {error && (
            <div role="alert" className="error">
              {error}
            </div>
          )}
        </section>
      ) : (
        <>
          <small>当前联调身份：{session.employee}</small>
          {projectId ? (
            <ProjectFixtureDetail
              key={projectId}
              session={session}
              id={projectId}
              onBack={() => setProjectId(undefined)}
            />
          ) : (
            <>
              <form
                className="filters"
                role="search"
                aria-label="搜索联调项目"
                onSubmit={submitSearch}
              >
                <input
                  type="search"
                  aria-label="项目名称或说明"
                  placeholder="按项目名称或说明搜索"
                  value={query}
                  maxLength={PROJECT_SEARCH_MAX}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <button type="submit" className="secondary">
                  搜索
                </button>
                {(query || search.query) && (
                  <button type="button" className="subtle" onClick={clearSearch}>
                    清除
                  </button>
                )}
              </form>
              {search.query && <small>当前搜索：{search.query}</small>}
              <ProjectPages
                key={search.version}
                load={loadProjects}
                empty={search.query ? '没有匹配的联调项目。' : '当前身份暂无可见项目。'}
              >
                {(items) => (
                  <div className="stack">
                    {items.map((item) => (
                      <button
                        className="row card"
                        key={item.id}
                        onClick={() => setProjectId(item.id)}
                      >
                        <span className="rowtext">
                          <strong>{item.name}</strong>
                          <small>{item.description || item.id}</small>
                        </span>
                        <ArrowRight size={16} />
                      </button>
                    ))}
                  </div>
                )}
              </ProjectPages>
            </>
          )}
        </>
      )}
    </div>
  );
}
export function Projects({
  task,
  setTask,
  approved,
  approve,
  harness,
}: {
  task: TaskTab | null;
  setTask: (tab: TaskTab | null) => void;
  approved: boolean;
  approve: () => void;
  harness: ReturnType<typeof useHarness>;
}) {
  const [catalog, setCatalog] = useState<'repos' | 'pipeline'>('repos');
  const [evidence, setEvidence] = useState(false);
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [projectQuery, setProjectQuery] = useState('');
  const [serviceId, setServiceId] = useState<ServiceId | null>(null);
  const [serviceQuery, setServiceQuery] = useState('');
  const [relation, setRelation] = useState<Relation | '全部'>('全部');
  const [projectView, setProjectView] = useState<'tasks' | 'services'>('tasks');
  const project = projects.find((p) => p.id === projectId);
  const links: readonly ServiceLink[] = project?.links ?? [];
  const primary = links.find(([, role]) => role === '主责');
  const serviceLink = links.find(([id]) => id === serviceId);
  const service:
    { name: string; team: string; repos?: string[]; env?: string; pipeline?: string } | undefined =
    serviceLink ? services[serviceLink[0]] : undefined;
  const visibleLinks = links.filter(
    ([id, role]) =>
      (relation === '全部' || role === relation) &&
      `${services[id].name} ${services[id].team} ${id}`
        .toLowerCase()
        .includes(serviceQuery.trim().toLowerCase()),
  );
  const matches = projects.filter((p) =>
    `${p.name} ${p.team} ${p.links.map(([id]) => services[id].name).join(' ')}`.includes(
      projectQuery.trim(),
    ),
  );
  if (!task && !project)
    return (
      <>
        <div className="filters page-tools">
          <input
            type="search"
            aria-label="搜索项目"
            placeholder="搜索项目、系统或负责人团队"
            value={projectQuery}
            onChange={(e) => setProjectQuery(e.target.value)}
          />
          <span className="pill">
            {matches.length} / {projects.length} 个项目
          </span>
        </div>
        <div className="stack">
          {matches.map((p) => (
            <button
              key={p.id}
              className="row card"
              onClick={() => {
                setProjectId(p.id);
                setProjectView('tasks');
                setServiceId(null);
                setRelation('全部');
                setServiceQuery('');
                setEvidence(false);
              }}
            >
              <span className="rowtext">
                <strong>{p.name}</strong>
                <small>
                  {p.team} · {p.links.length} 个关联服务
                </small>
              </span>
              <span className="pill">{p.status}</span>
              <ArrowRight size={16} />
            </button>
          ))}
        </div>
        {!matches.length && <div className="card pad">没有匹配项目，试试其他关键词。</div>}
      </>
    );
  if (!task && project)
    return (
      <>
        <button
          className="subtle"
          onClick={() => (service ? setServiceId(null) : setProjectId(null))}
        >
          {service ? '返回关联服务' : '返回项目列表'}
        </button>
        <header className="pagehead">
          <div className="eyebrow">{service ? project.name : 'PROJECTS'}</div>
          <h1>{service?.name ?? project.name}</h1>
          <p>
            {service
              ? `${serviceLink?.[1]}服务 · ${service.team}`
              : `${project.team} · ${primary ? `主责服务：${services[primary[0]].name} · ` : ''}${links.length} 个关联服务`}
          </p>
        </header>
        {service ? (
          <section className="card pad">
            <div className="tabs" aria-label="服务资料">
              <button aria-pressed={catalog === 'repos'} onClick={() => setCatalog('repos')}>
                关联仓库
              </button>
              <button aria-pressed={catalog === 'pipeline'} onClick={() => setCatalog('pipeline')}>
                环境与流水线
              </button>
            </div>
            {catalog === 'repos' ? (
              service.repos?.length ? (
                <div className="stack compact">
                  {service.repos.map((repo) => (
                    <div key={repo}>
                      <GitBranch size={16} /> {repo}
                    </div>
                  ))}
                </div>
              ) : (
                <p>该服务的仓库尚未配置。</p>
              )
            ) : (
              <div className="stack compact">
                <div>
                  <Activity size={16} /> {service.env ?? '环境尚未配置'}
                </div>
                <div>
                  <Rocket size={16} /> {service.pipeline ?? '流水线尚未配置'}
                </div>
              </div>
            )}
          </section>
        ) : (
          <>
            <div className="tabs" aria-label="项目视图">
              <button
                aria-pressed={projectView === 'tasks'}
                onClick={() => setProjectView('tasks')}
              >
                项目任务
              </button>
              <button
                aria-pressed={projectView === 'services'}
                onClick={() => setProjectView('services')}
              >
                关联服务（{links.length}）
              </button>
            </div>
            {projectView === 'tasks' ? (
              <>
                {project.id === 'order' ? (
                  <button className="row card" onClick={() => setTask('impact')}>
                    <span className="rowtext">
                      <strong>{project.task}</strong>
                      <small>{project.taskRef}</small>
                    </span>
                    <ArrowRight size={16} />
                  </button>
                ) : (
                  <div className="row card">
                    <span className="rowtext">
                      <strong>{project.task}</strong>
                      <small>{project.taskRef}</small>
                    </span>
                    <span className="pill">详情未接入</span>
                  </div>
                )}
              </>
            ) : (
              <>
                <p>
                  服务关系表示项目涉及范围，不代表每条任务都会修改这些服务。打开服务再查看其工程配置。
                </p>
                <div className="filters">
                  <input
                    type="search"
                    aria-label="搜索关联服务"
                    placeholder="搜索服务名或团队"
                    value={serviceQuery}
                    onChange={(e) => setServiceQuery(e.target.value)}
                  />
                  <select
                    aria-label="服务关系"
                    value={relation}
                    onChange={(e) => setRelation(e.target.value as Relation | '全部')}
                  >
                    {(['全部', '主责', '上游', '下游', '协作', '待确认'] as const).map((role) => (
                      <option key={role}>{role}</option>
                    ))}
                  </select>
                </div>
                <p role="status">
                  显示 {visibleLinks.length} / {links.length} 个服务
                </p>
                <div className="stack">
                  {visibleLinks.map(([id, role]) => (
                    <button
                      key={id}
                      className="row card"
                      onClick={() => {
                        setServiceId(id);
                        setCatalog('repos');
                      }}
                    >
                      <span className="rowtext">
                        <strong>{services[id].name}</strong>
                        <small>{services[id].team}</small>
                      </span>
                      <span className="pill">{role}</span>
                      <ArrowRight size={16} />
                    </button>
                  ))}
                </div>
                {!visibleLinks.length && <div className="card pad">没有匹配的关联服务。</div>}
              </>
            )}
          </>
        )}
      </>
    );
  return (
    <>
      <button
        className="subtle"
        onClick={() => {
          setProjectId('order');
          setTask(null);
          setEvidence(false);
        }}
      >
        返回交易体验升级
      </button>
      <header className="pagehead">
        <div className="eyebrow">REQ-0241 · 交易体验升级</div>
        <h1>订单取消后退券</h1>
        <p>主责：订单服务</p>
      </header>
      <div className="tabs" aria-label="任务详情">
        {tabs.map((t) => (
          <button key={t.id} aria-pressed={task === t.id} onClick={() => setTask(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className={evidence ? 'task-grid' : 'task-grid single'}>
        <section className="card pad">
          {task === 'impact' && (
            <>
              <h2>变更影响</h2>
              <p>按系统依赖、代码契约和文档知识分层展示证据。</p>
              <div className="stack impact">
                <div>
                  <b>订单服务</b>
                  <span>建议修改 · 订单取消事件</span>
                </div>
                <div>
                  <b>优惠券服务</b>
                  <span>联调与回归 · 退券幂等</span>
                </div>
                <div>
                  <b>订单事件表</b>
                  <span>待确认 · 重试与迁移影响</span>
                </div>
              </div>
              <button className="secondary" onClick={() => setEvidence(!evidence)}>
                {evidence ? '收起证据' : '展开证据'}
              </button>
            </>
          )}
          {task === 'spec' && (
            <>
              <div className="spread">
                <h2>技术方案 v3</h2>
                <span className={`pill ${approved ? 'published' : 'review'}`}>
                  {approved ? '已评审' : '待技术评审'}
                </span>
              </div>
              <p>
                订单取消后发出领域事件，优惠券服务按订单与券编号做幂等处理，失败时由既有重试机制补偿。
              </p>
              <p>验证顺序：构建候选制品，再部署到测试环境，最后运行接口测试。</p>
              <button className="primary" disabled={approved} onClick={approve}>
                {approved ? '本地评审已通过' : '通过 v3 本地评审'}
              </button>
            </>
          )}
          {task === 'verify' && (
            <>
              <h2>开发验证</h2>
              <p>
                {approved
                  ? '本地评审已通过。下方执行 SDK 文本验证，不操作仓库或流水线。'
                  : '等待技术方案 v3 评审。评审前不能开始验证。'}
              </p>
              <div className="notice">
                <b>DeepSeek Harness SDK</b>
                <p>
                  {harness.status?.detail ?? '检测本地 SDK…'}{' '}
                  {harness.status?.version && `版本 ${harness.status.version}`}
                </p>
                <button
                  className="primary"
                  disabled={!approved || !harness.status?.configured || harness.running}
                  onClick={() => void harness.run()}
                >
                  {harness.running ? '正在调用 SDK…' : '运行 SDK 文本验证'}
                </button>
                {harness.error && (
                  <p role="alert" className="error">
                    {harness.error}
                  </p>
                )}
                {harness.result && (
                  <div className="result">
                    <small>
                      {harness.result.sessionId} · {harness.result.finishReason}
                    </small>
                    <pre>{harness.result.finalResponse}</pre>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
        {evidence && (
          <aside className="card pad evidence">
            <h2>影响证据</h2>
            <p>
              <FileText size={15} /> 取消订单接口契约
            </p>
            <p>
              <GitBranch size={15} /> 订单事件定义
            </p>
            <small>证据来源未同步。</small>
          </aside>
        )}
      </div>
    </>
  );
}
export function Inbox({ open, approved }: { open: Open; approved: boolean }) {
  return (
    <>
      <div className="stack">
        {!approved && (
          <button className="row card" onClick={() => open('projects', 'spec')}>
            <span className="rowtext">
              <strong>评审「订单取消后退券」</strong>
              <small>技术方案 v3 · 研发评审</small>
            </span>
            <span className="pill review">待处理</span>
          </button>
        )}
        <button className="row card" onClick={() => open('admin')}>
          <span className="rowtext">
            <strong>资源审批</strong>
            <small>登录控制面后查看当前审批，不显示未授权计数</small>
          </span>
        </button>
        {approved && <div className="card pad">暂无待处理的本地项目事项。</div>}
      </div>
    </>
  );
}
