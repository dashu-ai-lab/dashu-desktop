import { mockTaskStatusLabels as labels, taskEventLabels } from '../../domain/statusLabels';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import {
  controlApi,
  officeReceiptStore,
  taskOperationFromUnknown,
  RequestError,
  TaskEventRecoveryError,
  UnknownMutationError,
  type SavedTaskReceipt,
  type Actor,
  type Artifact,
  type EmployeeTask,
  type Flow,
  type Material,
  type TaskInput,
  type TaskLookup,
  type TaskPreview,
  type Template,
  type Todo,
} from '../../data/controlApi';

const useRequestCleanup = typeof window === 'undefined' ? useEffect : useLayoutEffect;
export type ControlSession = {
  actor: Actor;
  api: ReturnType<typeof controlApi>;
  legacyTaskApi?: ReturnType<typeof controlApi>;
  localDemo?: true;
  generation: number;
  hasPendingWrites: () => boolean;
  close: () => void;
};
const text = (data: FormData, name: string) => String(data.get(name) ?? '').trim();
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
function ErrorNotice({ error, prefix = '' }: { error: unknown; prefix?: string }) {
  const [copyFailed, setCopyFailed] = useState(false);
  const failure =
    error instanceof UnknownMutationError
      ? error.failure
      : error instanceof RequestError
        ? error
        : undefined;
  const id = failure?.request_id ?? failure?.diagnostic_id;
  return (
    <div className="error" role="alert">
      {prefix}
      {message(error)}
      {id && (
        <>
          {' '}
          <button
            type="button"
            className="secondary"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(id);
                setCopyFailed(false);
              } catch {
                setCopyFailed(true);
              }
            }}
          >
            {failure?.request_id ? '复制请求 ID' : '复制本地诊断号'}
          </button>
          {copyFailed && '（无法访问剪贴板，请手动复制）'}
        </>
      )}
    </div>
  );
}

export async function verifyLocalOfficeSession(
  token: string,
  controller: AbortController,
  generation: number,
): Promise<ControlSession> {
  const scope = { signal: controller.signal, pendingCommands: new Set<string>() };
  const api = controlApi(token, 'v2', scope);
  const env = await api.environment();
  if (
    !('issuer' in env) ||
    env.issuer !== 'https://control-plane.local-demo.invalid' ||
    env.audience !== 'control-plane-local-demo' ||
    !Array.isArray(env.api_versions) ||
    !env.api_versions.includes('v2') ||
    typeof env.environment_ref !== 'string' ||
    !env.environment_ref.trim()
  )
    throw new Error('当前入口不是匹配的本地 Mock 环境，拒绝连接。');
  const actor = await api.actor();
  if (
    env.environment_ref !== actor.Scope?.Environment ||
    typeof actor.ID !== 'string' ||
    !actor.ID.trim() ||
    !['employee', 'owner', 'reviewer', 'publisher'].includes(actor.Role)
  )
    throw new Error('登录身份无效或与本地 Mock 环境不匹配，拒绝连接。');
  scope.signal.throwIfAborted();
  return {
    actor,
    api,
    localDemo: true,
    legacyTaskApi: env.api_versions.includes('v1') ? controlApi(token, 'v1', scope) : undefined,
    generation,
    hasPendingWrites: () => scope.pendingCommands.size > 0,
    close: () => controller.abort(),
  };
}

export function ControlLogin({
  session,
  onChange,
}: {
  session?: ControlSession;
  onChange: (value?: ControlSession) => void;
}) {
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const candidate = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => {
      candidate.current?.abort();
      candidate.current = null;
    },
    [],
  );
  function ensureIdle() {
    if (session?.hasPendingWrites())
      throw new Error(
        '当前身份有尚未确认的写操作。请关闭此窗口，按原操作核对或用原输入恢复回执后再切换。',
      );
  }
  function disconnect() {
    try {
      ensureIdle();
      onChange(undefined);
    } catch (e) {
      setError(e);
    }
  }
  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (candidate.current) return;
    const form = event.currentTarget;
    const token = text(new FormData(form), 'token');
    if (!token) return;
    const controller = new AbortController();
    candidate.current = controller;
    form.reset();
    setBusy(true);
    setError(undefined);
    try {
      ensureIdle();
      const next = await verifyLocalOfficeSession(
        token,
        controller,
        (session?.generation ?? 0) + 1,
      );
      if (candidate.current !== controller || controller.signal.aborted) return;
      ensureIdle();
      candidate.current = null; // Ownership of the verified scope transfers to App.
      setBusy(false);
      onChange(next);
    } catch (e) {
      if (candidate.current === controller && !controller.signal.aborted) setError(e);
    } finally {
      if (candidate.current === controller) {
        candidate.current = null;
        controller.abort();
        setBusy(false);
      }
    }
  }
  return (
    <div className="connection-body">
      {session && (
        <div className="spread">
          <b>
            当前身份：{session.actor.ID} · {session.actor.Scope.Environment}
          </b>
          <button className="secondary" disabled={busy} onClick={disconnect}>
            断开
          </button>
        </div>
      )}
      <p>仅用于本机开发联调，不是正式企业登录。</p>
      <form className="form connection-form" onSubmit={connect}>
        <label>
          开发角色令牌
          <input
            name="token"
            type="password"
            autoComplete="off"
            required
            placeholder="输入本地 Go 服务配置的令牌"
            autoFocus
          />
        </label>
        <div className="actions">
          <button type="submit" className="primary" disabled={busy}>
            {busy ? '验证中…' : session ? '切换角色' : '连接'}
          </button>
        </div>
      </form>
      {error != null && <ErrorNotice error={error} />}
    </div>
  );
}

