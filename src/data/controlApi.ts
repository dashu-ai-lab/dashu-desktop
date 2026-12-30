// 仅本机开发/离线试用工作台使用的夹具适配器；生产受管入口不导入本文件。
// 生产 /api/v2 白名单、错误映射与领域端口实现见 data/http.ts、data/tasks.ts、
// data/catalog.ts、data/usage.ts 与 data/session.ts。
export const resourceKinds = {
  MCP: 'MCP',
  SKILL: '技能',
  PLUGIN: '插件',
  SERVICE: '服务',
  CODE: '代码',
  WORKFLOW: '工作流',
} as const;
export type ResourceKind = keyof typeof resourceKinds;
export type Resource = {
  id: string;
  kind: ResourceKind;
  name: string;
  description: string;
  workflow_ref?: string;
  plugin_host?: 'HARNESS';
  plugin_scope?: 'PLATFORM' | 'SESSION';
  plugin_package_ref?: string;
  plugin_digest?: string;
  plugin_compatibility?: string;
  code_path?: string;
  related_code_ids?: string[];
  test_deployment_ref?: string;
  production_deployment_ref?: string;
};
export type Binding = {
  id: string;
  resource_id: string;
  environment_ref: string;
  lane_key: string;
  deployment_ref?: string;
  active_approval_id?: string;
};
export type PlanInput = { revision_ref: string; endpoint?: string; expected_generation?: number };
export type Plan = PlanInput & {
  binding_id: string;
  resource_id: string;
  environment_ref: string;
  lane_key: string;
  deployment_ref?: string;
  expected_generation: number;
};
export type Approval = {
  id: string;
  plan: Plan;
  state: 'PENDING' | 'APPROVED' | 'RETURNED' | 'WITHDRAWN';
  requester: string;
  reason?: string;
};
export type Operation = {
  id: string;
  approval_id: string;
  plan: Plan;
  state: string;
  receipts: { target: string; state: string }[];
};
export type Actor = {
  ID: string;
  Role: string;
  Scope: { Environment: string; Tenant?: string; Team?: string };
};
type SnapshotLists = {
  resources: Resource[];
  bindings: Binding[];
  approvals: Approval[];
  operations: Operation[];
};
export type Snapshot = SnapshotLists & {
  failedShards: Partial<Record<keyof SnapshotLists, string>>;
};
type Accepted = { operation_id: string; status: string };
type TaskAccepted = Accepted & { task_id: string };
export type Material = { id: string; name: string };
export type TaskInput = { instruction: string; material_ref: string };
export type TaskPreview = TaskInput & {
  material_name: string;
  environment_ref: string;
  execution_mode: string;
  output_kind: string;
  mock: boolean;
};
export type EmployeeTask = TaskInput & {
  id: string;
  owner: string;
  state: string;
  parent_id?: string;
  artifact_id?: string;
};
export type VersionRef = { id: string; version_id: string; digest: string };
export type TaskSnapshot = {
  id: string;
  kind: 'OPEN_TASK' | 'REQUIREMENT' | 'WORKFLOW' | 'DEVELOPMENT';
  project_ref: string | null;
  status: string;
  stage: string;
  attempt_id: string | null;
  execution_mode: 'LOCAL' | 'BACKGROUND';
  operation_id: string;
  material_refs: VersionRef[];
  artifact_refs: VersionRef[];
  snapshot_sequence: number;
  updated_at: string;
  allowed_actions: string[];
};
export type TaskLookup = { kind: 'task' | 'operation'; id: string };
const taskLookupID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
export type SavedTaskReceipt =
  { taskID: string; operationID?: string } | { taskID?: never; operationID: string };
