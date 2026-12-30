export type ErrorCategory =
  | 'unauthenticated'
  | 'forbidden'
  | 'versionConflict'
  | 'invalidInput'
  | 'resourceState'
  | 'quotaExceeded'
  | 'network'
  | 'runtimeMismatch'
  | 'externalUnknown'
  | 'dependencyUnavailable'
  | 'unconnected';

export type DiagnosticInfo = {
  category: ErrorCategory;
  localDiagnosticId: string;
  serverRequestId?: string;
  traceId?: string;
};

export type PartitionState<T> =
  | { status: 'loading'; message: string }
  | { status: 'ready'; data: T; partial?: boolean; message?: string }
  | { status: 'denied'; message: string; diagnostic: DiagnosticInfo }
  | { status: 'unconnected'; message: string; diagnostic?: DiagnosticInfo }
  | { status: 'dependencyError'; message: string; diagnostic: DiagnosticInfo }
  | { status: 'sessionExpired'; message: string; diagnostic: DiagnosticInfo };

export function localDiagnosticId(): string {
  const random =
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `local-${random.slice(0, 12)}`;
}

export function errorCategoryFromHttp(status: number, code?: number | string): ErrorCategory {
  if (status === 401) return 'unauthenticated';
  if (status === 403 || status === 404) return 'forbidden';
  const text = code === undefined ? '' : String(code);
  if (status === 412 || text === '412001' || text === '409001') return 'versionConflict';
  if (status === 400 || status === 409 || status === 422) return 'invalidInput';
  if (status === 429) return 'quotaExceeded';
  if (status === 503 || status === 502 || status === 504 || text === '503002' || text === '503003')
    return 'dependencyUnavailable';
  if (status === 0) return 'network';
  return 'externalUnknown';
}

export function diagnosticFrom(
  serverRequestId?: string,
  category: ErrorCategory = 'externalUnknown',
  traceId?: string,
): DiagnosticInfo {
  const info: DiagnosticInfo = { category, localDiagnosticId: localDiagnosticId() };
  // 服务端请求号只接受可信响应头；本地编号永不冒充服务端请求号。
  if (serverRequestId && !serverRequestId.startsWith('local-'))
    info.serverRequestId = serverRequestId;
  if (traceId) info.traceId = traceId;
  return info;
}

export const errorCategoryLabels: Record<ErrorCategory, string> = {
  unauthenticated: '未登录或会话已失效',
  forbidden: '无权访问',
  versionConflict: '版本冲突',
  invalidInput: '参数或状态不符合要求',
  resourceState: '资源状态不允许',
  quotaExceeded: '额度或并发受限',
  network: '网络连接异常',
  runtimeMismatch: '本机运行时不匹配',
  externalUnknown: '外部结果未知',
  dependencyUnavailable: '依赖服务暂不可用',
  unconnected: '能力尚未接入',
};

export function diagnosticText(info: DiagnosticInfo): string {
  const label = errorCategoryLabels[info.category];
  const request = info.serverRequestId
    ? `服务端请求号：${info.serverRequestId}`
    : '服务端请求号不可用';
  return `${label}；本地诊断号：${info.localDiagnosticId}；${request}`;
}

export function loadingState<T>(message = '正在读取数据…'): PartitionState<T> {
  return { status: 'loading', message };
}

export function unconnectedState<T>(
  message = '尚未接入对应权威服务，列表数据未读取。',
): PartitionState<T> {
  return { status: 'unconnected', message };
}

export function hasAuthoritativeData<T>(
  state: PartitionState<T> | undefined,
): state is Extract<PartitionState<T>, { status: 'ready' }> {
  return state?.status === 'ready';
}
