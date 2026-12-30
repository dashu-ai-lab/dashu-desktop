import {
  diagnosticFrom,
  errorCategoryFromHttp,
  type DiagnosticInfo,
  type PartitionState,
} from '../domain/partition';
import { isRecord, isValidId } from '../domain/validators';

// D2 白名单：仅这些真实下游已接线的 /api/v2 操作允许由生产客户端发出。
export const V2_READ_WHITELIST: readonly string[] = [
  'GET /api/v2/environment',
  'GET /api/v2/me',
  'GET /api/v2/task-operations/{operation_id}',
  'GET /api/v2/tasks/{task_id}',
  'GET /api/v2/tasks/{task_id}/events',
  'GET /api/v2/resources',
  'GET /api/v2/resources/{resource_id}',
  'GET /api/v2/usage/employees',
  'GET /api/v2/usage/invocations/{invocation_id}',
];

export const V2_WRITE_WHITELIST: readonly string[] = [
  'POST /api/v2/task-drafts/preview',
  'POST /api/v2/tasks',
  'POST /api/v2/tasks/{task_id}/cancellations',
  'POST /api/v2/tasks/{task_id}/continuations',
];

function routePattern(route: string): RegExp {
  const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{[a-z_]+\\\}/g, '[^/]+');
  return new RegExp(`^${escaped}$`);
}

const v2RoutePatterns = [...V2_READ_WHITELIST, ...V2_WRITE_WHITELIST].map(routePattern);

export function isWhitelistedV2(method: string, path: string): boolean {
  if (path.includes('..') || path.includes('//')) return false;
  const route = `${method.toUpperCase()} ${path.split('?')[0]}`;
  return v2RoutePatterns.some((pattern) => pattern.test(route));
}

export class V2RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | string | undefined,
    readonly diagnostic: DiagnosticInfo,
    readonly operationId?: string,
    readonly location?: string,
  ) {
    super(diagnostic.serverRequestId ? `请求失败（${diagnostic.serverRequestId}）` : '请求失败');
  }
}

export type V2Response<T> = {
  data: T;
  diagnostic: DiagnosticInfo;
  location?: string;
  operationId?: string;
};

export type RequestOptions = {
  body?: unknown;
  idempotencyKey?: string;
  ifMatch?: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
};

export {
  isRecord,
  isValidDigest,
  isValidId,
  isValidOrigin,
  isValidUuid,
  isCanonicalPath,
} from '../domain/validators';

// 平台统一错误码与信封解析集中在此，供 v2 白名单适配与既有开发夹具共用。
const legacyLabels: Record<string, string> = {
  UNAUTHENTICATED: '开发令牌无效。',
  FORBIDDEN: '当前角色无权执行此操作。',
  INVALID_INPUT: '输入无效，请检查字段。',
  NOT_FOUND: '对象不存在或不在当前作用域。',
  STATE_CONFLICT: '对象状态已变化或有重复记录，请刷新。',
  IDEMPOTENCY_CONFLICT: '请求与原幂等输入不一致。',
  DEPENDENCY_UNAVAILABLE: '依赖不可用，未能确认结果。',
  INVALID_FORMAT: '请求格式不符合接口契约。',
  MISSING_PARAMETER: '缺少必填参数或请求头。',
  INVALID_PARAMETER: '参数取值不合法。',
  INTERNAL_ERROR: '服务内部异常，请联系负责人。',
  UPSTREAM_INVALID_RESPONSE: '上游响应不符合契约。',
  UPSTREAM_TIMEOUT: '上游调用超时，执行结果可能未知。',
  SERVICE_CAPACITY_EXHAUSTED: '服务容量不足。',
  SERVICE_MISCONFIGURED: '服务配置异常，请联系负责人。',
  QUOTA_EXCEEDED: '可用额度不足。',
};
const platformErrors: Record<string, readonly [number, 'SYSTEM' | 'BUSINESS', number]> = {
  INTERNAL_ERROR: [10001, 'SYSTEM', 500],
  DEPENDENCY_UNAVAILABLE: [10002, 'SYSTEM', 503],
  UPSTREAM_INVALID_RESPONSE: [10003, 'SYSTEM', 502],
  UPSTREAM_TIMEOUT: [10004, 'SYSTEM', 504],
  SERVICE_CAPACITY_EXHAUSTED: [10005, 'SYSTEM', 503],
  SERVICE_MISCONFIGURED: [10006, 'SYSTEM', 500],
  INVALID_INPUT: [30001, 'BUSINESS', 400],
  INVALID_FORMAT: [30002, 'BUSINESS', 400],
  MISSING_PARAMETER: [30003, 'BUSINESS', 400],
  INVALID_PARAMETER: [30004, 'BUSINESS', 400],
  UNAUTHENTICATED: [30101, 'BUSINESS', 401],
  FORBIDDEN: [30102, 'BUSINESS', 403],
  NOT_FOUND: [30201, 'BUSINESS', 404],
  STATE_CONFLICT: [30202, 'BUSINESS', 409],
  IDEMPOTENCY_CONFLICT: [30203, 'BUSINESS', 409],
  QUOTA_EXCEEDED: [30301, 'BUSINESS', 429],
};
export const registeredHttpErrors = new Set([
  400001, 400002, 400003, 400004, 401001, 401002, 403001, 404001, 404002, 409001, 409002, 412001,
  429001, 429002, 429003, 429004, 500001, 500002, 502001, 503001, 503002, 503003, 503004, 504001,
]);