export function taskOperationFromUnknown(error: unknown): string | undefined {
  const id = error instanceof UnknownMutationError ? error.failure?.operation_id : undefined;
  return typeof id === 'string' && taskLookupID.test(id) ? id : undefined;
}
export function officeReceiptStore(
  storage: Pick<Storage, 'setItem' | 'getItem' | 'removeItem'>,
  actor: Actor,
) {
  const scope = [
    actor.Scope.Tenant,
    actor.Scope.Environment,
    actor.Scope.Team,
    actor.Role,
    actor.ID,
  ];
  if (!scope.every((value) => typeof value === 'string' && value.trim() && value.length <= 256))
    throw new Error('当前身份缺少完整的回执保存范围。');
  // This namespace is only for the verified local-demo session, never a pilot or production origin.
  const key = `office-receipt:local-demo:v1:${JSON.stringify(scope)}`;
  function parse(value: unknown): SavedTaskReceipt {
    if (!isObject(value)) throw new Error('本机回执编号无效。');
    const { taskID, operationID } = value;
    if (
      operationID !== undefined &&
      (typeof operationID !== 'string' || !taskLookupID.test(operationID))
    )
      throw new Error('本机回执编号无效。');
    if (typeof taskID === 'string' && taskLookupID.test(taskID))
      return typeof operationID === 'string' ? { taskID, operationID } : { taskID };
    if (taskID === undefined && typeof operationID === 'string') return { operationID };
    throw new Error('本机回执编号无效。');
  }
  return {
    read: () => {
      const raw = storage.getItem(key);
      if (raw === null) return undefined;
      if (raw.length > 512) throw new Error('本机回执格式无效。');
      return parse(JSON.parse(raw));
    },
    save: (receipt: SavedTaskReceipt) => storage.setItem(key, JSON.stringify(parse(receipt))),
    clear: () => storage.removeItem(key),
  };
}
export type TaskEvent = {
  event_id: string;
  sequence: number;
  task_id: string;
  attempt_id: string;
  type: 'STARTED' | 'PROGRESS' | 'ARTIFACT_READY' | 'STATE_CHANGED' | 'CANCEL_REQUESTED';
  occurred_at: string;
  summary: string;
  artifact_ref: VersionRef | null;
};
export type Artifact = {
  id: string;
  task_id: string;
  name: string;
  content: string;
  mock: boolean;
};
export type Template = { id: string; version: string; name: string; description: string };
export type FlowInput = {
  template_id: string;
  template_version: string;
  material_ref: string;
  title: string;
};
export type Review = { id: string; group: string; state: string; reason?: string };
export type Flow = FlowInput & {
  id: string;
  owner: string;
  resource_id: string;
  state: string;
  material_version: number;
  reviews: Review[];
  history?: { material_ref: string; material_version: number; reviews: Review[] }[];
  dispatch_id?: string;
  dispatch_state?: string;
  dispatch_receipt?: string;
};
export type Todo = {
  flow_id: string;
  review_id: string;
  title: string;
  resource_id: string;
  group: string;
  material_version: number;
};
import {
  isEnvelope,
  isRecord as isObject,
  localError,
  parsePlatformError,
  registeredHttpErrors,
  RequestError,
  TaskEventRecoveryError,
  UnknownMutationError,
} from './http';
export {
  RequestError,
  TaskEventRecoveryError,
  UnknownMutationError,
  isEnvelope,
  parsePlatformError,
};
const listPaths = new Set([
  '/resources',
  '/delivery-bindings',
  '/approvals',
  '/operations',
  '/tasks',
  '/task-materials',
  '/workflow-templates',
  '/workflow-templates/recommendations',
  '/workflow-instances',
  '/todos',
]);
const projectIDPattern = /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,127}$/;

export type OfficeSessionScope = { signal: AbortSignal; pendingCommands: Set<string> };
export function controlApi(token: string, version: 'v1' | 'v2' = 'v2', scope?: OfficeSessionScope) {
  return createControlApi(token, version, '', scope).office;
}

