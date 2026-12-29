export const resourceKinds = { MCP: 'MCP', SKILL: '技能', PLUGIN: '插件', SERVICE: '服务', CODE: '代码', WORKFLOW: '工作流' } as const;
export type ResourceKind = keyof typeof resourceKinds;
export type Resource = { id: string; kind: ResourceKind; name: string; description: string; workflow_ref?: string; plugin_host?: 'HARNESS'|'DIFY'; plugin_scope?: 'PLATFORM'|'SESSION'|'WORKSPACE'; plugin_package_ref?: string; plugin_digest?: string; plugin_compatibility?: string; code_path?: string; related_code_ids?: string[]; test_deployment_ref?: string; production_deployment_ref?: string };
export type Binding = { id: string; resource_id: string; environment_ref: string; lane_key: string; deployment_ref?: string; active_approval_id?: string };
export type PlanInput = { revision_ref: string; endpoint?: string; expected_generation?: number };
export type Plan = PlanInput & { binding_id: string; resource_id: string; environment_ref: string; lane_key: string; deployment_ref?: string; expected_generation: number };
export type Approval = { id: string; plan: Plan; state: 'PENDING' | 'APPROVED' | 'RETURNED' | 'WITHDRAWN'; requester: string; reason?: string };
export type Operation = { id: string; approval_id: string; plan: Plan; state: string; receipts: { target: string; state: string }[] };
export type Actor = { ID: string; Role: string; Scope: { Environment: string; Tenant?:string; Team?:string } };
type SnapshotLists = { resources: Resource[]; bindings: Binding[]; approvals: Approval[]; operations: Operation[] };
export type Snapshot = SnapshotLists & { failedShards: Partial<Record<keyof SnapshotLists, string>> };
type Accepted = {operation_id: string; status: string};
type TaskAccepted = Accepted & {task_id: string};
export type Material = { id: string; name: string };
export type TaskInput = { instruction: string; material_ref: string };
export type TaskPreview = TaskInput & { material_name: string; environment_ref: string; execution_mode: string; output_kind: string; mock: boolean };
export type EmployeeTask = TaskInput & { id: string; owner: string; state: string; parent_id?: string; artifact_id?: string };
export type VersionRef = { id: string; version_id: string; digest: string };
export type ConfirmedTaskInput = {
  kind:'OPEN_TASK'; project_ref?:string; instruction:string; material_refs:VersionRef[];
  execution_mode:'LOCAL'; runtime_config_ref:VersionRef;
  runtime_resources:{kind:'SKILL'|'MCP';resource_ref:VersionRef;tool_keys:string[]}[];
};
const versionDigest=/^sha256:[a-f0-9]{64}$/;
function isTaskVersionRef(value:unknown):value is VersionRef {
  return isObject(value)&&typeof value.id==='string'&&taskLookupID.test(value.id)&&typeof value.version_id==='string'&&taskLookupID.test(value.version_id)&&typeof value.digest==='string'&&versionDigest.test(value.digest);
}
function sameTaskInput(a:unknown,b:unknown):boolean {
  if (a===b) return true;
  if (Array.isArray(a)||Array.isArray(b)) return Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((item,i)=>sameTaskInput(item,b[i]));
  if (!isObject(a)||!isObject(b)) return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(key=>Object.hasOwn(b,key)&&sameTaskInput(a[key],b[key]));
}
// 只有资源选集和工具键允许重排；其他字段（包括材料顺序）仍须完全一致。
function normalizeTaskSelections(value:unknown) {
  if (!Array.isArray(value)) return undefined;
  const seen=new Set<string>();
  const selections=[];
  for (const item of value) {
    if (!isObject(item)||!isTaskVersionRef(item.resource_ref)||seen.has(item.resource_ref.id)||
        !Array.isArray(item.tool_keys)||!item.tool_keys.every(key=>typeof key==='string')||
        new Set(item.tool_keys).size!==item.tool_keys.length) return undefined;
    seen.add(item.resource_ref.id);
    selections.push({...item,resource_ref:item.resource_ref,tool_keys:[...item.tool_keys].sort()});
  }
  return selections.sort((a,b)=>a.resource_ref.id<b.resource_ref.id?-1:a.resource_ref.id>b.resource_ref.id?1:0);
}
function matchesTaskPreview(draft:ConfirmedTaskInput, input:unknown):input is ConfirmedTaskInput {
  if (!isObject(input)) return false;
  const expected=normalizeTaskSelections(draft.runtime_resources);
  const actual=normalizeTaskSelections(input.runtime_resources);
  return expected!==undefined&&actual!==undefined&&
    sameTaskInput({...draft,runtime_resources:expected},{...input,runtime_resources:actual});
}
export type TaskSnapshot = {
  id: string; kind: 'OPEN_TASK' | 'REQUIREMENT' | 'WORKFLOW' | 'DEVELOPMENT'; project_ref: string | null;
  status: string; stage: string; attempt_id: string | null; execution_mode: 'LOCAL' | 'BACKGROUND';
  operation_id: string; material_refs: VersionRef[]; artifact_refs: VersionRef[]; snapshot_sequence: number;
  updated_at: string; allowed_actions: string[];
};
export type TaskLookup = {kind:'task'|'operation'; id:string};
const taskLookupID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
export type SavedTaskReceipt = {taskID:string;operationID?:string}|{taskID?:never;operationID:string};
export function taskOperationFromUnknown(error:unknown):string|undefined {
  const id=error instanceof UnknownMutationError?error.failure?.operation_id:undefined;
  return typeof id==='string'&&taskLookupID.test(id)?id:undefined;
}
export function officeReceiptStore(storage:Pick<Storage,'setItem'|'getItem'|'removeItem'>, actor:Actor) {
  const scope=[actor.Scope.Tenant,actor.Scope.Environment,actor.Scope.Team,actor.Role,actor.ID];
  if(!scope.every(value=>typeof value==='string'&&value.trim()&&value.length<=256)) throw new Error('当前身份缺少完整的回执保存范围。');
  // This namespace is only for the verified local-demo session, never a pilot or production origin.
  const key=`office-receipt:local-demo:v1:${JSON.stringify(scope)}`;
  function parse(value:unknown):SavedTaskReceipt {
    if(!isObject(value)) throw new Error('本机回执编号无效。');
    const {taskID,operationID}=value;
    if(operationID!==undefined&&(typeof operationID!=='string'||!taskLookupID.test(operationID))) throw new Error('本机回执编号无效。');
    if(typeof taskID==='string'&&taskLookupID.test(taskID)) return typeof operationID==='string'?{taskID,operationID}:{taskID};
    if(taskID===undefined&&typeof operationID==='string')return {operationID};
    throw new Error('本机回执编号无效。');
  }
  return {
    read:()=>{const raw=storage.getItem(key);if(raw===null)return undefined;if(raw.length>512)throw new Error('本机回执格式无效。');return parse(JSON.parse(raw));},
    save:(receipt:SavedTaskReceipt)=>storage.setItem(key,JSON.stringify(parse(receipt))),
    clear:()=>storage.removeItem(key),
  };
}
export type TaskEvent = {
  event_id: string; sequence: number; task_id: string; attempt_id: string;
  type: 'STARTED' | 'PROGRESS' | 'ARTIFACT_READY' | 'STATE_CHANGED' | 'CANCEL_REQUESTED';
  occurred_at: string; summary: string; artifact_ref: VersionRef | null;
};
export type Artifact = { id: string; task_id: string; name: string; content: string; mock: boolean };
export type Template = { id: string; version: string; name: string; description: string };
export type WorkspaceLink = { kind: 'DIFY_STUDIO'; state: 'UNCONFIGURED' | 'CONFIGURED'; url?: string };
export type FlowInput = { template_id: string; template_version: string; material_ref: string; title: string };
export type Review = { id: string; group: string; state: string; reason?: string };
export type Flow = FlowInput & { id: string; owner: string; resource_id: string; state: string; material_version: number; reviews: Review[]; history?: {material_ref:string;material_version:number;reviews:Review[]}[]; dispatch_id?: string; dispatch_state?: string; dispatch_receipt?: string };
export type Todo = { flow_id: string; review_id: string; title: string; resource_id: string; group: string; material_version: number };
const labels: Record<string, string> = {
  UNAUTHENTICATED: '开发令牌无效。', FORBIDDEN: '当前角色无权执行此操作。', INVALID_INPUT: '输入无效，请检查字段。',
  NOT_FOUND: '对象不存在或不在当前作用域。', STATE_CONFLICT: '对象状态已变化或有重复记录，请刷新。',
  IDEMPOTENCY_CONFLICT: '请求与原幂等输入不一致。', DEPENDENCY_UNAVAILABLE: '依赖不可用，未能确认结果。',
  INVALID_FORMAT: '请求格式不符合接口契约。', MISSING_PARAMETER: '缺少必填参数或请求头。', INVALID_PARAMETER: '参数取值不合法。',
  INTERNAL_ERROR: '服务内部异常，请联系负责人。', UPSTREAM_INVALID_RESPONSE: '上游响应不符合契约。', UPSTREAM_TIMEOUT: '上游调用超时，执行结果可能未知。',
  SERVICE_CAPACITY_EXHAUSTED: '服务容量不足。', SERVICE_MISCONFIGURED: '服务配置异常，请联系负责人。', QUOTA_EXCEEDED: '可用额度不足。',
};
// Platform unified error specification V1.0. Accept legacy envelopes during rollout,
// but never invent a server request ID or reinterpret a valid SYSTEM error as CLIENT.
const platformErrors: Record<string, readonly [number, 'SYSTEM' | 'BUSINESS', number]> = {
  INTERNAL_ERROR: [10001,'SYSTEM',500], DEPENDENCY_UNAVAILABLE: [10002,'SYSTEM',503],
  UPSTREAM_INVALID_RESPONSE: [10003,'SYSTEM',502], UPSTREAM_TIMEOUT: [10004,'SYSTEM',504],
  SERVICE_CAPACITY_EXHAUSTED: [10005,'SYSTEM',503], SERVICE_MISCONFIGURED: [10006,'SYSTEM',500],
  INVALID_INPUT: [30001,'BUSINESS',400], INVALID_FORMAT: [30002,'BUSINESS',400],
  MISSING_PARAMETER: [30003,'BUSINESS',400], INVALID_PARAMETER: [30004,'BUSINESS',400],
  UNAUTHENTICATED: [30101,'BUSINESS',401], FORBIDDEN: [30102,'BUSINESS',403],
  NOT_FOUND: [30201,'BUSINESS',404], STATE_CONFLICT: [30202,'BUSINESS',409],
  IDEMPOTENCY_CONFLICT: [30203,'BUSINESS',409], QUOTA_EXCEEDED: [30301,'BUSINESS',429],
};
// V1.1 registered synchronous codes. Stream-only and local errors are not HTTP errors.
const registeredHttpErrors = new Set([
  400001, 400002, 400003, 400004, 401001, 401002, 403001, 404001, 404002,
  409001, 409002, 412001, 429001, 429002, 429003, 429004,
  500001, 500002, 502001, 503001, 503002, 503003, 503004, 504001,
]);
export class RequestError extends Error {
  constructor(readonly code: string | number | undefined, readonly error_id: number | undefined, readonly error_type: 'SYSTEM' | 'BUSINESS' | 'CLIENT', message: string,
    readonly status?: number, readonly request_id?: string, readonly diagnostic_id?: string, readonly operation_id?: string, readonly allow?: string) { super(message); }
}
export class TaskEventRecoveryError extends Error {
  constructor(cause:unknown) {
    super('无法从任务快照恢复事件。', {cause});
  }
}
export class UnknownMutationError extends Error {
  constructor(message: string, readonly failure?: RequestError) { super(message); }
}
function localError(code: 'CLIENT_RESPONSE_NOT_RECEIVED' | 'CLIENT_RESPONSE_UNREADABLE', requestID?: string): RequestError {
  const id = crypto.randomUUID();
  const number = code === 'CLIENT_RESPONSE_NOT_RECEIVED' ? 902002 : 902003;
  return new RequestError(number, number, 'CLIENT',
    (code === 'CLIENT_RESPONSE_NOT_RECEIVED' ? '未收到控制面 API 的有效响应。' : '控制面 API 响应不符合契约。') +
    (requestID ? ` 请求 ID：${requestID}` : ` 本地诊断编号：${id}`), undefined, requestID, requestID ? undefined : id);
}
function parsePlatformError(reply: Response, payload: any): RequestError {
  const entry = typeof payload?.code === 'string' && Object.hasOwn(platformErrors,payload.code) ? platformErrors[payload.code] : undefined;
  const id = reply.headers.get('X-Request-ID') ?? undefined;
  const problemType = reply.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'application/problem+json';
  const operationID = typeof payload?.operation_id === 'string' ? payload.operation_id : undefined;
  if (problemType && id && payload?.request_id === id && payload.status === reply.status &&
      typeof payload.title === 'string' && payload.title.trim() && typeof payload.detail === 'string' && payload.detail.trim() &&
      registeredHttpErrors.has(payload.error_id) && Math.floor(payload.error_id / 1000) === reply.status &&
      !Object.hasOwn(payload, 'code') && !Object.hasOwn(payload, 'error_type')) {
    return new RequestError(payload.error_id, payload.error_id, reply.status >= 500 ? 'SYSTEM' : 'BUSINESS',
      `${payload.detail} 请求 ID：${id}`, reply.status, id, undefined, operationID);
  }
  if (!entry || entry[2] !== reply.status || payload.status !== reply.status || typeof payload.title !== 'string' ||
      !id || payload.request_id !== id || !problemType ||
      (payload.error_id !== undefined || payload.error_type !== undefined) &&
        (payload.error_id !== entry[0] || payload.error_type !== entry[1])) {
    return localError('CLIENT_RESPONSE_UNREADABLE',id);
  }
  const requestID = id ?? payload.request_id;
  return new RequestError(payload.code,entry[0],entry[1],(labels[payload.code] ?? `API 请求失败（${payload.code}）。`) + (requestID ? ` 请求 ID：${requestID}` : ''),reply.status,requestID,undefined,typeof payload.operation_id === 'string' ? payload.operation_id : undefined);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isEnvelope(value: unknown): value is {code:number;message:string;data:unknown} {
  return isObject(value) && Object.keys(value).length === 3 && Object.hasOwn(value,'data') &&
    typeof value.code === 'number' && Number.isInteger(value.code) && typeof value.message === 'string' && value.message.trim().length > 0;
}
const listPaths = new Set(['/resources','/delivery-bindings','/approvals','/operations','/tasks','/task-materials',
  '/workflow-templates','/workflow-templates/recommendations','/workflow-instances','/todos']);
const projectIDPattern = /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,127}$/;