export class RequestError extends Error {
  constructor(
    readonly code: string | number | undefined,
    readonly error_id: number | undefined,
    readonly error_type: 'SYSTEM' | 'BUSINESS' | 'CLIENT',
    message: string,
    readonly status?: number,
    readonly request_id?: string,
    readonly diagnostic_id?: string,
    readonly operation_id?: string,
    readonly allow?: string,
  ) {
    super(message);
  }
}
export class TaskEventRecoveryError extends Error {
  constructor(cause: unknown) {
    super('无法从任务快照恢复事件。', { cause });
  }
}
export class UnknownMutationError extends Error {
  constructor(
    message: string,
    readonly failure?: RequestError,
  ) {
    super(message);
  }
}

export function isEnvelope(
  value: unknown,
): value is { code: number; message: string; data: unknown } {
  return (
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    Object.hasOwn(value, 'data') &&
    typeof value.code === 'number' &&
    Number.isInteger(value.code) &&
    typeof value.message === 'string' &&
    value.message.trim().length > 0
  );
}

export function localError(
  code: 'CLIENT_RESPONSE_NOT_RECEIVED' | 'CLIENT_RESPONSE_UNREADABLE',
  requestID?: string,
): RequestError {
  const id = crypto.randomUUID();
  const number = code === 'CLIENT_RESPONSE_NOT_RECEIVED' ? 902002 : 902003;
  return new RequestError(
    number,
    number,
    'CLIENT',
    (code === 'CLIENT_RESPONSE_NOT_RECEIVED'
      ? '未收到控制面 API 的有效响应。'
      : '控制面 API 响应不符合契约。') +
      (requestID ? ` 请求 ID：${requestID}` : ` 本地诊断编号：${id}`),
    undefined,
    requestID,
    requestID ? undefined : id,
  );
}

export function parsePlatformError(reply: Response, payload: any): RequestError {
  const entry =
    typeof payload?.code === 'string' && Object.hasOwn(platformErrors, payload.code)
      ? platformErrors[payload.code]
      : undefined;
  const id = reply.headers.get('X-Request-ID') ?? undefined;
  const problemType =
    reply.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() ===
    'application/problem+json';
  const operationID = typeof payload?.operation_id === 'string' ? payload.operation_id : undefined;
  if (
    problemType &&
    id &&
    payload?.request_id === id &&
    payload.status === reply.status &&
    typeof payload.title === 'string' &&
    payload.title.trim() &&
    typeof payload.detail === 'string' &&
    payload.detail.trim() &&
    registeredHttpErrors.has(payload.error_id) &&
    Math.floor(payload.error_id / 1000) === reply.status &&
    !Object.hasOwn(payload, 'code') &&
    !Object.hasOwn(payload, 'error_type')
  ) {
    return new RequestError(
      payload.error_id,
      payload.error_id,
      reply.status >= 500 ? 'SYSTEM' : 'BUSINESS',
      `${payload.detail} 请求 ID：${id}`,
      reply.status,
      id,
      undefined,
      operationID,
    );
  }
  if (
    !entry ||
    entry[2] !== reply.status ||
    payload.status !== reply.status ||
    typeof payload.title !== 'string' ||
    !id ||
    payload.request_id !== id ||
    !problemType ||
    ((payload.error_id !== undefined || payload.error_type !== undefined) &&
      (payload.error_id !== entry[0] || payload.error_type !== entry[1]))
  ) {
    return localError('CLIENT_RESPONSE_UNREADABLE', id);
  }
  const requestID = id ?? payload.request_id;
  return new RequestError(
    payload.code,
    entry[0],
    entry[1],
    (legacyLabels[payload.code] ?? `API 请求失败（${payload.code}）。`) +
      (requestID ? ` 请求 ID：${requestID}` : ''),
    reply.status,
    requestID,
    undefined,
    typeof payload.operation_id === 'string' ? payload.operation_id : undefined,
  );
}