function createControlApi(
  token: string,
  version: 'v1' | 'v2',
  prefix = '',
  scope?: OfficeSessionScope,
) {
  const pending = new Map<string, string>();
  const activeWrites = new Set<string>();
  let pendingRegistration: Omit<Resource, 'id'> | undefined;
  let registering = false;
  function copyRegistration(input: Omit<Resource, 'id'>): Omit<Resource, 'id'> {
    return {
      ...input,
      ...(input.related_code_ids ? { related_code_ids: [...input.related_code_ids] } : {}),
    };
  }
  function clearPending(signature: string) {
    const key = pending.get(signature);
    if (key) scope?.pendingCommands.delete(key);
    pending.delete(signature);
  }
  async function request<T>(
    path: string,
    body?: object,
    readonly = false,
    keepPage = false,
    signal?: AbortSignal,
  ): Promise<T> {
    scope?.signal.throwIfAborted();
    signal?.throwIfAborted();
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const signature = `${path}\n${serialized}`;
    const mutation = serialized !== undefined && !readonly;
    if (scope && mutation && activeWrites.has(signature))
      throw new Error('同一操作正在提交，请等待回执。');
    const retrying = mutation && pending.has(signature);
    const headers = new Headers({ Accept: 'application/json, application/problem+json' });
    if (version !== 'v2' || path !== '/environment')
      headers.set('Authorization', `Bearer ${token}`);
    if (serialized !== undefined) {
      headers.set('Content-Type', 'application/json');
      if (!readonly) {
        const key = pending.get(signature) ?? crypto.randomUUID();
        pending.set(signature, key);
        scope?.pendingCommands.add(key);
        headers.set('Idempotency-Key', key);
      }
    }
    if (scope && mutation) activeWrites.add(signature);
    try {
      const signals = [AbortSignal.timeout(12_000)];
      if (scope) signals.push(scope.signal);
      if (signal) signals.push(signal);
      const requestSignal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
      const reply = await fetch(`${prefix}/api/${version}${path}`, {
        method: serialized === undefined ? 'GET' : 'POST',
        headers,
        body: serialized,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: requestSignal,
      });
      requestSignal.throwIfAborted();
      const id = reply.headers.get('X-Request-ID')?.trim() || undefined;
      if (version === 'v2' && reply.status === 405) {
        const allow = reply.headers.get('Allow');
        const noStore = reply.headers
          .get('Cache-Control')
          ?.split(',')
          .some((value) => value.trim().toLowerCase() === 'no-store');
        if (!id || !allow?.trim() || !noStore || (await reply.text().catch(() => null)) !== '') {
          throw localError('CLIENT_RESPONSE_UNREADABLE', id);
        }
        throw new RequestError(
          undefined,
          undefined,
          'BUSINESS',
          `该接口不支持当前请求方法。 请求 ID：${id}`,
          405,
          id,
          undefined,
          undefined,
          allow,
        );
      }
      const payload = await reply.json().catch(() => null);
      requestSignal.throwIfAborted();
      let result: any = payload;
      if (version === 'v2') {
        const invalid = () => localError('CLIENT_RESPONSE_UNREADABLE', id);
        if (
          !id ||
          reply.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !==
            'application/json' ||
          !isEnvelope(payload)
        )
          throw invalid();
        if (!reply.ok) {
          if (
            payload.data !== null ||
            !registeredHttpErrors.has(payload.code) ||
            Math.floor(payload.code / 1000) !== reply.status
          )
            throw invalid();
          const original = reply.headers.get('X-Operation-ID');
          const operationID =
            original && /^[A-Za-z0-9_.:-]{1,128}$/.test(original) ? original : undefined;
          throw new RequestError(
            payload.code,
            payload.code,
            reply.status >= 500 ? 'SYSTEM' : 'BUSINESS',
            `${payload.message} 请求 ID：${id}`,
            reply.status,
            id,
            undefined,
            operationID,
          );
        }
        if (payload.code !== 0 || payload.message !== 'success' || !isObject(payload.data))
          throw invalid();
        result = payload.data;
        if (reply.status === 202) {
          const operationID = result.operation_id;
          if (
            typeof operationID !== 'string' ||
            !/^[A-Za-z0-9_.:-]{1,128}$/.test(operationID) ||
            typeof result.status !== 'string' ||
            !result.status.trim()
          )
            throw invalid();
          const suffix = encodeURIComponent(operationID);
          const location = reply.headers.get('Location');
          const taskCommand = path === '/tasks' || /^\/tasks\/[^/]+\/continuations$/.test(path);
          const operationLocation = `/api/v2/${taskCommand ? 'task-operations' : 'operations'}/${suffix}`;
          const legacyTaskLocation =
            taskCommand &&
            result.id === operationID &&
            !Object.hasOwn(result, 'task_id') &&
            location === `/api/v2/tasks/${suffix}`;
          if (location !== operationLocation && !legacyTaskLocation) throw invalid();
          if (
            taskCommand &&
            !legacyTaskLocation &&
            (typeof result.task_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(result.task_id))
          )
            throw invalid();
        } else if (reply.status === 201) {
          const location = reply.headers.get('Location');
          if (
            typeof result.id !== 'string' ||
            !result.id.trim() ||
            !location?.startsWith('/api/v2/') ||
            !location.endsWith('/' + encodeURIComponent(result.id))
          )
            throw invalid();
        }
        const pathname = path.split('?')[0];
        if ((serialized === undefined || readonly) && (keepPage || listPaths.has(pathname))) {
          if (
            !Array.isArray(result.items) ||
            !Object.hasOwn(result, 'next_cursor') ||
            (result.next_cursor !== null &&
              (typeof result.next_cursor !== 'string' || !result.next_cursor.trim()))
          )
            throw invalid();
          if (keepPage)
            result = { items: result.items, next_cursor: result.next_cursor, request_id: id };
          else {
            if (result.next_cursor !== null) throw invalid();
            result = result.items;
          }
        }
      } else if (!reply.ok) {
        throw parsePlatformError(reply, payload);
      }
      if (
        result === null ||
        typeof result !== 'object' ||
        (serialized !== undefined &&
          !readonly &&
          !(version === 'v2' && reply.status === 202) &&
          (typeof result.id !== 'string' || !result.id.trim()))
      ) {
        throw localError('CLIENT_RESPONSE_UNREADABLE', id);
      }
      clearPending(signature);
      return result as T;
    } catch (error) {
      const failure =
        error instanceof RequestError ? error : localError('CLIENT_RESPONSE_NOT_RECEIVED');
      // A key conflict says nothing about the previous operation under that key.
      const keyConflict = failure.error_id === 409002 || failure.error_id === 30203;
      if (
        failure.error_type === 'BUSINESS' &&
        !retrying &&
        !(mutation && (keyConflict || failure.operation_id))
      ) {
        clearPending(signature);
        throw failure;
      }
      // A rejection of a retry cannot establish the outcome of the earlier request.
      // Keep its original key until the server returns a successful receipt.
      if (mutation)
        throw new UnknownMutationError(
          failure.message +
            (failure.operation_id
              ? ` 结果未确认；请在原环境核对操作 ${failure.operation_id}。`
              : ' 结果未确认；可保持输入不变重试。'),
          failure,
        );
      throw failure;
    } finally {
      if (mutation) activeWrites.delete(signature);
    }
  }
  async function list<T>(path: string): Promise<T[]> {
    if (version === 'v1') return request<T[]>(path);
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const target: string =
        cursor === null
          ? path
          : `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`;
      const result = await request<{ items: T[]; next_cursor: string | null; request_id: string }>(
        target,
        undefined,
        false,
        true,
      );
      items.push(...result.items);
      cursor = result.next_cursor;
      if (cursor === null) return items;
      if (seen.has(cursor)) throw localError('CLIENT_RESPONSE_UNREADABLE', result.request_id);
      seen.add(cursor);
      if (page === 19)
        throw new Error(`列表超出当前桌面聚合上限，请缩小查询范围。 请求 ID：${result.request_id}`);
    }
    return items;
  }
  const binding = (id: string) => `/delivery-bindings/${encodeURIComponent(id)}`;
  const approval = (id: string) => `/approvals/${encodeURIComponent(id)}`;
  return {
    request,
    list,
    office: {
      actor: () => request<Actor>('/me'),
      environment: () =>
        request<
          { environment_ref: string } & (
            | { issuer: string; audience: string; api_versions: string[] }
            | { mode: string; contract_version: string }
          )
        >('/environment'),
      materials: () => list<Material>('/task-materials'),
      tasks: () => list<EmployeeTask>('/tasks'),
      task: (id: string) =>
        request<EmployeeTask | TaskSnapshot>(`/tasks/${encodeURIComponent(id)}`),
      lookupTask: async ({ kind, id }: TaskLookup, signal?: AbortSignal) => {
        if (version !== 'v2') throw new Error('任务回查需要控制面 API v2。');
        if (!taskLookupID.test(id)) throw new Error('请输入有效的任务或操作编号。');
        const body = await request<Record<string, unknown>>(
          `/${kind === 'operation' ? 'task-operations' : 'tasks'}/${encodeURIComponent(id)}`,
          undefined,
          false,
          false,
          signal,
        );
        const taskID = kind === 'operation' ? body.task_id : id;
        const operationID = kind === 'operation' ? id : body.operation_id;
        if (
          body.id !== id ||
          typeof body.status !== 'string' ||
          !body.status.trim() ||
          typeof taskID !== 'string' ||
          !taskLookupID.test(taskID) ||
          typeof operationID !== 'string' ||
          !taskLookupID.test(operationID)
        ) {
          throw new Error('回查结果与原编号不匹配，或缺少有效状态。');
        }
        const updatedAt =
          typeof body.updated_at === 'string' && Number.isFinite(Date.parse(body.updated_at))
            ? body.updated_at
            : undefined;
        return { taskID, operationID, status: body.status, updatedAt };
      },
      lookupTaskArtifacts: async (taskID: string, operationID: string, signal?: AbortSignal) => {
        if (version !== 'v2' || !taskLookupID.test(taskID) || !taskLookupID.test(operationID))
          throw new Error('任务或操作编号无效。');
        const body = await request<Record<string, unknown>>(
          `/tasks/${encodeURIComponent(taskID)}`,
          undefined,
          false,
          false,
          signal,
        );
        if (
          body.id !== taskID ||
          body.operation_id !== operationID ||
          !Array.isArray(body.artifact_refs)
        )
          throw new Error('成果引用与原任务或操作不匹配。');
        const seen = new Set<string>();
        return body.artifact_refs.map((ref: unknown) => {
          if (
            !isObject(ref) ||
            typeof ref.id !== 'string' ||
            !taskLookupID.test(ref.id) ||
            typeof ref.version_id !== 'string' ||
            !ref.version_id.trim() ||
            seen.has(ref.id)
          )
            throw new Error('任务返回了无效或重复的成果引用。');
          seen.add(ref.id);
          return { id: ref.id, versionID: ref.version_id };
        });
      },
      readMockArtifact: async (taskID: string, artifactID: string, signal?: AbortSignal) => {
        if (!taskLookupID.test(taskID) || !taskLookupID.test(artifactID))
          throw new Error('任务或成果编号无效。');
        const item = await request<Artifact>(
          `/artifacts/${encodeURIComponent(artifactID)}`,
          undefined,
          false,
          false,
          signal,
        );
        if (
          item.id !== artifactID ||
          item.task_id !== taskID ||
          item.mock !== true ||
          typeof item.content !== 'string' ||
          typeof item.name !== 'string' ||
          !item.name.trim()
        )
          throw new Error('成果身份或来源与当前模拟任务不一致。');
        return item;
      },
      taskEvents: async (
        id: string,
        position:
          { after_sequence: number; cursor?: never } | { cursor: string; after_sequence?: never },
        limit?: number,
        signal?: AbortSignal,
      ) => {
        if (version !== 'v2') throw new Error('任务事件仅支持控制面 API v2。');
        if (!taskLookupID.test(id)) throw new Error('任务编号无效。');
        const readPage = async (
          position:
            { after_sequence: number; cursor?: never } | { cursor: string; after_sequence?: never },
        ) => {
          const query = new URLSearchParams();
          let previous = 0;
          if (position.cursor !== undefined) {
            if (!position.cursor.trim() || position.cursor.length > 2048)
              throw new Error('任务事件游标无效。');
            query.set('cursor', position.cursor);
          } else {
            previous = position.after_sequence;
            if (!Number.isSafeInteger(previous) || previous < 0)
              throw new Error('任务事件序号无效。');
            query.set('after_sequence', String(previous));
          }
          if (limit !== undefined) {
            if (!Number.isInteger(limit) || limit < 1 || limit > 100)
              throw new Error('任务事件分页大小无效。');
            query.set('limit', String(limit));
          }
          const page = await request<{
            items: TaskEvent[];
            next_cursor: string | null;
            request_id: string;
          }>(`/tasks/${encodeURIComponent(id)}/events?${query}`, undefined, false, true, signal);
          const invalid = () => localError('CLIENT_RESPONSE_UNREADABLE', page.request_id);
          if (
            (limit !== undefined && page.items.length > limit) ||
            (page.next_cursor !== null &&
              (page.next_cursor.length > 2048 || page.next_cursor === position.cursor))
          )
            throw invalid();
          const eventIDs = new Set<string>();
          for (const event of page.items) {
            if (
              !isObject(event) ||
              event.task_id !== id ||
              typeof event.event_id !== 'string' ||
              !event.event_id.trim() ||
              eventIDs.has(event.event_id) ||
              !Number.isSafeInteger(event.sequence) ||
              event.sequence <= previous ||
              typeof event.type !== 'string' ||
              !event.type.trim() ||
              typeof event.summary !== 'string' ||
              typeof event.occurred_at !== 'string' ||
              !Number.isFinite(Date.parse(event.occurred_at))
            )
              throw invalid();
            previous = event.sequence;
            eventIDs.add(event.event_id);
          }
          return { items: page.items, next_cursor: page.next_cursor };
        };
        try {
          return await readPage(position);
        } catch (error) {
          if (!(error instanceof RequestError) || error.status !== 409 || error.error_id !== 409001)
            throw error;
          // 只恢复一次；失败后不向用户提供旧游标的原页重试，也不伪造空页。
          try {
            signal?.throwIfAborted();
            const snapshot = await request<TaskSnapshot>(
              `/tasks/${encodeURIComponent(id)}`,
              undefined,
              false,
              false,
              signal,
            );
            const water = snapshot.snapshot_sequence;
            if (snapshot.id !== id || !Number.isSafeInteger(water) || water < 0)
              throw new Error('任务快照编号或事件水位无效。');
            return {
              ...(await readPage({ after_sequence: water })),
              recovered_from_sequence: water,
            };
          } catch (cause) {
            signal?.throwIfAborted();
            throw new TaskEventRecoveryError(cause);
          }
        }
      },
      previewTask: (input: TaskInput) => request<TaskPreview>('/task-drafts/preview', input, true),
      startTask: (input: TaskInput) => request<EmployeeTask | TaskAccepted>('/tasks', input),
      cancelTask: (id: string) =>
        request<EmployeeTask>(`/tasks/${encodeURIComponent(id)}/cancellations`, {}),
      continueTask: (id: string, input: TaskInput) =>
        request<EmployeeTask | TaskAccepted>(
          `/tasks/${encodeURIComponent(id)}/continuations`,
          input,
        ),
      artifact: (id: string) => request<Artifact>(`/artifacts/${encodeURIComponent(id)}`),
      templates: () => list<Template>('/workflow-templates?available=true'),
      listResources: () => list<Resource>('/resources'),
      recommend: (intent: string) =>
        request<Template[]>('/workflow-templates/recommendations', { intent }, true),
      flows: () => list<Flow>('/workflow-instances'),
      flow: (id: string) => request<Flow>(`/workflow-instances/${encodeURIComponent(id)}`),
      startFlow: (input: FlowInput) => request<Flow>('/workflow-instances', input),
      reconcileDispatch: (id: string, operation_id: string) =>
        request<Flow>(`/workflow-instances/${encodeURIComponent(id)}/dispatch-reconciliations`, {
          operation_id,
        }),
      resubmit: (id: string, material_ref: string, expected_version: number) =>
        request<Flow>(`/workflow-instances/${encodeURIComponent(id)}/resubmissions`, {
          material_ref,
          expected_version,
        }),
      todos: () => list<Todo>('/todos'),
      review: (id: string, material_version: number, action: 'APPROVE' | 'RETURN', reason = '') =>
        request<Flow>(`${approval(id)}/decisions`, { material_version, action, reason }),
      snapshot: async (): Promise<Snapshot> => {
        const [resources, bindings, approvals, operations] = await Promise.allSettled([
          list<Resource>('/resources'),
          list<Binding>('/delivery-bindings'),
          list<Approval>('/approvals'),
          list<Operation>('/operations'),
        ]);
        const failedShards: Snapshot['failedShards'] = {};
        function items<T>(shard: keyof SnapshotLists, reply: PromiseSettledResult<T[]>): T[] {
          if (reply.status === 'fulfilled') return reply.value;
          failedShards[shard] = reply.reason instanceof Error ? reply.reason.message : '读取失败';
          return [];
        }
        return {
          resources: items('resources', resources),
          bindings: items('bindings', bindings),
          approvals: items('approvals', approvals),
          operations: items('operations', operations),
          failedShards,
        };
      },
      pendingRegistration: () => pendingRegistration && copyRegistration(pendingRegistration),
      async register(input: Omit<Resource, 'id'>) {
        if (registering) throw new Error('已有资源登记正在提交，请稍候。');
        if (pendingRegistration && JSON.stringify(input) !== JSON.stringify(pendingRegistration)) {
          throw new UnknownMutationError('上一笔资源登记结果未确认，请先重试原请求。');
        }
        const original = copyRegistration(input);
        registering = true;
        try {
          const created = await request<Resource>('/resources', original);
          pendingRegistration = undefined;
          return created;
        } catch (error) {
          if (error instanceof UnknownMutationError) pendingRegistration = original;
          throw error;
        } finally {
          registering = false;
        }
      },
      bind: (input: Pick<Binding, 'resource_id' | 'environment_ref' | 'lane_key'>) =>
        request<Binding>('/delivery-bindings', input),
      preview: (id: string, input: PlanInput) =>
        request<Plan>(`${binding(id)}/plans/preview`, input, true),
      submit: (id: string, input: PlanInput) =>
        request<Approval>(`${binding(id)}/submissions`, input),
      decide: (id: string, action: 'APPROVE' | 'RETURN', reason = '') =>
        request<Approval>(`${approval(id)}/decisions`, { action, reason }),
      withdraw: (id: string) => request<Approval>(`${approval(id)}/withdrawals`, {}),
      publish: (bindingID: string, approvalID: string) =>
        request<Operation | Accepted>(`${binding(bindingID)}/operations`, {
          approval_id: approvalID,
        }),
      reconcile: (id: string) =>
        request<Operation>(`/operations/${encodeURIComponent(id)}/reconciliations`, {}),
    },
  };
}