export type OfficeSessionScope = {signal:AbortSignal; pendingCommands:Set<string>};
export type TaskRecoveryBinding = {tenant:string;environment:string;employee:string;profile:string};
type TaskSubmission = {submission:{input:ConfirmedTaskInput;preview_digest:string}};
export type TaskContinuationSource = {parent_task_id:string;artifact_refs:VersionRef[]};
type ContinuationSubmission = TaskSubmission & {artifact_refs:VersionRef[]};
type RecoveryCommand = {version:2;body:TaskSubmission} |
  {version:3;kind:'TASK_CONTINUATION';parentTaskID:string;body:ContinuationSubmission};
type RecoveryMetadata = {binding:TaskRecoveryBinding;key:string;reservedAt:number;replayUntil:number};
export type TaskRecoveryRecord = RecoveryCommand & RecoveryMetadata;

function validContinuationRefs(value:unknown):value is VersionRef[] {
  return Array.isArray(value)&&value.length>0&&value.length<=100&&
    value.every(ref=>isTaskVersionRef(ref)&&Object.keys(ref).length===3)&&
    new Set(value.map(ref=>JSON.stringify([ref.id,ref.version_id,ref.digest]))).size===value.length;
}
function recoveryPath(command:RecoveryCommand) {
  return command.version===2?'/tasks':`/tasks/${encodeURIComponent(command.parentTaskID)}/continuations`;
}
export interface TaskRecoveryStore {
  // Implementations must use approved protected storage. Reserve is atomic, and
  // resolves true only after durable persistence; remove is compare-and-remove by key.
  reserve(record:TaskRecoveryRecord):Promise<boolean>;
  read(binding:TaskRecoveryBinding):Promise<unknown>;
  remove(binding:TaskRecoveryBinding,key:string):Promise<void>;
}
// The managed profile must supply a verified safe window for this endpoint,
// already reduced for clock skew and transport latency. There is no default.
export type TaskRecoveryOptions = {
  binding:TaskRecoveryBinding;store:TaskRecoveryStore;replayWindowMs:number;
  // 仅由已验证的隔离试点会话注入；13 不继承普通建单的恢复窗口。
  continuationPilot?:{replayWindowMs:number};
};
class TaskRecoveryRecordError extends Error {}
export function controlApi(token: string, version: 'v1' | 'v2' = 'v2', scope?:OfficeSessionScope, recovery?:TaskRecoveryOptions) {
  return createControlApi(token, version, '', scope, recovery).office;
}