export function parseEnvelope<T>(payload: unknown, status: number, serverRequestId?: string): T {
  if (
    !isRecord(payload) ||
    typeof payload.code !== 'number' ||
    typeof payload.message !== 'string'
  ) {
    throw new V2RequestError(status, undefined, diagnosticFrom(serverRequestId, 'externalUnknown'));
  }
  if (payload.code !== 0 && payload.code !== 200) {
    const category = errorCategoryFromHttp(status, payload.code);
    const id = typeof payload.request_id === 'string' ? payload.request_id : undefined;
    throw new V2RequestError(
      status,
      payload.code,
      diagnosticFrom(serverRequestId ?? id, category),
      isValidId(payload.operation_id) ? payload.operation_id : undefined,
    );
  }
  if (!Object.hasOwn(payload, 'data')) {
    throw new V2RequestError(
      status,
      payload.code,
      diagnosticFrom(serverRequestId, 'externalUnknown'),
    );
  }
  return payload.data as T;
}

export async function requestV2<T>(
  method: 'GET' | 'POST',
  path: string,
  token: string,
  options: RequestOptions = {},
): Promise<V2Response<T>> {
  if (!path.startsWith('/api/v2/') || !isWhitelistedV2(method, path)) {
    throw new V2RequestError(0, 'NOT_WHITELISTED', diagnosticFrom(undefined, 'unconnected'));
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  if (options.ifMatch) headers['If-Match'] = options.ifMatch;

  let reply: Response;
  try {
    reply = await (options.fetcher ?? fetch)(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch {
    throw new V2RequestError(
      0,
      undefined,
      diagnosticFrom(undefined, 'network'),
      undefined,
      undefined,
    );
  }
  const serverRequestId = reply.headers.get('X-Request-ID') ?? undefined;
  const location = reply.headers.get('Location') ?? undefined;
  const headerOperationId = reply.headers.get('X-Operation-ID') ?? undefined;
  // 202 持久受理同样使用统一信封，但必须结合 Location 与独立操作编号校验。
  if (reply.status === 202) {
    const payload: unknown = await reply.json().catch(() => undefined);
    const data = parseEnvelope<T>(payload, reply.status, serverRequestId);
    return {
      data,
      diagnostic: diagnosticFrom(serverRequestId, 'externalUnknown'),
      location,
      operationId:
        headerOperationId && isValidId(headerOperationId) ? headerOperationId : undefined,
    };
  }
  if (!reply.ok) {
    let payload: unknown;
    try {
      payload = await reply.json();
    } catch {
      throw new V2RequestError(
        reply.status,
        undefined,
        diagnosticFrom(serverRequestId, errorCategoryFromHttp(reply.status)),
      );
    }
    const code =
      isRecord(payload) && (typeof payload.code === 'number' || typeof payload.code === 'string')
        ? payload.code
        : undefined;
    const operationId =
      isRecord(payload) && isValidId(payload.operation_id) ? payload.operation_id : undefined;
    throw new V2RequestError(
      reply.status,
      code,
      diagnosticFrom(
        isRecord(payload) && typeof payload.request_id === 'string'
          ? payload.request_id
          : serverRequestId,
        errorCategoryFromHttp(reply.status, code),
      ),
      operationId,
      location,
    );
  }
  const payload: unknown = await reply.json();
  return {
    data: parseEnvelope<T>(payload, reply.status, serverRequestId),
    diagnostic: diagnosticFrom(serverRequestId, 'externalUnknown'),
    location,
  };
}

export function partitionFromError(error: unknown): PartitionState<never> {
  const info =
    error instanceof V2RequestError
      ? error.diagnostic
      : diagnosticFrom(undefined, 'externalUnknown');
  if (info.category === 'unauthenticated')
    return { status: 'sessionExpired', message: '会话已失效，请重新登录。', diagnostic: info };
  if (info.category === 'forbidden')
    return { status: 'denied', message: '当前账号无权访问该分区。', diagnostic: info };
  if (info.category === 'dependencyUnavailable')
    return {
      status: 'dependencyError',
      message: '依赖服务暂不可用，结果未确认。',
      diagnostic: info,
    };
  if (info.category === 'unconnected')
    return { status: 'unconnected', message: '该能力当前未接入。', diagnostic: info };
  return { status: 'dependencyError', message: '请求未完成，请按诊断号查证。', diagnostic: info };
}

// 事件游标不可续读时，回到权威快照 sequence 后有界恢复。
export function resolveEventCursor(
  response: { snapshotSequence: number },
  cursor: string | null,
): string | null {
  if (cursor === null) return null;
  return `snapshot:${response.snapshotSequence}`;
}
