import type { EmployeeUsageFact, UsageFact, UsagePort } from '../application/ports';
import { diagnosticFrom, type PartitionState } from '../domain/partition';
import { isRecord, isValidId, partitionFromError, requestV2, V2RequestError } from './http';

function isEmployeeUsageFact(
  value: unknown,
): value is Record<string, unknown> & { employee_id: string } {
  if (!isRecord(value) || !isValidId(value.employee_id) || !isRecord(value.metrics)) return false;
  const metrics = value.metrics;
  if (
    !Number.isSafeInteger(metrics.invocation_count) ||
    (metrics.invocation_count as number) < 0 ||
    !Number.isSafeInteger(metrics.unknown_count) ||
    (metrics.unknown_count as number) < 0
  )
    return false;
  if (
    metrics.costs !== undefined &&
    !(
      Array.isArray(metrics.costs) &&
      metrics.costs.every(
        (cost) =>
          isRecord(cost) &&
          (cost.confirmed_amount === null || typeof cost.confirmed_amount === 'string') &&
          (cost.estimated_amount === null || typeof cost.estimated_amount === 'string'),
      )
    )
  )
    return false;
  return true;
}

function toEmployeeUsageFact(
  value: Record<string, unknown> & { employee_id: string },
): EmployeeUsageFact {
  const metrics = value.metrics as Record<string, unknown>;
  const costs =
    Array.isArray(metrics.costs) && isRecord(metrics.costs[0]) ? metrics.costs[0] : undefined;
  return {
    employeeId: value.employee_id,
    ...(typeof value.display_name === 'string' ? { displayName: value.display_name } : {}),
    invocationCount: metrics.invocation_count as number,
    unknownCount: metrics.unknown_count as number,
    ...(typeof costs?.currency === 'string' ? { costCurrency: costs.currency } : {}),
    // 未知结算费用保持 null；绝不显示为 0。
    confirmedCost: typeof costs?.confirmed_amount === 'string' ? costs.confirmed_amount : null,
    estimatedCost: typeof costs?.estimated_amount === 'string' ? costs.estimated_amount : null,
    costUnknownCount:
      typeof metrics.cost_unknown_count === 'number' ? metrics.cost_unknown_count : 0,
  };
}

function isUsageFact(value: unknown): value is Record<string, unknown> & { invocation_id: string } {
  return (
    isRecord(value) &&
    isValidId(value.invocation_id) &&
    (value.settled === undefined || value.settled === null || typeof value.settled === 'string') &&
    (value.reserved === undefined || value.reserved === null || typeof value.reserved === 'string')
  );
}

function toUsageFact(value: Record<string, unknown> & { invocation_id: string }): UsageFact {
  return {
    invocationId: value.invocation_id,
    ...(typeof value.employee_id === 'string' || value.employee_id === null
      ? { employeeId: value.employee_id as string | null }
      : {}),
    ...(typeof value.task_id === 'string' || value.task_id === null
      ? { taskId: value.task_id as string | null }
      : {}),
    ...(typeof value.resource_id === 'string' ? { resourceId: value.resource_id } : {}),
    ...(typeof value.model_ref === 'string' ? { modelRef: value.model_ref } : {}),
    ...(typeof value.unit === 'string' ? { unit: value.unit } : {}),
    ...(value.reserved === null || typeof value.reserved === 'string'
      ? { reserved: value.reserved }
      : {}),
    ...(value.settled === null || typeof value.settled === 'string'
      ? { settled: value.settled }
      : {}),
    ...(typeof value.cost === 'string' || value.cost === null ? { cost: value.cost } : {}),
  };
}

const invalidUsage = () =>
  new V2RequestError(0, 'INVALID_USAGE', diagnosticFrom(undefined, 'externalUnknown'));

export function createUsageAdapter(getToken: () => string, fetcher?: typeof fetch): UsagePort {
  return {
    async employeeUsage(
      employeeId,
      from,
      to,
    ): Promise<PartitionState<readonly EmployeeUsageFact[]>> {
      if (!isValidId(employeeId)) {
        return {
          status: 'denied',
          message: '员工标识无效。',
          diagnostic: diagnosticFrom(undefined, 'forbidden'),
        };
      }
      const now = new Date();
      const start = from ?? new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const end = to ?? now.toISOString();
      if (!Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end))) {
        return { status: 'unconnected', message: '用量查询时间范围无效。' };
      }
      const query = new URLSearchParams({ from: start, to: end, subject_ref: employeeId });
      try {
        const reply = await requestV2<unknown>(
          'GET',
          `/api/v2/usage/employees?${query}`,
          getToken(),
          { fetcher },
        );
        const data = reply.data;
        if (!isRecord(data) || !Array.isArray(data.items))
          return partitionFromError(invalidUsage());
        const rows = data.items.filter(isEmployeeUsageFact).map(toEmployeeUsageFact);
        if (rows.length !== data.items.length) return partitionFromError(invalidUsage());
        return { status: 'ready', data: rows };
      } catch (error) {
        return partitionFromError(error);
      }
    },
    async invocation(invocationId): Promise<PartitionState<UsageFact>> {
      if (!isValidId(invocationId)) return { status: 'unconnected', message: '调用编号无效。' };
      try {
        const reply = await requestV2<unknown>(
          'GET',
          `/api/v2/usage/invocations/${encodeURIComponent(invocationId)}`,
          getToken(),
          { fetcher },
        );
        if (!isUsageFact(reply.data)) return partitionFromError(invalidUsage());
        return { status: 'ready', data: toUsageFact(reply.data) };
      } catch (error) {
        return partitionFromError(error);
      }
    },
  };
}