function createControlApi(token: string, version: 'v1' | 'v2', prefix = '', scope?:OfficeSessionScope, recovery?:TaskRecoveryOptions) {
  // The default adapter holds uncertain mutation keys in memory only.
  const recoveryBinding=recovery&&{...recovery.binding};
  const recoveryStore=recovery?.store;
  const replayWindowMs=recovery?.replayWindowMs??0;
  const continuationWindow=recovery?.continuationPilot?.replayWindowMs;
  const validWindow=(value:number)=>Number.isSafeInteger(value)&&value>0&&Number.isSafeInteger(Date.now()+value);
  let recovering=false;
  if(recovery&&(!recoveryBinding||!recoveryStore||!scope||version!=='v2'||![recoveryBinding.tenant,recoveryBinding.environment,recoveryBinding.employee,recoveryBinding.profile].every(value=>typeof value==='string'&&value.trim()&&value.length<=256))) throw new Error('任务恢复缺少受信任的办公会话范围。');
  if(recovery&&!validWindow(replayWindowMs)) throw new Error('当前环境未配置有效的任务幂等恢复窗口。');
  if(recovery?.continuationPilot&&(continuationWindow===undefined||!validWindow(continuationWindow))) {
    throw new Error('当前试点未配置有效的续改幂等恢复窗口。');
  }
  const pending = new Map<string, string>();
  const activeWrites = new Set<string>();
  let pendingRegistration: Omit<Resource, 'id'> | undefined;
  let registering = false;
  function copyRegistration(input: Omit<Resource, 'id'>): Omit<Resource, 'id'> {
    return {...input, ...(input.related_code_ids ? {related_code_ids:[...input.related_code_ids]} : {})};
  }
  function clearPending(signature:string) {
    const key=pending.get(signature);
    if (key) scope?.pendingCommands.delete(key);
    pending.delete(signature);
  }
  async function request<T>(path: string, body?: object, readonly = false, keepPage = false, signal?:AbortSignal,
    strictTaskReceipt=false, originalKey?:{value:string;replay:boolean;continuationParent?:string}): Promise<T> {
    scope?.signal.throwIfAborted();
    signal?.throwIfAborted();
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const signature = `${path}\n${serialized}`;
    const mutation = serialized !== undefined && !readonly;
    if (scope && mutation && activeWrites.has(signature)) throw new Error('同一操作正在提交，请等待回执。');
    const retrying = mutation && (pending.has(signature)||originalKey?.replay===true);
    const headers = new Headers({ Accept: 'application/json, application/problem+json' });
    if (version !== 'v2' || path !== '/environment') headers.set('Authorization', `Bearer ${token}`);
    if (serialized !== undefined) {
      headers.set('Content-Type', 'application/json');
      if (!readonly) {
        const existing=pending.get(signature);
        if(existing&&originalKey&&existing!==originalKey.value) throw new Error('原请求标识与当前恢复记录不一致。');
        const key = existing ?? originalKey?.value ?? crypto.randomUUID();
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
      const requestSignal = signals.length===1 ? signals[0] : AbortSignal.any(signals);
      const reply = await fetch(`${prefix}/api/${version}${path}`, {
        method: serialized === undefined ? 'GET' : 'POST', headers, body: serialized,
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: requestSignal,
      });
      requestSignal.throwIfAborted();
      const id = reply.headers.get('X-Request-ID')?.trim() || undefined;
      if (version === 'v2' && reply.status === 405) {
        const allow = reply.headers.get('Allow');
        const noStore = reply.headers.get('Cache-Control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store');
        if (!id || !allow?.trim() || !noStore || await reply.text().catch(() => null) !== '') {
          throw localError('CLIENT_RESPONSE_UNREADABLE', id);
        }
        throw new RequestError(undefined, undefined, 'BUSINESS', `该接口不支持当前请求方法。 请求 ID：${id}`, 405, id, undefined, undefined, allow);
      }
      const payload = await reply.json().catch(() => null);
      requestSignal.throwIfAborted();
      let result: any = payload;
      if (version === 'v2') {
        const invalid = () => localError('CLIENT_RESPONSE_UNREADABLE', id);
        if (!id || reply.headers.get('Content-Type')?.split(';',1)[0].trim().toLowerCase() !== 'application/json' || !isEnvelope(payload)) throw invalid();
        if (!reply.ok) {
          if (payload.data !== null || !registeredHttpErrors.has(payload.code) || Math.floor(payload.code / 1000) !== reply.status) throw invalid();
          const original = reply.headers.get('X-Operation-ID');
          const operationID = original && /^[A-Za-z0-9_.:-]{1,128}$/.test(original) ? original : undefined;
          throw new RequestError(payload.code,payload.code,reply.status >= 500 ? 'SYSTEM' : 'BUSINESS',`${payload.message} 请求 ID：${id}`,reply.status,id,undefined,operationID);
        }
        if (payload.code !== 0 || payload.message !== 'success' || !isObject(payload.data)) throw invalid();
        result = payload.data;
        if (strictTaskReceipt && (reply.status!==202 || typeof result.task_id!=='string' || !taskLookupID.test(result.task_id) || result.task_id===result.operation_id)) throw invalid();
        if(originalKey?.continuationParent&&(result.status!=='QUEUED'||result.task_id===originalKey.continuationParent||
           typeof result.operation_id!=='string'||!taskLookupID.test(result.operation_id))) throw invalid();
        if (reply.status === 202) {
          const operationID = result.operation_id;
          if (typeof operationID !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(operationID) ||
              typeof result.status !== 'string' || !result.status.trim()) throw invalid();
          const suffix = encodeURIComponent(operationID);
          const location = reply.headers.get('Location');
          const taskCommand = path === '/tasks' || /^\/tasks\/[^/]+\/continuations$/.test(path);
          const operationLocation = `/api/v2/${taskCommand ? 'task-operations' : 'operations'}/${suffix}`;
          const legacyTaskLocation = taskCommand && result.id === operationID && !Object.hasOwn(result,'task_id') && location === `/api/v2/tasks/${suffix}`;
          if (location !== operationLocation && !legacyTaskLocation) throw invalid();
          if (taskCommand && !legacyTaskLocation && (typeof result.task_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(result.task_id))) throw invalid();
        } else if (reply.status === 201) {
          const location = reply.headers.get('Location');
          if (typeof result.id !== 'string' || !result.id.trim() || !location?.startsWith('/api/v2/') || !location.endsWith('/'+encodeURIComponent(result.id))) throw invalid();
        }
        const pathname = path.split('?')[0];
        if ((serialized === undefined || readonly) && (keepPage || listPaths.has(pathname))) {
          if (!Array.isArray(result.items) || !Object.hasOwn(result,'next_cursor') ||
              (result.next_cursor !== null && (typeof result.next_cursor !== 'string' || !result.next_cursor.trim()))) throw invalid();
          if (keepPage) result = {items:result.items, next_cursor:result.next_cursor, request_id:id};
          else {
            if (result.next_cursor !== null) throw invalid();
            result = result.items;
          }
        }
      } else if (!reply.ok) {
        throw parsePlatformError(reply,payload);
      }
      if (result === null || typeof result !== 'object' ||
          (serialized !== undefined && !readonly && !(version === 'v2' && reply.status === 202) &&
            (typeof result.id !== 'string' || !result.id.trim()))) {
        throw localError('CLIENT_RESPONSE_UNREADABLE', id);
      }
      clearPending(signature);
      return result as T;
    } catch (error) {
      const failure = error instanceof RequestError ? error : localError('CLIENT_RESPONSE_NOT_RECEIVED');
      // A key conflict says nothing about the previous operation under that key.
      const keyConflict = failure.error_id === 409002 || failure.error_id === 30203;
      if (failure.error_type === 'BUSINESS' && !retrying && !(mutation && (keyConflict || failure.operation_id))) {
        clearPending(signature); throw failure;
      }
      // A rejection of a retry cannot establish the outcome of the earlier request.
      // Keep its original key until the server returns a successful receipt.
      if (mutation) throw new UnknownMutationError(failure.message + (failure.operation_id
        ? ` 结果未确认；请在原环境核对操作 ${failure.operation_id}。`
        : ' 结果未确认；可保持输入不变重试。'),failure);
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
      const target: string = cursor === null ? path : `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`;
      const result = await request<{items:T[]; next_cursor:string|null; request_id:string}>(target, undefined, false, true);
      items.push(...result.items);
      cursor = result.next_cursor;
      if (cursor === null) return items;
      if (seen.has(cursor)) throw localError('CLIENT_RESPONSE_UNREADABLE', result.request_id);
      seen.add(cursor);
      if (page === 19) throw new Error(`列表超出当前桌面聚合上限，请缩小查询范围。 请求 ID：${result.request_id}`);
    }
    return items;
  }
  async function finishRecovery(command:RecoveryCommand,key:string,replay:boolean,signal?:AbortSignal) {
    let receipt:TaskAccepted;
    try {
      receipt=await request<TaskAccepted>(recoveryPath(command),command.body,false,false,signal,true,
        {value:key,replay,continuationParent:command.version===3?command.parentTaskID:undefined});
    }
    catch(error){
      if(!replay&&error instanceof RequestError&&error.error_type==='BUSINESS') {
        try{await recoveryStore!.remove({...recoveryBinding!},key);}catch{/* Keep the original record when cleanup is unavailable. */}
      }
      throw error;
    }
    try{await recoveryStore!.remove({...recoveryBinding!},key);}
    catch{return {...receipt,recoveryCleanupPending:true as const};}
    return receipt;
  }
  async function readRecovery(signal?:AbortSignal) {
    if(!recoveryStore||!recoveryBinding)throw new Error('当前未配置受保护的任务恢复存储。');
    scope?.signal.throwIfAborted();signal?.throwIfAborted();
    const record=await recoveryStore.read({...recoveryBinding});
    scope?.signal.throwIfAborted();signal?.throwIfAborted();
    if(record===undefined)return undefined;
    if(!isObject(record)||!sameTaskInput(record.binding,recoveryBinding))throw new TaskRecoveryRecordError('原提交记录损坏或不属于当前身份与环境。');
    if(record.version!==2&&record.version!==3)throw new TaskRecoveryRecordError('原提交记录没有可验证的恢复期限；不会重发，请通过原编号或管理员核对。');
    const isContinuation=record.version===3;
    const windowMs=isContinuation?continuationWindow:replayWindowMs;
    if(windowMs===undefined)throw new TaskRecoveryRecordError('当前会话未启用续改恢复；不会重发。');
    if(typeof record.key!=='string'||
       !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.key)||
       !isObject(record.body)||!isObject(record.body.submission)||Object.keys(record.body.submission).length!==2||
       Object.keys(record).length!==(isContinuation?8:6)||
       Object.keys(record.body).length!==(isContinuation?2:1))throw new TaskRecoveryRecordError('原提交记录损坏或不属于当前身份与环境。');
    if(isContinuation&&(record.kind!=='TASK_CONTINUATION'||typeof record.parentTaskID!=='string'||
       !taskLookupID.test(record.parentTaskID)||!validContinuationRefs(record.body.artifact_refs))) {
      throw new TaskRecoveryRecordError('原续改记录的命令、父任务或成果版本无效；不会重发。');
    }
    const {reservedAt,replayUntil}=record;
    const now=Date.now();
    if(typeof reservedAt!=='number'||!Number.isSafeInteger(reservedAt)||reservedAt<=0||typeof replayUntil!=='number'||!Number.isSafeInteger(replayUntil)||
       replayUntil<=reservedAt||now<reservedAt||now>=replayUntil||now-reservedAt>=windowMs)throw new TaskRecoveryRecordError('原提交不在可验证的幂等恢复窗口内；不会重发，请通过原编号或管理员核对。');
    const {input,preview_digest:digest}=record.body.submission;
    if(typeof digest!=='string'||!versionDigest.test(digest)||!isObject(input)||input.kind!=='OPEN_TASK'||input.execution_mode!=='LOCAL'||typeof input.instruction!=='string'||
       !Array.isArray(input.material_refs)||!input.material_refs.every(isTaskVersionRef)||!isTaskVersionRef(input.runtime_config_ref)||!Array.isArray(input.runtime_resources)||
       !input.runtime_resources.every(row=>isObject(row)&&(row.kind==='SKILL'||row.kind==='MCP')&&isTaskVersionRef(row.resource_ref)&&Array.isArray(row.tool_keys)&&row.tool_keys.every(key=>typeof key==='string')))throw new TaskRecoveryRecordError('原提交内容无效，不会发送请求。');
    return {command:structuredClone(record) as TaskRecoveryRecord,deadline:Math.min(replayUntil,reservedAt+windowMs)};
  }
  async function resumeRecovery(signal?:AbortSignal, expected?:NonNullable<Awaited<ReturnType<typeof readRecovery>>>) {
    if(recovering)throw new Error('正在处理原提交，请先等待回执。');
    recovering=true;
    try {
      const record=await readRecovery(signal);
      if(expected&&(!record||record.deadline!==expected.deadline||
          JSON.stringify(record.command)!==JSON.stringify(expected.command)))throw new Error('原提交记录已变化；不会重发，请刷新后核对。');
      if(!record)return undefined;
      // Recheck immediately before sending, even if the caller inspected it earlier.
      const now=Date.now();
      const {command}=record;
      if(now<command.reservedAt||now>=record.deadline)throw new TaskRecoveryRecordError('原提交不在可验证的幂等恢复窗口内；不会重发，请通过原编号或管理员核对。');
      return await finishRecovery(command,command.key,true,signal);
    } finally{recovering=false;}
  }
  function requireContinuationPilot() {
    if(continuationWindow===undefined||!recoveryStore||!recoveryBinding) throw new Error('当前会话未启用受保护的续改试点。');
    return continuationWindow;
  }
  async function lookupConfirmedContinuation(
    {parentTaskID,operationID,taskID}:{parentTaskID:string;operationID:string;taskID?:string}, signal?:AbortSignal,
  ) {
    requireContinuationPilot();
    if(typeof parentTaskID!=='string'||!taskLookupID.test(parentTaskID)||typeof operationID!=='string'||
       !taskLookupID.test(operationID)||
       (taskID!==undefined&&(typeof taskID!=='string'||!taskLookupID.test(taskID)||taskID===parentTaskID||taskID===operationID))) {
      throw new Error('原续改的父任务、操作或新任务编号无效。');
    }
    const operation=await request<Record<string,unknown>>(`/task-operations/${encodeURIComponent(operationID)}`,undefined,false,false,signal);
    const child=operation.task_id;
    if(operation.id!==operationID||typeof child!=='string'||!taskLookupID.test(child)||child===parentTaskID||
       child===operationID||(taskID!==undefined&&child!==taskID)||typeof operation.status!=='string'||!operation.status.trim()) {
      throw new Error('原续改操作与新根任务不匹配。');
    }
    const task=await request<TaskSnapshot>(`/tasks/${encodeURIComponent(child)}`,undefined,false,false,signal);
    if(task.id!==child||task.operation_id!==operationID||typeof task.status!=='string'||!task.status.trim()) {
      throw new Error('新根任务快照与原续改操作不匹配。');
    }
    return task;
  }
  async function submitPrepared(command:RecoveryCommand,expiresAt:string,signature:string,signal?:AbortSignal) {
    const windowMs=command.version===3?requireContinuationPilot():replayWindowMs;
    if(!recoveryStore||!recoveryBinding) return request<TaskAccepted>(recoveryPath(command),command.body,false,false,signal,true);
    if(recovering)throw new Error('正在恢复原提交，请先等待回执。');
    if(pending.has(signature))throw new Error('请使用原提交恢复，不要重新发起任务。');
    scope?.signal.throwIfAborted();signal?.throwIfAborted();
    const key=crypto.randomUUID();
    const reservedAt=Date.now(),replayUntil=reservedAt+windowMs;
    if(!Number.isSafeInteger(replayUntil))throw new Error('任务幂等恢复窗口无效。');
    recovering=true;
    try {
      const stored=await recoveryStore.reserve({...structuredClone(command),binding:{...recoveryBinding},key,reservedAt,replayUntil});
      if(!stored)throw new Error('当前身份有待核对的原提交，请先恢复。');
      // 持久化完成后再检查会话和时间，确保过期或取消时请求尚未发送。
      const canceled=scope?.signal.aborted||signal?.aborted;
      const now=Date.now(),previewExpired=Date.parse(expiresAt)<=now;
      if(canceled||previewExpired||now<reservedAt||now>=replayUntil){
        try{await recoveryStore.remove({...recoveryBinding},key);}
        catch{throw new Error('本次提交未发送，但本地原请求记录未能清除；不要恢复这条记录或重新交办，请先联系管理员处理。');}
        if(canceled)throw new Error('本次提交已取消，未发送请求。');
        if(previewExpired)throw new Error('任务预览已过期，未发送请求，请重新预览。');
        throw new Error('任务幂等恢复窗口已失效，未发送请求，请重新预览。');
      }
      return await finishRecovery(command,key,false,signal);
    } finally {recovering=false;}
  }
  async function prepareTask(draft:ConfirmedTaskInput,source?:TaskContinuationSource,signal?:AbortSignal) {
    if(version!=='v2')throw new Error('锁版任务预览仅支持控制面 API v2。');
    const input:ConfirmedTaskInput=JSON.parse(JSON.stringify(draft));
    const preview=await request<Record<string,unknown>>('/task-drafts/preview',source?{input,continuation:source}:{input},true,false,signal);
    const {input:confirmedInput,budget,allowed_execution_modes:modes,missing_permissions:missing,blocking_issues:issues,
      expected_outputs:outputs,expires_at:expiresAt,preview_digest:digest,effective_runtime_config_ref:effective}=preview;
    if(!matchesTaskPreview(input,confirmedInput)||!sameTaskInput(preview.continuation,source??null)||
       typeof preview.input_digest!=='string'||!versionDigest.test(preview.input_digest)||
       typeof digest!=='string'||!versionDigest.test(digest)||typeof expiresAt!=='string'||!Number.isFinite(Date.parse(expiresAt))||
       !isObject(budget)||!['AVAILABLE','INSUFFICIENT','UNKNOWN'].includes(String(budget.status))||typeof budget.estimated_units!=='string'||typeof budget.unit!=='string'||
       !Array.isArray(modes)||!modes.every(mode=>mode==='LOCAL'||mode==='BACKGROUND')||!Array.isArray(missing)||!missing.every(item=>typeof item==='string')||
       !Array.isArray(issues)||!issues.every(issue=>isObject(issue)&&typeof issue.kind==='string'&&typeof issue.message==='string')||
       !Array.isArray(outputs)||!outputs.every(item=>typeof item==='string')||(effective!==null&&!isTaskVersionRef(effective))) {
      throw new Error('预览与当前交办内容、续改来源或接口契约不一致，未提交任务。');
    }
    const canConfirm=budget.status==='AVAILABLE'&&modes.includes(input.execution_mode)&&!missing.length&&!issues.length&&isTaskVersionRef(effective);
    const submission={input:confirmedInput,preview_digest:digest};
    const command:RecoveryCommand=source?
      {version:3,kind:'TASK_CONTINUATION',parentTaskID:source.parent_task_id,body:{submission,artifact_refs:source.artifact_refs}}:
      {version:2,body:{submission}};
    const signature=`${recoveryPath(command)}\n${JSON.stringify(command.body)}`;
    let active=false,accepted=false;
    return {
      input:structuredClone(confirmedInput),effectiveRuntimeConfig:effective,expiresAt,budget,missingPermissions:missing,blockingIssues:issues,expectedOutputs:outputs,canConfirm,
      confirm:async (submitSignal?:AbortSignal) => {
        if(!canConfirm)throw new Error('预览存在阻断项，不能提交。');
        if(active||accepted)throw new Error('此预览正在提交或已受理，请勿重复提交。');
        if(Date.parse(expiresAt)<=Date.now()&&!pending.has(signature))throw new Error('任务预览已过期，请重新预览。');
        active=true;
        try {
          const receipt=await submitPrepared(command,expiresAt,signature,submitSignal);
          accepted=true;
          return receipt;
        } finally {active=false;}
      },
    };
  }
  const binding = (id: string) => `/delivery-bindings/${encodeURIComponent(id)}`;
  const approval = (id: string) => `/approvals/${encodeURIComponent(id)}`;
  return {request,list,office:{
    protectedTaskSubmissionEnabled:Boolean(recoveryStore&&recoveryBinding),
    protectedTaskContinuationEnabled:continuationWindow!==undefined,
    actor: () => request<Actor>('/me'),
    environment: () => request<{environment_ref:string} & ({issuer:string;audience:string;api_versions:string[]} | {mode:string;contract_version:string})>('/environment'),
    materials: () => list<Material>('/task-materials'),
    tasks: () => list<EmployeeTask>('/tasks'),
    task: (id:string) => request<EmployeeTask | TaskSnapshot>(`/tasks/${encodeURIComponent(id)}`),
    lookupTask: async ({kind,id}:TaskLookup, signal?:AbortSignal) => {
      if (version!=='v2') throw new Error('任务回查需要控制面 API v2。');
      if (!taskLookupID.test(id)) throw new Error('请输入有效的任务或操作编号。');
      const body=await request<Record<string,unknown>>(`/${kind==='operation'?'task-operations':'tasks'}/${encodeURIComponent(id)}`,undefined,false,false,signal);
      const taskID=kind==='operation'?body.task_id:id;
      const operationID=kind==='operation'?id:body.operation_id;
      if (body.id!==id || typeof body.status!=='string'||!body.status.trim() ||
          typeof taskID!=='string'||!taskLookupID.test(taskID) || typeof operationID!=='string'||!taskLookupID.test(operationID)) {
        throw new Error('回查结果与原编号不匹配，或缺少有效状态。');
      }
      const updatedAt=typeof body.updated_at==='string' && Number.isFinite(Date.parse(body.updated_at))?body.updated_at:undefined;
      return {taskID,operationID,status:body.status,updatedAt};
    },
    lookupTaskArtifacts: async (taskID:string,operationID:string,signal?:AbortSignal) => {
      if (version!=='v2'||!taskLookupID.test(taskID)||!taskLookupID.test(operationID)) throw new Error('任务或操作编号无效。');
      const body=await request<Record<string,unknown>>(`/tasks/${encodeURIComponent(taskID)}`,undefined,false,false,signal);
      if (body.id!==taskID||body.operation_id!==operationID||!Array.isArray(body.artifact_refs)) throw new Error('成果引用与原任务或操作不匹配。');
      const seen=new Set<string>();
      return body.artifact_refs.map((ref:unknown)=>{
        if (!isObject(ref)||typeof ref.id!=='string'||!taskLookupID.test(ref.id)||typeof ref.version_id!=='string'||!ref.version_id.trim()||seen.has(ref.id)) throw new Error('任务返回了无效或重复的成果引用。');
        seen.add(ref.id);
        return {id:ref.id,versionID:ref.version_id};
      });
    },
    readMockArtifact: async (taskID:string,artifactID:string,signal?:AbortSignal) => {
      if (!taskLookupID.test(taskID)||!taskLookupID.test(artifactID)) throw new Error('任务或成果编号无效。');
      const item=await request<Artifact>(`/artifacts/${encodeURIComponent(artifactID)}`,undefined,false,false,signal);
      if (item.id!==artifactID||item.task_id!==taskID||item.mock!==true||typeof item.content!=='string'||typeof item.name!=='string'||!item.name.trim()) throw new Error('成果身份或来源与当前模拟任务不一致。');
      return item;
    },
    taskEvents: async (id:string, position: { after_sequence: number; cursor?: never } | { cursor: string; after_sequence?: never }, limit?: number, signal?:AbortSignal) => {
      if (version !== 'v2') throw new Error('任务事件仅支持控制面 API v2。');
      if (!taskLookupID.test(id)) throw new Error('任务编号无效。');
      const readPage=async (position: { after_sequence: number; cursor?: never } | { cursor: string; after_sequence?: never }) => {
      const query = new URLSearchParams();
      let previous=0;
      if (position.cursor !== undefined) {
        if (!position.cursor.trim() || position.cursor.length>2048) throw new Error('任务事件游标无效。');
        query.set('cursor', position.cursor);
      } else {
        previous=position.after_sequence;
        if (!Number.isSafeInteger(previous) || previous<0) throw new Error('任务事件序号无效。');
        query.set('after_sequence', String(previous));
      }
      if (limit !== undefined) {
        if (!Number.isInteger(limit)||limit<1||limit>100) throw new Error('任务事件分页大小无效。');
        query.set('limit', String(limit));
      }
      const page=await request<{items:TaskEvent[];next_cursor:string|null;request_id:string}>(`/tasks/${encodeURIComponent(id)}/events?${query}`,undefined,false,true,signal);
      const invalid=()=>localError('CLIENT_RESPONSE_UNREADABLE',page.request_id);
      if ((limit!==undefined&&page.items.length>limit) || (page.next_cursor!==null&&(page.next_cursor.length>2048||page.next_cursor===position.cursor))) throw invalid();
      const eventIDs=new Set<string>();
      for (const event of page.items) {
        if (!isObject(event) || event.task_id!==id || typeof event.event_id!=='string'||!event.event_id.trim()||eventIDs.has(event.event_id)||
            !Number.isSafeInteger(event.sequence)||event.sequence<=previous || typeof event.type!=='string'||!event.type.trim() || typeof event.summary!=='string'||
            typeof event.occurred_at!=='string'||!Number.isFinite(Date.parse(event.occurred_at))) throw invalid();
        previous=event.sequence;eventIDs.add(event.event_id);
      }
      return {items:page.items,next_cursor:page.next_cursor};
      };
      try {
        return await readPage(position);
      } catch (error) {
        if (!(error instanceof RequestError)||error.status!==409||error.error_id!==409001) throw error;
        // 只恢复一次；失败后不向用户提供旧游标的原页重试，也不伪造空页。
        try {
          signal?.throwIfAborted();
          const snapshot=await request<TaskSnapshot>(`/tasks/${encodeURIComponent(id)}`,undefined,false,false,signal);
          const water=snapshot.snapshot_sequence;
          if (snapshot.id!==id||!Number.isSafeInteger(water)||water<0) throw new Error('任务快照编号或事件水位无效。');
          return {...await readPage({after_sequence:water}),recovered_from_sequence:water};
        } catch (cause) {
          signal?.throwIfAborted();
          throw new TaskEventRecoveryError(cause);
        }
      }
    },
    previewConfirmedTask: (draft:ConfirmedTaskInput,signal?:AbortSignal)=>prepareTask(draft,undefined,signal),
    previewConfirmedContinuation: (draft:ConfirmedTaskInput,source:TaskContinuationSource,signal?:AbortSignal)=>{
      requireContinuationPilot();
      if(!isObject(source)||Object.keys(source).length!==2||typeof source.parent_task_id!=='string'||
         !taskLookupID.test(source.parent_task_id)||!validContinuationRefs(source.artifact_refs)) {
        throw new Error('续改需要有效的父任务和确切成果版本。');
      }
      return prepareTask(draft,structuredClone(source),signal);
    },
    lookupConfirmedContinuation,
    inspectTaskRecovery:async (signal?:AbortSignal) => {
      if(!recoveryStore||!recoveryBinding)return {state:'UNAVAILABLE'} as const;
      if(recovering)return {state:'BUSY'} as const;
      try {
        const record=await readRecovery(signal);
        if(recovering)return {state:'BUSY'} as const;
        if(!record)return {state:'EMPTY'} as const;
        return {state:'READY',deadline:record.deadline,resume:(submitSignal?:AbortSignal)=>resumeRecovery(submitSignal,record)} as const;
      }catch(error){
        scope?.signal.throwIfAborted();signal?.throwIfAborted();
        if(error instanceof TaskRecoveryRecordError)return {state:'BLOCKED',message:error.message} as const;
        return {state:'UNAVAILABLE'} as const;
      }
    },
    resumeConfirmedTask:(signal?:AbortSignal)=>resumeRecovery(signal),
    previewTask: (input:TaskInput) => request<TaskPreview>('/task-drafts/preview',input,true),
    startTask: (input:TaskInput) => request<EmployeeTask | TaskAccepted>('/tasks',input),
    cancelTask: (id:string) => request<EmployeeTask>(`/tasks/${encodeURIComponent(id)}/cancellations`,{}),
    continueTask: (id:string,input:TaskInput) => {
      if(continuationWindow!==undefined)throw new Error('续改试点必须先锁定来源与预览，再通过受保护入口提交。');
      return request<EmployeeTask | TaskAccepted>(`/tasks/${encodeURIComponent(id)}/continuations`,input);
    },
    artifact: (id:string) => request<Artifact>(`/artifacts/${encodeURIComponent(id)}`),
    templates: () => list<Template>('/workflow-templates?available=true'),
    workspaceLink: () => request<WorkspaceLink>('/workspace-links?kind=DIFY_STUDIO'),
    listResources: () => list<Resource>('/resources'),
    recommend: (intent:string) => request<Template[]>('/workflow-templates/recommendations',{intent},true),
    flows: () => list<Flow>('/workflow-instances'),
    flow: (id:string) => request<Flow>(`/workflow-instances/${encodeURIComponent(id)}`),
    startFlow: (input:FlowInput) => request<Flow>('/workflow-instances',input),
    reconcileDispatch: (id:string, operation_id:string) => request<Flow>(`/workflow-instances/${encodeURIComponent(id)}/dispatch-reconciliations`, {operation_id}),
    resubmit: (id:string,material_ref:string,expected_version:number) => request<Flow>(`/workflow-instances/${encodeURIComponent(id)}/resubmissions`,{material_ref,expected_version}),
    todos: () => list<Todo>('/todos'),
    review: (id:string,material_version:number,action:'APPROVE'|'RETURN',reason='') => request<Flow>(`${approval(id)}/decisions`,{material_version,action,reason}),
    snapshot: async (): Promise<Snapshot> => {
      const [resources, bindings, approvals, operations] = await Promise.allSettled([
        list<Resource>('/resources'), list<Binding>('/delivery-bindings'),
        list<Approval>('/approvals'), list<Operation>('/operations'),
      ]);
      const failedShards: Snapshot['failedShards'] = {};
      function items<T>(shard: keyof SnapshotLists, reply: PromiseSettledResult<T[]>): T[] {
        if (reply.status === 'fulfilled') return reply.value;
        failedShards[shard] = reply.reason instanceof Error ? reply.reason.message : '读取失败';
        return [];
      }
      return {resources:items('resources',resources), bindings:items('bindings',bindings),
        approvals:items('approvals',approvals), operations:items('operations',operations), failedShards};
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
      } finally { registering = false; }
    },
    bind: (input: Pick<Binding, 'resource_id' | 'environment_ref' | 'lane_key'>) => request<Binding>('/delivery-bindings', input),
    preview: (id: string, input: PlanInput) => request<Plan>(`${binding(id)}/plans/preview`, input, true),
    submit: (id: string, input: PlanInput) => request<Approval>(`${binding(id)}/submissions`, input),
    decide: (id: string, action: 'APPROVE' | 'RETURN', reason = '') => request<Approval>(`${approval(id)}/decisions`, {action, reason}),
    withdraw: (id: string) => request<Approval>(`${approval(id)}/withdrawals`, {}),
    publish: (bindingID: string, approvalID: string) => request<Operation | Accepted>(`${binding(bindingID)}/operations`, {approval_id: approvalID}),
    reconcile: (id: string) => request<Operation>(`/operations/${encodeURIComponent(id)}/reconciliations`, {}),
  }};
}