function projectPath(id: string) {
  if (!projectIDPattern.test(id)) throw new Error('项目 ID 无效。');
  return `/projects/${id}`;
}
function fixtureTaskPath(id: string) {
  if (!projectIDPattern.test(id)) throw new Error('任务 ID 无效。');
  return `/tasks/${id}`;
}
const projectField = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
function projectRow(value: unknown) {
  if (!isObject(value) || typeof value.id !== 'string' || !projectIDPattern.test(value.id))
    throw new Error('项目接口返回了无效的记录。');
  return { ...value, id: value.id };
}
function projectRecord(value: unknown) {
  const row: Record<string, unknown> & { id: string } = projectRow(value);
  if (!projectField(row.name) || typeof row.description !== 'string')
    throw new Error('项目接口返回了无效的名称或说明。');
  return { id: row.id, name: row.name, description: row.description };
}

export type ProjectPage<T> = { items: T[]; nextCursor: string | null };
type ProjectPageRequest = { cursor?: string; limit?: number; signal?: AbortSignal };
export const PROJECT_PAGE_SIZE = 20;
export const PROJECT_SEARCH_MAX = 256;

export async function connectProjectFixture(token: string, signal?: AbortSignal) {
  const { request } = createControlApi(token, 'v2', '/project-fixture');
  const get = <T>(path: string, signal?: AbortSignal, keepPage = false) =>
    request<T>(path, undefined, false, keepPage, signal);
  const env = await get<Record<string, unknown>>('/environment', signal);
  if (
    env.issuer !== 'https://control-plane.local-target.invalid' ||
    env.audience !== 'control-plane-local-target' ||
    !Array.isArray(env.api_versions) ||
    env.api_versions.length !== 1 ||
    env.api_versions[0] !== 'v2' ||
    !projectField(env.environment_ref)
  ) {
    throw new Error('当前入口不是隔离项目联调环境，已拒绝连接。');
  }
  signal?.throwIfAborted();
  const actor = await get<Record<string, unknown>>('/me', signal);
  if (
    actor.environment_ref !== env.environment_ref ||
    !projectField(actor.employee_id) ||
    !projectField(actor.tenant_id) ||
    typeof actor.expires_at !== 'string' ||
    !(Date.parse(actor.expires_at) > Date.now()) ||
    !Array.isArray(actor.capabilities) ||
    !actor.capabilities.includes('project.list')
  ) {
    throw new Error('项目联调身份无效、已过期或没有项目列表权限。');
  }
  async function readPage<T extends { id: string }>(
    path: string,
    options: ProjectPageRequest,
    parse: (value: unknown) => T,
    query = '',
  ): Promise<ProjectPage<T>> {
    const { cursor, limit = PROJECT_PAGE_SIZE, signal } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error('项目分页大小必须在 1 到 100 之间。');
    if (Array.from(query).length > PROJECT_SEARCH_MAX)
      throw new Error(`项目搜索最多 ${PROJECT_SEARCH_MAX} 个字符。`);
    if (cursor !== undefined && (!cursor.trim() || cursor.length > 2048))
      throw new Error('项目分页游标无效，请返回第一页。');
    const params = new URLSearchParams({ limit: String(limit) });
    if (query) params.set('q', query);
    if (cursor !== undefined) params.set('cursor', cursor);
    const result = await get<{ items: unknown[]; next_cursor: string | null; request_id: string }>(
      `${path}?${params}`,
      signal,
      true,
    );
    const items = result.items.map(parse);
    const nextCursor = result.next_cursor;
    if (
      items.length > limit ||
      new Set(items.map((item) => item.id)).size !== items.length ||
      (nextCursor !== null && (nextCursor.length > 2048 || nextCursor === cursor))
    ) {
      throw localError('CLIENT_RESPONSE_UNREADABLE', result.request_id);
    }
    return { items, nextCursor };
  }
  return {
    employee: actor.employee_id,
    projects: (options: ProjectPageRequest & { query?: string } = {}) =>
      readPage('/projects', options, projectRecord, options.query?.trim()),
    project: async (id: string, signal?: AbortSignal) => {
      const row = projectRecord(await get<unknown>(projectPath(id), signal));
      if (row.id !== id) throw new Error('项目详情与当前项目不匹配。');
      return row;
    },
    tasks: async (id: string, options: ProjectPageRequest = {}) =>
      readPage(`${projectPath(id)}/tasks`, options, (value) => {
        const row: Record<string, unknown> & { id: string } = projectRow(value);
        if (row.project_ref !== id || !projectField(row.stage) || !projectField(row.status))
          throw new Error('任务记录无效或不属于当前项目。');
        return { id: row.id, stage: row.stage, status: row.status };
      }),
    task: async (projectId: string, taskId: string, signal?: AbortSignal) => {
      projectPath(projectId);
      const row: Record<string, unknown> & { id: string } = projectRow(
        await get<unknown>(fixtureTaskPath(taskId), signal),
      );
      const { project_ref, stage, status, execution_mode, operation_id, updated_at } = row;
      if (
        row.id !== taskId ||
        project_ref !== projectId ||
        !projectField(stage) ||
        !projectField(status) ||
        (execution_mode !== 'LOCAL' && execution_mode !== 'BACKGROUND') ||
        !projectField(operation_id) ||
        typeof updated_at !== 'string' ||
        !Number.isFinite(Date.parse(updated_at))
      ) {
        throw new Error('任务详情无效或不属于当前项目。');
      }
      return {
        id: taskId,
        stage,
        status,
        executionMode: execution_mode,
        operationID: operation_id,
        updatedAt: updated_at,
      };
    },
    taskEvents: (taskId: string, options: ProjectPageRequest = {}) =>
      readPage(`${fixtureTaskPath(taskId)}/events`, options, (value) => {
        if (
          !isObject(value) ||
          value.task_id !== taskId ||
          !projectField(value.event_id) ||
          !projectField(value.type) ||
          typeof value.summary !== 'string' ||
          typeof value.sequence !== 'number' ||
          !Number.isSafeInteger(value.sequence) ||
          value.sequence < 1 ||
          typeof value.occurred_at !== 'string' ||
          !Number.isFinite(Date.parse(value.occurred_at))
        ) {
          throw new Error('任务事件无效或不属于当前任务。');
        }
        return {
          id: value.event_id,
          sequence: value.sequence,
          type: value.type,
          summary: value.summary,
          occurredAt: value.occurred_at,
        };
      }),
    services: async (id: string, options: ProjectPageRequest = {}) =>
      readPage(`${projectPath(id)}/services`, options, (value) => {
        if (
          !isObject(value) ||
          value.project_ref !== id ||
          value.kind !== 'SERVICE' ||
          !projectField(value.status)
        )
          throw new Error('服务记录无效或不属于当前项目。');
        return { ...projectRecord(value), status: value.status };
      }),
  };
}
export type ProjectFixtureSession = Awaited<ReturnType<typeof connectProjectFixture>>;

