import type { EmployeeUsageFact, UsageFact, UsagePort } from '../application/ports';
import { diagnosticFrom, type ErrorCategory, type PartitionState } from '../domain/partition';
import {
  nativeGateway,
  type ManagedEmployeeUsageRow,
  type ManagedUsageDetail,
  type ManagedUsagePage,
  type ManagedUsageQuery,
} from './nativeGateway';

const stateCategory: Record<string, ErrorCategory> = {
  unauthenticated: 'unauthenticated',
  forbidden: 'forbidden',
  dependencyUnavailable: 'dependencyUnavailable',
  connectionError: 'network',
  timeout: 'network',
  invalidResponse: 'externalUnknown',
  invalidQuery: 'invalidInput',
  notConnected: 'unconnected',
  usageNotFound: 'unconnected',
  requestFailed: 'externalUnknown',
};

const messages: Record<string, string> = {
  unauthenticated: '会话已失效，请重新登录。',
  forbidden: '当前账号无权读取该用量范围。',
  dependencyUnavailable: '计量服务的后端依赖尚未就绪。',
  connectionError: '无法连接计量服务。',
  timeout: '用量查询超时，请重试。',
  invalidResponse: '用量服务返回了无法识别的数据。',
  invalidQuery: '用量查询条件无效，已拒绝发送。',
  notConnected: '当前运行环境未启用用量查询接口。',
  usageNotFound: '调用编号不存在或对当前账号不可见。',
  requestFailed: '暂时无法读取用量，请重试。',
};

function partition<T>(page: ManagedUsagePage | undefined): PartitionState<T> {
  const state = page?.state ?? 'requestFailed';
  const category = stateCategory[state] ?? 'externalUnknown';
  return {
    status:
      category === 'unauthenticated'
        ? 'sessionExpired'
        : category === 'forbidden'
          ? 'denied'
          : category === 'unconnected'
            ? 'unconnected'
            : 'dependencyError',
    message: messages[state] ?? '暂时无法读取用量，请重试。',
    diagnostic: diagnosticFrom(undefined, category),
  };
}

function isEmployeeRows(
  page: ManagedUsagePage,
): page is { state: 'ready'; items: ManagedEmployeeUsageRow[] } {
  return page.state === 'ready' && 'items' in page && Array.isArray(page.items);
}

function isUsageDetail(page: ManagedUsagePage): page is { state: 'ready' } & ManagedUsageDetail {
  return page.state === 'ready' && 'invocationId' in page;
}

function toEmployeeFact(row: ManagedEmployeeUsageRow): EmployeeUsageFact {
  return {
    employeeId: row.employeeId,
    ...(row.displayName ? { displayName: row.displayName } : {}),
    invocationCount: row.invocationCount,
    unknownCount: row.unknownCount,
    ...(row.costCurrency ? { costCurrency: row.costCurrency } : {}),
    confirmedCost: typeof row.confirmedCost === 'string' ? row.confirmedCost : null,
    estimatedCost: typeof row.estimatedCost === 'string' ? row.estimatedCost : null,
    costUnknownCount: row.costUnknownCount,
    ...(row.asOf ? { asOf: row.asOf } : {}),
  };
}

function toUsageFact(row: ManagedUsageDetail): UsageFact {
  return {
    invocationId: row.invocationId,
    ...(row.employeeId !== undefined ? { employeeId: row.employeeId } : {}),
    ...(row.taskId !== undefined ? { taskId: row.taskId } : {}),
    ...(row.resourceId ? { resourceId: row.resourceId } : {}),
    ...(row.modelRef ? { modelRef: row.modelRef } : {}),
    ...(row.unit ? { unit: row.unit } : {}),
    ...(row.reserved !== undefined ? { reserved: row.reserved } : {}),
    ...(row.settled !== undefined ? { settled: row.settled } : {}),
    ...(row.cost !== undefined ? { cost: row.cost } : {}),
  };
}

// 受管用量只读端口：凭据仅留在原生会话，渲染层不接触 HTTP 或厂商网关。
export function createManagedUsageAdapter(
  generation: string,
  read: (query: ManagedUsageQuery) => Promise<ManagedUsagePage> = (query) =>
    nativeGateway.managedReadUsage(generation, query),
): UsagePort {
  return {
    async employeeUsage(employeeId, from, to) {
      const now = new Date();
      const start = from ?? new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const end = to ?? now.toISOString();
      if (!Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end))) {
        return { status: 'unconnected', message: '用量查询时间范围无效。' };
      }
      try {
        const page = await read({
          mode: 'employees',
          from: start,
          to: end,
          subjectRef: employeeId,
        });
        if (!isEmployeeRows(page)) return partition(page);
        return { status: 'ready', data: page.items.map(toEmployeeFact) };
      } catch {
        return partition(undefined);
      }
    },
    async invocation(invocationId) {
      try {
        const page = await read({ mode: 'invocation', invocationId });
        if (!isUsageDetail(page)) return partition(page);
        return { status: 'ready', data: toUsageFact(page) };
      } catch {
        return partition(undefined);
      }
    },
  };
}