function projectPath(id:string) {
  if (!projectIDPattern.test(id)) throw new Error('项目 ID 无效。');
  return `/projects/${id}`;
}
function fixtureTaskPath(id:string) {
  if (!projectIDPattern.test(id)) throw new Error('任务 ID 无效。');
  return `/tasks/${id}`;
}
const projectField = (value:unknown): value is string => typeof value === 'string' && value.trim().length > 0;
function projectRow(value:unknown) {
  if (!isObject(value) || typeof value.id !== 'string' || !projectIDPattern.test(value.id)) throw new Error('项目接口返回了无效的记录。');
  return {...value, id:value.id};
}
function projectRecord(value:unknown) {
  const row:Record<string,unknown> & {id:string} = projectRow(value);
  if (!projectField(row.name) || typeof row.description !== 'string') throw new Error('项目接口返回了无效的名称或说明。');
  return {id:row.id,name:row.name,description:row.description};
}

export type ProjectPage<T> = {items:T[];nextCursor:string|null};
type ProjectPageRequest = {cursor?:string;limit?:number;signal?:AbortSignal};
export const PROJECT_PAGE_SIZE = 20;
export const PROJECT_SEARCH_MAX = 256;

export async function connectProjectFixture(token:string, signal?:AbortSignal) {
  const {request} = createControlApi(token,'v2','/project-fixture');
  const get = <T,>(path:string, signal?:AbortSignal, keepPage=false) => request<T>(path,undefined,false,keepPage,signal);
  const env = await get<Record<string,unknown>>('/environment',signal);
  if (env.issuer !== 'https://control-plane.local-target.invalid' || env.audience !== 'control-plane-local-target' ||
      !Array.isArray(env.api_versions) || env.api_versions.length !== 1 || env.api_versions[0] !== 'v2' || !projectField(env.environment_ref)) {
    throw new Error('当前入口不是隔离项目联调环境，已拒绝连接。');
  }
  signal?.throwIfAborted();
  const actor = await get<Record<string,unknown>>('/me',signal);
  if (actor.environment_ref !== env.environment_ref || !projectField(actor.employee_id) || !projectField(actor.tenant_id) ||
      typeof actor.expires_at !== 'string' || !(Date.parse(actor.expires_at) > Date.now()) ||
      !Array.isArray(actor.capabilities) || !actor.capabilities.includes('project.list')) {
    throw new Error('项目联调身份无效、已过期或没有项目列表权限。');
  }
  async function readPage<T extends {id:string}>(path:string, options:ProjectPageRequest, parse:(value:unknown)=>T, query=''):Promise<ProjectPage<T>> {
    const {cursor,limit=PROJECT_PAGE_SIZE,signal}=options;
    if (!Number.isInteger(limit) || limit<1 || limit>100) throw new Error('项目分页大小必须在 1 到 100 之间。');
    if (Array.from(query).length>PROJECT_SEARCH_MAX) throw new Error(`项目搜索最多 ${PROJECT_SEARCH_MAX} 个字符。`);
    if (cursor!==undefined && (!cursor.trim() || cursor.length>2048)) throw new Error('项目分页游标无效，请返回第一页。');
    const params=new URLSearchParams({limit:String(limit)});
    if (query) params.set('q',query);
    if (cursor!==undefined) params.set('cursor',cursor);
    const result=await get<{items:unknown[];next_cursor:string|null;request_id:string}>(`${path}?${params}`,signal,true);
    const items=result.items.map(parse);
    const nextCursor=result.next_cursor;
    if (items.length>limit || new Set(items.map(item=>item.id)).size!==items.length ||
        (nextCursor!==null && (nextCursor.length>2048 || nextCursor===cursor))) {
      throw localError('CLIENT_RESPONSE_UNREADABLE',result.request_id);
    }
    return {items,nextCursor};
  }
  return {
    employee:actor.employee_id,
    projects:(options:ProjectPageRequest & {query?:string}={}) => readPage('/projects',options,projectRecord,options.query?.trim()),
    project:async (id:string,signal?:AbortSignal) => {
      const row = projectRecord(await get<unknown>(projectPath(id),signal));
      if (row.id !== id) throw new Error('项目详情与当前项目不匹配。');
      return row;
    },
    tasks:async (id:string,options:ProjectPageRequest={}) => readPage(`${projectPath(id)}/tasks`,options,value=>{
      const row:Record<string,unknown> & {id:string} = projectRow(value);
      if (row.project_ref !== id || !projectField(row.stage) || !projectField(row.status)) throw new Error('任务记录无效或不属于当前项目。');
      return {id:row.id,stage:row.stage,status:row.status};
    }),
    task:async (projectId:string,taskId:string,signal?:AbortSignal) => {
      projectPath(projectId);
      const row:Record<string,unknown> & {id:string} = projectRow(await get<unknown>(fixtureTaskPath(taskId),signal));
      const {project_ref,stage,status,execution_mode,operation_id,updated_at}=row;
      if (row.id!==taskId || project_ref!==projectId || !projectField(stage) || !projectField(status) ||
          (execution_mode!=='LOCAL'&&execution_mode!=='BACKGROUND') || !projectField(operation_id) ||
          typeof updated_at!=='string' || !Number.isFinite(Date.parse(updated_at))) {
        throw new Error('任务详情无效或不属于当前项目。');
      }
      return {id:taskId,stage,status,executionMode:execution_mode,operationID:operation_id,updatedAt:updated_at};
    },
    taskEvents:(taskId:string,options:ProjectPageRequest={}) => readPage(`${fixtureTaskPath(taskId)}/events`,options,value=>{
      if (!isObject(value) || value.task_id!==taskId || !projectField(value.event_id) || !projectField(value.type) ||
          typeof value.summary!=='string' || typeof value.sequence!=='number' || !Number.isSafeInteger(value.sequence) || value.sequence<1 ||
          typeof value.occurred_at!=='string' || !Number.isFinite(Date.parse(value.occurred_at))) {
        throw new Error('任务事件无效或不属于当前任务。');
      }
      return {id:value.event_id,sequence:value.sequence,type:value.type,summary:value.summary,occurredAt:value.occurred_at};
    }),
    services:async (id:string,options:ProjectPageRequest={}) => readPage(`${projectPath(id)}/services`,options,value=>{
      if (!isObject(value) || value.project_ref !== id || value.kind !== 'SERVICE' || !projectField(value.status)) throw new Error('服务记录无效或不属于当前项目。');
      return {...projectRecord(value),status:value.status};
    }),
  };
}
export type ProjectFixtureSession = Awaited<ReturnType<typeof connectProjectFixture>>;