// Only the managed profile provider may supply this policy. Never derive it from a URL field or an API response.
export type ManagedIdentityPolicy = Readonly<{
  origin: string;
  issuer: string;
  tenant: string;
  environment: string;
  profile: string;
}>;
export type ManagedIdentityFacts = Readonly<{
  employee: string;
  tenant: string;
  environment: string;
  profile: string;
  expiresAt: number;
}>;
const managedIdentityAudience = 'control-plane-api';
function managedOrigin(value: string): string | undefined {
  // Reject URL forms with embedded credentials, paths, queries, fragments or ambiguous normalization.
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(value)) return;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (
      url.protocol !== 'https:' ||
      !host.includes('.') ||
      host.endsWith('.localhost') ||
      host.endsWith('.invalid') ||
      /^[0-9.]+$/.test(host)
    )
      return;
    return url.origin;
  } catch {
    return undefined;
  }
}
const managedID = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

/** Read-only authentication facts. Business roles, grants, and task APIs are deliberately not returned. */
export async function verifyManagedOfficeIdentity(
  token: string,
  policy: ManagedIdentityPolicy,
  signal: AbortSignal,
): Promise<ManagedIdentityFacts> {
  signal.throwIfAborted();
  const { tenant, environment, profile } = policy;
  const origin = managedOrigin(policy.origin),
    issuer = managedOrigin(policy.issuer);
  if (
    !origin ||
    !issuer ||
    ![tenant, environment, profile].every(managedID) ||
    ['local-demo', 'local-target'].includes(environment.toLowerCase())
  ) {
    throw new Error('受管身份配置无效，拒绝连接。');
  }
  if (
    typeof token !== 'string' ||
    !token ||
    token.length > 16_384 ||
    !/^[A-Za-z0-9._~+\/-]+=*$/.test(token)
  )
    throw new Error('受管身份凭据无效。');
  const { request } = createControlApi(token, 'v2', origin, { signal, pendingCommands: new Set() });
  const advertised = await request<Record<string, unknown>>('/environment');
  signal.throwIfAborted();
  if (
    typeof advertised.issuer !== 'string' ||
    managedOrigin(advertised.issuer) !== issuer ||
    advertised.audience !== managedIdentityAudience ||
    advertised.environment_ref !== environment ||
    !Array.isArray(advertised.api_versions) ||
    advertised.api_versions.length !== 1 ||
    advertised.api_versions[0] !== 'v2'
  ) {
    throw new Error('受管环境、签发方或受众不匹配，拒绝发送登录凭据。');
  }
  const facts = await request<Record<string, unknown>>('/me');
  signal.throwIfAborted();
  const expiresAt =
    typeof facts.expires_at === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(facts.expires_at)
      ? Date.parse(facts.expires_at)
      : NaN;
  if (
    !managedID(facts.employee_id) ||
    facts.tenant_id !== tenant ||
    facts.environment_ref !== environment ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    throw new Error('受管身份的租户、环境或有效期不匹配，拒绝建立会话。');
  }
  return Object.freeze({ employee: facts.employee_id, tenant, environment, profile, expiresAt });
}