type View = 'home' | 'projects' | 'inbox' | 'workflow';
interface WorkData {
  materials: Material[];
  tasks: EmployeeTask[];
  templates: Template[];
  flows: Flow[];
  todos: Todo[];
}
const workSections: Record<keyof WorkData, string> = {
  materials: '测试材料',
  tasks: '任务与成果',
  templates: '可发起模板',
  flows: '运行记录',
  todos: '待办',
};
const receiptText = (receipt: Awaited<ReturnType<ControlSession['api']['startTask']>>) =>
  'task_id' in receipt
    ? `已受理，尚未确认完成 · 任务 ID：${receipt.task_id}${receipt.operation_id ? ` · 操作 ID：${receipt.operation_id}` : ''}`
    : `本地模拟任务已受理 · 任务 ID：${receipt.id}`;
type TaskReceipt = Awaited<ReturnType<ControlSession['api']['startTask']>>;
type LookupResult = Awaited<ReturnType<ControlSession['api']['lookupTask']>>;
const taskEventPageSize = 20;
function TaskReceiptEvents({ api, taskID }: { api: ControlSession['api']; taskID: string }) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [revision, refresh] = useState(0);
  const cursor = cursors[cursors.length - 1];
  return (
    <section className="stack" aria-label="任务事件记录">
      <div className="actions">
        <button
          type="button"
          className="secondary"
          onClick={() => {
            setCursors([undefined]);
            refresh((value) => value + 1);
          }}
        >
          刷新事件
        </button>
      </div>
      <TaskReceiptEventPage
        key={`${revision}:${cursors.length}:${cursor ?? ''}`}
        api={api}
        taskID={taskID}
        cursor={cursor}
        pageNumber={cursors.length}
        onPrevious={() => setCursors((value) => value.slice(0, -1))}
        onNext={(next, recovered) => setCursors((value) => (recovered ? [next] : [...value, next]))}
        seen={cursors}
      />
    </section>
  );
}
function TaskReceiptEventPage({
  api,
  taskID,
  cursor,
  pageNumber,
  onPrevious,
  onNext,
  seen,
}: {
  api: ControlSession['api'];
  taskID: string;
  cursor?: string;
  pageNumber: number;
  onPrevious: () => void;
  onNext: (cursor: string, recovered: boolean) => void;
  seen: (string | undefined)[];
}) {
  type EventPage = Awaited<ReturnType<ControlSession['api']['taskEvents']>>;
  const [state, setState] = useState<
    { kind: 'loading' } | { kind: 'ready'; page: EventPage } | { kind: 'error'; error: unknown }
  >({ kind: 'loading' });
  const [attempt, retry] = useState(0);
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api
      .taskEvents(
        taskID,
        cursor === undefined ? { after_sequence: 0 } : { cursor },
        taskEventPageSize,
        signal,
      )
      .then((page) => {
        if (!signal.aborted) setState({ kind: 'ready', page });
      })
      .catch((error) => {
        if (!signal.aborted) setState({ kind: 'error', error });
      });
    return () => controller.abort();
  }, [api, taskID, cursor, attempt]);
  if (state.kind === 'loading') return <small role="status">正在读取任务事件…</small>;
  if (state.kind === 'error') {
    const failure = state.error;
    const recoveryFailed = failure instanceof TaskEventRecoveryError;
    return (
      <>
        <ErrorNotice
          error={recoveryFailed ? failure.cause : failure}
          prefix={recoveryFailed ? '从任务快照续读失败，请刷新事件：' : '任务事件暂不可用：'}
        />
        {!recoveryFailed && (
          <div>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setState({ kind: 'loading' });
                retry((value) => value + 1);
              }}
            >
              重试本页
            </button>
          </div>
        )}
      </>
    );
  }
  const { items, next_cursor: next } = state.page;
  const water =
    'recovered_from_sequence' in state.page ? state.page.recovered_from_sequence : undefined;
  const recovered = water !== undefined;
  const cycle = !recovered && next !== null && seen.includes(next);
  return (
    <>
      {recovered && <p role="status">旧事件游标已失效，已从任务快照序号 #{water} 续读。</p>}
      {!recovered && pageNumber > 1 && (
        <div>
          <button type="button" className="secondary" onClick={onPrevious}>
            上一页
          </button>
        </div>
      )}
      {items.length ? (
        <ol className="stack">
          {items.map((event) => (
            <li className="row card" key={event.event_id}>
              <span className="rowtext">
                <strong>
                  {event.summary ||
                    (Object.hasOwn(taskEventLabels, event.type)
                      ? taskEventLabels[event.type]
                      : event.type)}
                </strong>
                <small>
                  #{event.sequence} ·{' '}
                  {Object.hasOwn(taskEventLabels, event.type)
                    ? taskEventLabels[event.type]
                    : event.type}{' '}
                  · {new Date(event.occurred_at).toLocaleString()}
                </small>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p>{pageNumber === 1 && next === null ? '暂无任务事件。' : '本页没有任务事件。'}</p>
      )}
      {cycle && (
        <p className="error" role="alert">
          事件分页游标重复，请刷新事件后重试。
        </p>
      )}
      {(next !== null || pageNumber > 1) && (
        <div className="actions">
          <small>第 {pageNumber} 页</small>
          {next !== null && !cycle && (
            <button type="button" className="secondary" onClick={() => onNext(next, recovered)}>
              下一页
            </button>
          )}
        </div>
      )}
    </>
  );
}
function downloadMockArtifact(item: Artifact) {
  const url = URL.createObjectURL(new Blob([item.content], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = '模拟任务成果.txt';
  try {
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
function TaskReceiptArtifacts({
  api,
  taskID,
  operationID,
}: {
  api: ControlSession['api'];
  taskID: string;
  operationID: string;
}) {
  type Refs = Awaited<ReturnType<ControlSession['api']['lookupTaskArtifacts']>>;
  const [refs, setRefs] = useState<Refs>();
  const [preview, setPreview] = useState<Artifact>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), []);
  async function read(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError(undefined);
    setBusy(true);
    setPreview(undefined);
    try {
      await action(controller.signal);
    } catch (e) {
      if (!controller.signal.aborted) setError(e);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  function list() {
    void read(async (signal) => {
      setRefs(undefined);
      const next = await api.lookupTaskArtifacts(taskID, operationID, signal);
      if (!signal.aborted) setRefs(next);
    });
  }
  function open(id: string, download: boolean) {
    void read(async (signal) => {
      const item = await api.readMockArtifact(taskID, id, signal);
      if (signal.aborted) return;
      if (download) downloadMockArtifact(item);
      else setPreview(item);
    });
  }
  return (
    <section className="stack" aria-label="任务成果">
      <div className="actions">
        <button type="button" className="secondary" disabled={busy} onClick={list}>
          {refs ? '刷新成果' : '查看成果'}
        </button>
      </div>
      {busy && <small role="status">正在读取模拟成果…</small>}
      {error != null && <ErrorNotice error={error} prefix="读取成果失败：" />}
      {refs?.length === 0 && <p>任务暂未登记成果。</p>}
      {refs?.map((ref) => (
        <div key={ref.id} className="card pad stack">
          <small>
            模拟成果：{ref.id} · 引用版本：{ref.versionID}
          </small>
          <div className="actions">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => open(ref.id, false)}
            >
              预览文本
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => open(ref.id, true)}
            >
              下载文本
            </button>
          </div>
        </div>
      ))}
      {preview && (
        <div className="card pad">
          <b>{preview.name} · 模拟成果</b>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview.content}</pre>
          <button type="button" className="secondary" onClick={() => setPreview(undefined)}>
            关闭预览
          </button>
        </div>
      )}
    </section>
  );
}
function TaskReceiptLookup({
  api,
  actor,
  receipt,
  pendingOperation,
  localDemo,
}: {
  api: ControlSession['api'];
  actor: Actor;
  receipt?: TaskReceipt;
  pendingOperation?: string;
  localDemo: boolean;
}) {
  const [saved, setSaved] = useState<SavedTaskReceipt>();
  const [storageNotice, setStorageNotice] = useState('');
  useEffect(() => {
    if (!localDemo) return;
    try {
      setSaved(officeReceiptStore(window.localStorage, actor).read());
    } catch {
      setStorageNotice('无法读取本机回执，可以清除记录或按编号回查。');
    }
  }, [actor, localDemo]);
  function saveLocal(row: SavedTaskReceipt) {
    try {
      officeReceiptStore(window.localStorage, actor).save(row);
      setSaved(row);
      setStorageNotice(
        row.taskID
          ? '已记住这条回执，下次用原身份连接后可回查。'
          : '已记住待核对的操作编号，不代表任务已受理。',
      );
    } catch {
      setStorageNotice('本机记录保存失败，请手动复制原编号。');
    }
  }
  function clearLocal() {
    try {
      officeReceiptStore(window.localStorage, actor).clear();
      setSaved(undefined);
      setStorageNotice('已清除本机回执，不影响服务端任务。');
    } catch {
      setStorageNotice('无法清除本机回执。');
    }
  }
  const [result, setResult] = useState<LookupResult>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const [copyNotice, setCopyNotice] = useState('');
  const [showEvents, setShowEvents] = useState(false);
  const request = useRef<AbortController | null>(null);
  useRequestCleanup(() => () => request.current?.abort(), []);
  const taskID = receipt && ('task_id' in receipt ? receipt.task_id : receipt.id);
  const operationID = receipt && 'task_id' in receipt ? receipt.operation_id : undefined;
  async function lookup(input: TaskLookup, expectedTask?: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setResult(undefined);
    setError(undefined);
    setShowEvents(false);
    try {
      const value = await api.lookupTask(input, controller.signal);
      if (expectedTask && value.taskID !== expectedTask)
        throw new Error('操作回执关联的任务与原受理任务不一致。');
      if (!controller.signal.aborted) setResult(value);
    } catch (e) {
      if (!controller.signal.aborted) setError(e);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setLoading(false);
      }
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void lookup({
      kind: fields.get('kind') === 'operation' ? 'operation' : 'task',
      id: text(fields, 'id'),
    });
  }
  return (
    <section className="card pad stack" aria-label="任务回查">
      {receipt && taskID && (
        <>
          <p role="status">{receiptText(receipt)}</p>
          <div className="actions">
            <button
              type="button"
              className="secondary"
              onClick={() =>
                void lookup(
                  operationID
                    ? { kind: 'operation', id: operationID }
                    : { kind: 'task', id: taskID },
                  taskID,
                )
              }
            >
              核对原受理
            </button>
            {localDemo && (
              <button
                type="button"
                className="secondary"
                onClick={() => saveLocal({ taskID, operationID })}
              >
                记住回执
              </button>
            )}
            <button
              type="button"
              className="secondary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(taskID);
                  setCopyNotice('已复制任务编号');
                } catch {
                  setCopyNotice('无法访问剪贴板，请手动复制任务编号。');
                }
              }}
            >
              复制任务编号
            </button>
          </div>
          {copyNotice && <small role="status">{copyNotice}</small>}
        </>
      )}
      {pendingOperation && (
        <div className="actions">
          <small>提交结果未确认 · 操作编号：{pendingOperation}</small>
          <button
            type="button"
            className="secondary"
            onClick={() => void lookup({ kind: 'operation', id: pendingOperation })}
          >
            只读核对原操作
          </button>
          {localDemo && (
            <button
              type="button"
              className="secondary"
              onClick={() => saveLocal({ operationID: pendingOperation })}
            >
              记住待核对编号
            </button>
          )}
        </div>
      )}
      {saved && (
        <div className="actions">
          <small>
            {saved.taskID
              ? `本机已记住任务：${saved.taskID}`
              : `本机待核对操作：${saved.operationID}（未确认受理）`}
          </small>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              if (saved.operationID)
                void lookup({ kind: 'operation', id: saved.operationID }, saved.taskID);
              else if (saved.taskID) void lookup({ kind: 'task', id: saved.taskID }, saved.taskID);
            }}
          >
            回查已记住的编号
          </button>
        </div>
      )}
      {(saved || storageNotice) && (
        <div className="actions">
          <button type="button" className="subtle" onClick={clearLocal}>
            清除本机回执
          </button>
          {storageNotice && <small role="status">{storageNotice}</small>}
        </div>
      )}
      <details>
        <summary>按编号回查</summary>
        <p>使用原账号和环境查询，不会重新提交。{localDemo && '本机模拟服务重启会清空记录。'}</p>
        <form className="form" onSubmit={submit}>
          <label>
            编号类型
            <select name="kind">
              <option value="task">任务编号</option>
              <option value="operation">操作编号</option>
            </select>
          </label>
          <label>
            原编号
            <input name="id" required maxLength={128} autoComplete="off" spellCheck={false} />
          </label>
          <button className="secondary" type="submit">
            查询
          </button>
        </form>
      </details>
      {loading && <small role="status">正在回查…</small>}
      {error != null && (
        <>
          <ErrorNotice error={error} prefix="回查失败：" />
          {error instanceof RequestError && error.status === 404 && (
            <small>
              查不到不代表原提交一定未受理。请核对原账号、环境和编号，不要因此重新创建任务。
            </small>
          )}
        </>
      )}
      {result && (
        <>
          <div role="status">
            <strong>
              当前状态：
              {localDemo && Object.hasOwn(labels, result.status)
                ? labels[result.status]
                : result.status}
            </strong>
            <p>
              任务编号：{result.taskID} · 操作编号：{result.operationID}
            </p>
            {result.updatedAt && (
              <small>更新时间：{new Date(result.updatedAt).toLocaleString()}</small>
            )}
          </div>
          <div className="actions">
            {localDemo && (
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  saveLocal({ taskID: result.taskID, operationID: result.operationID })
                }
              >
                记住此查询结果的编号
              </button>
            )}
            <button
              type="button"
              className="secondary"
              aria-expanded={showEvents}
              onClick={() => setShowEvents((value) => !value)}
            >
              {showEvents ? '收起任务事件' : '查看任务事件'}
            </button>
          </div>
          {showEvents && <TaskReceiptEvents api={api} taskID={result.taskID} />}
          {localDemo && (
            <TaskReceiptArtifacts
              api={api}
              taskID={result.taskID}
              operationID={result.operationID}
            />
          )}
        </>
      )}
    </section>
  );
}
export function EmployeeWork({
  session,
  view,
  workflowSection = 'available',
}: {
  session: ControlSession;
  view: View;
  workflowSection?: 'available' | 'runs';
}) {
  const { api, actor, legacyTaskApi } = session;
  const canRequest = actor.Role === 'employee' || actor.Role === 'owner';
  const canWriteTasks = canRequest && Boolean(legacyTaskApi);
  const taskWriter = () => {
    if (!legacyTaskApi) throw new Error('当前本地入口未启用旧版交办，不能提交此表单。');
    return legacyTaskApi;
  };
  const [data, setData] = useState<WorkData>();
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(true);
  const lock = useRef(false);
  const active = useRef(false);
  const [selectedTemplate, setTemplate] = useState('');
  const [recommendations, setRecommendations] = useState<Template[]>();
  const [artifact, setArtifact] = useState<Artifact>();
  const [continuing, setContinuing] = useState<string>();
  const [reviewing, setReviewing] = useState<Flow>();
  const [notice, setNotice] = useState('');
  const [accepted, setAccepted] =
    useState<Awaited<ReturnType<ControlSession['api']['startTask']>>>();
  const [failedShards, setFailedShards] = useState<
    Partial<Record<keyof WorkData, { reason: unknown }>>
  >({});
  const [draft, setDraft] = useState<TaskInput>({ instruction: '', material_ref: '' });
  const [preview, setPreview] = useState<TaskPreview>();
  const [uncertain, setUncertain] = useState(false);
  const [pendingOperation, setPendingOperation] = useState<string>();
  const managedHome = view === 'home' && !session.localDemo && !legacyTaskApi;
  const [taskFilter, setTaskFilter] = useState('all');
  const [templateQuery, setTemplateQuery] = useState('');
  const [flowQuery, setFlowQuery] = useState('');
  const refresh = useCallback(async () => {
    const needsFlows = view === 'workflow' || view === 'projects' || view === 'inbox';
    const results = await Promise.allSettled([
      api.materials(),
      view === 'home' ? api.tasks() : Promise.resolve([] as EmployeeTask[]),
      canRequest && (view === 'workflow' || view === 'projects')
        ? api.templates()
        : Promise.resolve([] as Template[]),
      needsFlows ? api.flows() : Promise.resolve([] as Flow[]),
      view === 'inbox' ? api.todos() : Promise.resolve([] as Todo[]),
    ] as const);
    if (active.current) {
      const failures: typeof failedShards = {};
      function items<T>(key: keyof WorkData, result: PromiseSettledResult<T[]>): T[] {
        if (result.status === 'fulfilled') return result.value;
        failures[key] = { reason: result.reason };
        return [];
      }
      const [m, t, w, f, d] = results;
      const next = {
        materials: items('materials', m),
        tasks: items('tasks', t),
        templates: items('templates', w),
        flows: items('flows', f),
        todos: items('todos', d),
      };
      setData(next);
      setFailedShards(failures);
      setArtifact((current) =>
        current &&
        next.tasks.some((task) => task.id === current.task_id && task.artifact_id === current.id)
          ? current
          : undefined,
      );
      setReviewing((current) =>
        current &&
        next.todos.some(
          (todo) =>
            todo.flow_id === current.id && todo.material_version === current.material_version,
        )
          ? current
          : undefined,
      );
      if (failures.templates) {
        setRecommendations(undefined);
        setTemplate('');
      }
    }
  }, [api, canRequest, view]);
  const run = useCallback(
    async (action: () => Promise<unknown>, success = '', reload = true) => {
      if (lock.current) return;
      lock.current = true;
      setBusy(true);
      setError(undefined);
      setNotice('');
      try {
        await action();
        if (active.current && success) setNotice(success);
        if (reload) await refresh();
      } catch (e) {
        if (active.current) {
          setArtifact(undefined);
          setReviewing(undefined);
          setError(e);
        }
      } finally {
        lock.current = false;
        if (active.current) setBusy(false);
      }
    },
    [refresh],
  );
  useEffect(() => {
    if (managedHome) return;
    active.current = true;
    void run(async () => undefined);
    return () => {
      active.current = false;
    };
  }, [run, managedHome]);
  // Poll only while an admitted mock task is pending. Explicit refresh also works.
  const queued = data?.tasks.some((t) => t.state === 'QUEUED');
  useEffect(() => {
    if (!queued) return;
    const timer = window.setInterval(() => {
      if (!lock.current) void run(async () => undefined);
    }, 1800);
    return () => clearInterval(timer);
  }, [queued, run]);
  function submit(
    event: FormEvent<HTMLFormElement>,
    fn: (data: FormData) => Promise<unknown>,
    success: string,
    reset = true,
  ) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void run(async () => {
      await fn(fields);
      if (reset) form.reset();
    }, success);
  }
  const materialOptions = (exclude = '') =>
    data?.materials
      .filter((m) => m.id !== exclude)
      .map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ));
  const materialName = (id: string) => data?.materials.find((m) => m.id === id)?.name ?? id;
  async function readArtifact(task: EmployeeTask) {
    if (!task.artifact_id) throw new Error('任务尚无成果。');
    return api.readMockArtifact(task.id, task.artifact_id);
  }
  async function download(task: EmployeeTask) {
    const result = await readArtifact(task);
    if (active.current) downloadMockArtifact(result);
  }
  const currentTemplate = data?.templates.find((t) => t.id === selectedTemplate);
  const validDraft = Boolean(
    draft.instruction.trim() && data?.materials.some((m) => m.id === draft.material_ref),
  );
  const previewMatches = Boolean(
    preview &&
    preview.instruction === draft.instruction.trim() &&
    preview.material_ref === draft.material_ref &&
    preview.environment_ref === actor.Scope.Environment &&
    preview.mock &&
    preview.execution_mode === 'local-mock',
  );
  function updateDraft(next: TaskInput) {
    if (uncertain) return;
    setDraft(next);
    setPreview(undefined);
  }
  function checkDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canRequest || !validDraft || uncertain) return;
    setPreview(undefined);
    const input = { instruction: draft.instruction.trim(), material_ref: draft.material_ref };
    void run(
      async () => {
        const result = await taskWriter().previewTask(input);
        if (
          result.instruction !== input.instruction ||
          result.material_ref !== input.material_ref ||
          result.environment_ref !== actor.Scope.Environment ||
          result.mock !== true ||
          result.execution_mode !== 'local-mock'
        )
          throw new Error('预览与当前输入或环境不一致，请重新检查。');
        if (active.current) setPreview(result);
      },
      '预览已生成，尚未创建任务',
      false,
    );
  }
  function confirmDraft() {
    if (!canRequest || !previewMatches || (!validDraft && !uncertain) || !preview) return;
    const input = { instruction: preview.instruction, material_ref: preview.material_ref };
    void run(async () => {
      try {
        const receipt = await taskWriter().startTask(input);
        if (active.current) {
          setAccepted(receipt);
          setDraft({ instruction: '', material_ref: '' });
          setPreview(undefined);
          setUncertain(false);
          setPendingOperation(undefined);
        }
      } catch (e) {
        if (active.current) {
          const unknown = e instanceof UnknownMutationError;
          setUncertain(unknown);
          if (unknown) setPendingOperation((previous) => previous ?? taskOperationFromUnknown(e));
          else {
            setPreview(undefined);
            setPendingOperation(undefined);
          }
        }
        throw e;
      }
    });
  }
  const visibleTasks =
    data?.tasks.filter((t) => taskFilter === 'all' || t.state === taskFilter) ?? [];
  const visibleTemplates =
    data?.templates.filter((t) =>
      `${t.name} ${t.description} ${t.id}`
        .toLowerCase()
        .includes(templateQuery.trim().toLowerCase()),
    ) ?? [];
  const visibleFlows =
    data?.flows.filter(
      (f) =>
        view !== 'workflow' ||
        `${f.title} ${f.id} ${f.state} ${labels[f.state] ?? ''}`
          .toLowerCase()
          .includes(flowQuery.trim().toLowerCase()),
    ) ?? [];
  const showTemplates =
    view === 'projects' || (view === 'workflow' && workflowSection === 'available');
  const showRuns = view === 'projects' || (view === 'workflow' && workflowSection === 'runs');
  if (managedHome)
    return (
      <>
        <div className="sectionbar">
          <small>自然语言交办</small>
        </div>
        <p>
          {canRequest ? '当前会话仅支持按原编号回查，交办尚未接入。' : '当前角色不能发起办公交办。'}
        </p>
        {canRequest && (
          <TaskReceiptLookup
            key={session.generation}
            api={api}
            actor={actor}
            receipt={accepted}
            pendingOperation={pendingOperation}
            localDemo={false}
          />
        )}
      </>
    );
  return (
    <>
      <div className="spread sectionbar">
        {view === 'inbox' ? (
          <small>{data ? `${data.todos.length} 项流程待办` : '流程待办'}</small>
        ) : view === 'workflow' ? (
          <small>
            {workflowSection === 'available'
              ? failedShards.templates
                ? '模板暂不可用'
                : data
                  ? `${data.templates.length} 项可发起模板`
                  : '正在读取模板'
              : failedShards.flows
                ? '运行记录暂不可用'
                : data
                  ? `${data.flows.length} 项运行记录`
                  : '正在读取运行记录'}
          </small>
        ) : view === 'projects' ? (
          <h2>标准流程与运行记录</h2>
        ) : (
          <small>自然语言交办</small>
        )}
        <button
          className="secondary"
          disabled={busy}
          onClick={() => void run(async () => undefined)}
        >
          刷新
        </button>
      </div>
      <p role="status">
        {busy
          ? '正在请求控制面…'
          : Object.keys(failedShards).length
            ? '有分区暂不可用'
            : data
              ? '已同步本机服务状态'
              : '未获取数据'}
        {notice && ` · ${notice}`}
      </p>
      {error != null && <ErrorNotice error={error} />}
      {Object.entries(failedShards).map(([key, { reason }]) => (
        <ErrorNotice
          key={key}
          error={reason}
          prefix={`${workSections[key as keyof WorkData]}暂不可用：`}
        />
      ))}
      {view === 'home' && canRequest && (
        <TaskReceiptLookup
          key={session.generation}
          api={api}
          actor={actor}
          receipt={accepted}
          pendingOperation={pendingOperation}
          localDemo={session.localDemo === true}
        />
      )}
      {data && (
        <>
          {view === 'home' && (
            <>
              {canWriteTasks ? (
                <form className="card pad form" onSubmit={checkDraft}>
                  <strong className="wide">今天要完成什么？</strong>
                  <p className="wide">描述目标、选择材料并确认交办。自由问答请使用智能对话。</p>
                  <label className="wide">
                    交办内容
                    <textarea
                      name="instruction"
                      rows={3}
                      required
                      maxLength={400}
                      value={draft.instruction}
                      disabled={busy || uncertain}
                      onChange={(e) => updateDraft({ ...draft, instruction: e.target.value })}
                      placeholder="例如：根据测试材料整理一份周报"
                    />
                  </label>
                  <label>
                    选择非敏感测试材料
                    <select
                      name="material"
                      required
                      value={draft.material_ref}
                      disabled={busy || uncertain}
                      onChange={(e) => updateDraft({ ...draft, material_ref: e.target.value })}
                    >
                      <option value="">请选择材料</option>
                      {materialOptions()}
                    </select>
                  </label>
                  <div>
                    <b>执行范围</b>
                    <p>本地 Mock · 不绑定项目 · 固定文本成果</p>
                  </div>
                  {!preview && (
                    <button className="primary" disabled={busy || !validDraft || uncertain}>
                      确认前预览
                    </button>
                  )}
                  {preview && (
                    <section className="wide card pad" aria-label="交办确认">
                      <h3>确认交办（模拟）</h3>
                      <p>目标：{preview.instruction}</p>
                      <p>
                        材料：{preview.material_name}（{preview.material_ref}）
                      </p>
                      <p>
                        环境：{preview.environment_ref} · 输出：{preview.output_kind} ·
                        执行：本地模拟
                      </p>
                      <p>
                        真实文件、模型、企业额度和受管执行尚未接入；本次不会调用模型、发送材料或产生真实业务写入。
                      </p>
                      {uncertain && (
                        <p role="alert">
                          原提交结果未确认，请保持输入不变，使用同一请求重试。不要另建相同任务。
                        </p>
                      )}
                      <div className="actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy || uncertain}
                          onClick={() => setPreview(undefined)}
                        >
                          返回修改
                        </button>
                        <button
                          type="button"
                          className="primary"
                          disabled={busy || !previewMatches || (!validDraft && !uncertain)}
                          onClick={confirmDraft}
                        >
                          {uncertain ? '重试原请求' : '确认提交任务'}
                        </button>
                      </div>
                    </section>
                  )}
                </form>
              ) : (
                <p>
                  {canRequest ? '该本地入口未启用旧版交办表单。' : '当前角色不能发起办公交办。'}
                </p>
              )}
              <div className="spread sectionbar">
                <h2>我的任务与成果（{data.tasks.length}）</h2>
                <label>
                  任务状态{' '}
                  <select
                    value={taskFilter}
                    onChange={(e) => {
                      setTaskFilter(e.target.value);
                      setArtifact(undefined);
                    }}
                  >
                    <option value="all">全部</option>
                    <option value="QUEUED">待模拟执行</option>
                    <option value="SUCCEEDED">模拟成果已就绪</option>
                    <option value="CANCELLED">已取消</option>
                  </select>
                </label>
              </div>
              {!failedShards.tasks && !visibleTasks.length && (
                <p>{data.tasks.length ? '没有符合筛选条件的任务。' : '暂无本人任务。'}</p>
              )}
              {visibleTasks.map((task) => (
                <article key={task.id} className="card pad">
                  <div className="spread">
                    <b>{task.instruction}</b>
                    <span className="pill">{labels[task.state] ?? `未知状态 ${task.state}`}</span>
                  </div>
                  <p>材料：{materialName(task.material_ref)}</p>
                  <small className="admin-id">
                    任务 ID：{task.id}
                    {task.parent_id && ` · 续改来源：${task.parent_id}`}
                  </small>
                  {task.artifact_id && <p>成果引用：{task.artifact_id}（模拟文本）</p>}
                  <div className="actions">
                    {task.state === 'QUEUED' && (
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => void run(() => api.cancelTask(task.id), '已请求取消')}
                      >
                        取消
                      </button>
                    )}
                    {task.artifact_id && (
                      <>
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() =>
                            void run(
                              async () => {
                                setArtifact(undefined);
                                const result = await readArtifact(task);
                                if (active.current) setArtifact(result);
                              },
                              '',
                              false,
                            )
                          }
                        >
                          预览成果
                        </button>
                        <button
                          className="secondary"
                          disabled={busy}
                          onClick={() =>
                            void run(() => download(task), '已重新鉴权并获取模拟成果', false)
                          }
                        >
                          下载成果
                        </button>
                        {canWriteTasks && (
                          <button
                            className="secondary"
                            disabled={busy}
                            onClick={() =>
                              setContinuing(continuing === task.id ? undefined : task.id)
                            }
                          >
                            继续修改
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  {continuing === task.id && (
                    <form
                      className="form"
                      onSubmit={(e) =>
                        submit(
                          e,
                          async (d) => {
                            const receipt = await taskWriter().continueTask(task.id, {
                              instruction: text(d, 'instruction'),
                              material_ref: text(d, 'material'),
                            });
                            if (active.current) {
                              setAccepted(receipt);
                              setContinuing(undefined);
                            }
                          },
                          '已受理续改任务',
                        )
                      }
                    >
                      <label>
                        修改要求
                        <input name="instruction" required maxLength={400} />
                      </label>
                      <label>
                        选择材料
                        <select name="material" defaultValue={task.material_ref}>
                          {materialOptions()}
                        </select>
                      </label>
                      <button className="primary" disabled={busy}>
                        确认续改
                      </button>
                    </form>
                  )}
                  {artifact?.task_id === task.id && (
                    <div className="card pad">
                      <b>
                        {artifact.name} · {artifact.mock ? '模拟成果（非 AI 生成）' : '来源待核对'}
                      </b>
                      <pre style={{ whiteSpace: 'pre-wrap' }}>{artifact.content}</pre>
                      <button className="secondary" onClick={() => setArtifact(undefined)}>
                        关闭预览
                      </button>
                    </div>
                  )}
                </article>
              ))}
            </>
          )}
          {showTemplates && (
            <>
              {view !== 'workflow' && <h2>可发起的已发布模板</h2>}
              {canRequest ? (
                <>
                  {view === 'workflow' && (
                    <details className="card pad workflow-recommend">
                      <summary>按任务意图推荐流程</summary>
                      <form
                        className="actions page-tools"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const intent = text(new FormData(e.currentTarget), 'intent');
                          setRecommendations(undefined);
                          void run(
                            async () => {
                              const result = await api.recommend(intent);
                              setRecommendations(result);
                              setTemplateQuery('');
                              setTemplate(result.length === 1 ? result[0].id : '');
                            },
                            '已查询推荐，未创建流程实例',
                            false,
                          );
                        }}
                      >
                        <input
                          name="intent"
                          aria-label="描述任务意图"
                          required
                          maxLength={400}
                          placeholder="例如：申请资源审批"
                        />
                        <button className="secondary" disabled={busy}>
                          推荐
                        </button>
                      </form>
                      {recommendations && (
                        <small>
                          {recommendations.length
                            ? recommendations.map((t) => `${t.name} · ${t.version}`).join('、')
                            : '没有匹配模板，请手动选择。'}
                        </small>
                      )}
                    </details>
                  )}
                  {view === 'workflow' ? (
                    <>
                      <div className="filters page-tools">
                        <input
                          type="search"
                          aria-label="搜索流程模板"
                          placeholder="搜索流程名称、描述"
                          value={templateQuery}
                          onChange={(e) => setTemplateQuery(e.target.value)}
                        />
                      </div>
                      <div className="stack workflow-list">
                        {visibleTemplates.map((t) => (
                          <button
                            type="button"
                            className="card row workflow-template"
                            key={`${t.id}:${t.version}`}
                            aria-pressed={selectedTemplate === t.id}
                            disabled={busy}
                            onClick={() => setTemplate(t.id)}
                          >
                            <span className="rowtext">
                              <strong>{t.name}</strong>
                              <small>{t.description}</small>
                            </span>
                            <span className="pill">
                              {selectedTemplate === t.id ? '已选择' : t.version}
                            </span>
                          </button>
                        ))}
                        {!failedShards.templates && !visibleTemplates.length && (
                          <div className="card pad">
                            {data.templates.length
                              ? '没有匹配的流程模板。'
                              : '暂无可发起的流程模板。'}
                          </div>
                        )}
                      </div>
                    </>
                  ) : (
                    <form
                      className="card pad form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const fields = new FormData(e.currentTarget);
                        setRecommendations(undefined);
                        void run(
                          async () => {
                            const result = await api.recommend(text(fields, 'intent'));
                            setRecommendations(result);
                            setTemplate(result.length === 1 ? result[0].id : '');
                          },
                          '已查询推荐，未创建流程实例',
                          false,
                        );
                      }}
                    >
                      <label>
                        描述流程意图
                        <input
                          name="intent"
                          required
                          maxLength={400}
                          placeholder="例如：发起资源申请审批"
                        />
                      </label>
                      <button className="secondary" disabled={busy}>
                        查找模板
                      </button>
                      {recommendations && (
                        <p className="wide">
                          {recommendations.length
                            ? recommendations.map((t) => `${t.name} ${t.version}`).join('、')
                            : '没有匹配的可用模板，请手动选择。'}
                        </p>
                      )}
                    </form>
                  )}
                  {(view !== 'workflow' || currentTemplate) && (
                    <form
                      className="card pad form workflow-start-form"
                      onSubmit={(e) =>
                        submit(
                          e,
                          (d) => {
                            if (!currentTemplate) throw new Error('请选择明确的已发布模板。');
                            return api.startFlow({
                              template_id: currentTemplate.id,
                              template_version: currentTemplate.version,
                              title: text(d, 'title'),
                              material_ref: text(d, 'material'),
                            });
                          },
                          '资源审批申请已提交',
                        )
                      }
                    >
                      {view === 'workflow' ? (
                        <strong className="wide">
                          发起：{currentTemplate?.name} · {currentTemplate?.version}
                        </strong>
                      ) : (
                        <label>
                          选择模板
                          <select
                            required
                            value={selectedTemplate}
                            onChange={(e) => setTemplate(e.target.value)}
                          >
                            <option value="">请选择</option>
                            {data.templates.map((t) => (
                              <option value={t.id} key={t.id}>
                                {t.name} · {t.version}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <label>
                        评审标题
                        <input name="title" required maxLength={80} />
                      </label>
                      {currentTemplate && view !== 'workflow' && (
                        <p className="wide">{currentTemplate.description}</p>
                      )}
                      <label>
                        材料<select name="material">{materialOptions()}</select>
                      </label>
                      <button className="primary" disabled={busy || !currentTemplate}>
                        确认发起标准流程
                      </button>
                    </form>
                  )}
                </>
              ) : (
                <p>当前角色只能办理获授权的评审，不能发起模拟标准流程。</p>
              )}
            </>
          )}
          {showRuns && (
            <>
              {view === 'workflow' ? (
                <div className="filters page-tools">
                  <input
                    type="search"
                    aria-label="搜索流程运行记录"
                    placeholder="搜索流程名称、状态或实例 ID"
                    value={flowQuery}
                    onChange={(e) => setFlowQuery(e.target.value)}
                  />
                </div>
              ) : (
                <h2>运行记录</h2>
              )}
              {!failedShards.flows && !visibleFlows.length && (
                <p>{data.flows.length ? '没有匹配的运行记录。' : '暂无可见流程。'}</p>
              )}
              {visibleFlows.map((flow) => (
                <article key={flow.id} className="card pad">
                  <FlowInfo flow={flow} />
                  <p>材料：{materialName(flow.material_ref)}</p>
                  {flow.dispatch_state && (
                    <p>
                      后续派发：{labels[flow.dispatch_state] ?? flow.dispatch_state}
                      {flow.dispatch_receipt && ` · 回执 ${flow.dispatch_receipt}`}
                    </p>
                  )}
                  {canRequest &&
                    flow.owner === actor.ID &&
                    flow.dispatch_state === 'RECONCILING' &&
                    flow.dispatch_id && (
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () => api.reconcileDispatch(flow.id, flow.dispatch_id!),
                            '已查询原操作，不会重新派发',
                          )
                        }
                      >
                        核对原派发回执
                      </button>
                    )}
                  {flow.state === 'RETURNED' && flow.owner === actor.ID && (
                    <form
                      className="form"
                      onSubmit={(e) =>
                        submit(
                          e,
                          (d) => api.resubmit(flow.id, text(d, 'material'), flow.material_version),
                          '新材料版本已提交，旧审批不再有效',
                        )
                      }
                    >
                      <label>
                        修订材料
                        <select name="material" required>
                          {materialOptions(flow.material_ref)}
                        </select>
                      </label>
                      <button className="primary" disabled={busy}>
                        重新提交 v{flow.material_version + 1}
                      </button>
                    </form>
                  )}
                </article>
              ))}
            </>
          )}
          {view === 'inbox' && (
            <>
              {!failedShards.todos && data.todos.length === 0 && (
                <p>当前身份暂无可办理的资源审批。</p>
              )}
              {data.todos.map((todo) => (
                <article className="card pad" key={todo.review_id}>
                  <b>{todo.title} · 资源负责人审批</b>
                  <p>
                    资源：{todo.resource_id} · 材料版本 v{todo.material_version}
                    。任一有权负责人批准即通过。
                  </p>
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() => {
                      setReviewing(undefined);
                      void run(
                        async () => {
                          const flow = await api.flow(todo.flow_id);
                          if (
                            flow.resource_id !== todo.resource_id ||
                            flow.material_version !== todo.material_version ||
                            flow.state !== 'WAITING_REVIEW' ||
                            !flow.reviews.some(
                              (r) => r.id === todo.review_id && r.state === 'PENDING',
                            )
                          )
                            throw new Error('审批已办理或材料版本已变化，请刷新待办。');
                          setReviewing(flow);
                        },
                        '',
                        false,
                      );
                    }}
                  >
                    打开指定版本
                  </button>
                  {reviewing?.id === todo.flow_id &&
                    reviewing.material_version === todo.material_version && (
                      <div>
                        <FlowInfo flow={reviewing} />
                        <p>材料：{materialName(reviewing.material_ref)}</p>
                        <form
                          className="form"
                          onSubmit={(e) => {
                            const submitter = (e.nativeEvent as SubmitEvent)
                              .submitter as HTMLButtonElement | null;
                            const action = submitter?.value === 'RETURN' ? 'RETURN' : 'APPROVE';
                            submit(
                              e,
                              async (d) => {
                                await api.review(
                                  todo.review_id,
                                  todo.material_version,
                                  action,
                                  text(d, 'reason'),
                                );
                                setReviewing(undefined);
                              },
                              action === 'RETURN'
                                ? '已退回'
                                : '资源审批已通过；后续派发状态请单独查看',
                            );
                          }}
                        >
                          <label>
                            审批说明（退回必填）
                            <input name="reason" maxLength={200} />
                          </label>
                          <div className="actions">
                            <button
                              className="primary"
                              type="submit"
                              value="APPROVE"
                              disabled={busy}
                            >
                              批准该版本
                            </button>
                            <button
                              className="secondary"
                              type="submit"
                              value="RETURN"
                              disabled={busy}
                            >
                              退回
                            </button>
                          </div>
                        </form>
                      </div>
                    )}
                </article>
              ))}
            </>
          )}
        </>
      )}
    </>
  );
}
function FlowInfo({ flow }: { flow: Flow }) {
  return (
    <>
      <b>
        {flow.title} · {labels[flow.state] ?? flow.state}
      </b>
      <p>
        资源 {flow.resource_id} · 模板 {flow.template_id} {flow.template_version} · 材料版本 v
        {flow.material_version}
      </p>
      <ul>
        {flow.reviews.map((r) => (
          <li key={r.id}>
            {labels[r.group]}：{labels[r.state]}
            {r.reason && ` · ${r.reason}`}
          </li>
        ))}
      </ul>
      {flow.history?.length ? (
        <details>
          <summary>历史评审版本（已失效）</summary>
          {flow.history.map((round) => (
            <div key={round.material_version}>
              <b>
                v{round.material_version} · {round.material_ref}
              </b>
              <ul>
                {round.reviews.map((r) => (
                  <li key={r.id}>
                    {labels[r.group]}：{labels[r.state]}
                    {r.reason && ` · ${r.reason}`}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      ) : null}
      <small className="admin-id">
        实例 ID：{flow.id}
        {flow.dispatch_id && ` · 模拟派发 ID：${flow.dispatch_id}`}
      </small>
    </>
  );
}