// Only the managed profile provider may supply this policy. Never derive it from a URL field or an API response.
export type ManagedIdentityPolicy = Readonly<{origin:string;issuer:string;tenant:string;environment:string;profile:string}>;
export type ManagedIdentityFacts = Readonly<{employee:string;tenant:string;environment:string;profile:string;expiresAt:number}>;
const managedIdentityAudience='control-plane-api';
function managedOrigin(value:string):string|undefined {
  // Reject URL forms with embedded credentials, paths, queries, fragments or ambiguous normalization.
  if(typeof value!=='string'||!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(value))return;
  try{
    const url=new URL(value);
    const host=url.hostname.toLowerCase().replace(/\.$/,'');
    if(url.protocol!=='https:'||!host.includes('.')||host.endsWith('.localhost')||host.endsWith('.invalid')||/^[0-9.]+$/.test(host))return;
    return url.origin;
  }catch{return undefined;}
}
const managedID=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(value);

/** Read-only authentication facts. Business roles, grants, and task APIs are deliberately not returned. */
export async function verifyManagedOfficeIdentity(token:string,policy:ManagedIdentityPolicy,signal:AbortSignal):Promise<ManagedIdentityFacts> {
  signal.throwIfAborted();
  const {tenant,environment,profile}=policy;
  const origin=managedOrigin(policy.origin),issuer=managedOrigin(policy.issuer);
  if(!origin||!issuer||![tenant,environment,profile].every(managedID)||['local-demo','local-target'].includes(environment.toLowerCase())){
    throw new Error('受管身份配置无效，拒绝连接。');
  }
  if(typeof token!=='string'||!token||token.length>16_384||!/^[A-Za-z0-9._~+\/-]+=*$/.test(token))throw new Error('受管身份凭据无效。');
  const {request}=createControlApi(token,'v2',origin,{signal,pendingCommands:new Set()});
  const advertised=await request<Record<string,unknown>>('/environment');
  signal.throwIfAborted();
  if(typeof advertised.issuer!=='string'||managedOrigin(advertised.issuer)!==issuer||advertised.audience!==managedIdentityAudience||
     advertised.environment_ref!==environment||!Array.isArray(advertised.api_versions)||
     advertised.api_versions.length!==1||advertised.api_versions[0]!=='v2'){
    throw new Error('受管环境、签发方或受众不匹配，拒绝发送登录凭据。');
  }
  const facts=await request<Record<string,unknown>>('/me');
  signal.throwIfAborted();
  const expiresAt=typeof facts.expires_at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(facts.expires_at)?Date.parse(facts.expires_at):NaN;
  if(!managedID(facts.employee_id)||facts.tenant_id!==tenant||facts.environment_ref!==environment||!Number.isFinite(expiresAt)||expiresAt<=Date.now()){
    throw new Error('受管身份的租户、环境或有效期不匹配，拒绝建立会话。');
  }
  return Object.freeze({employee:facts.employee_id,tenant,environment,profile,expiresAt});
}
