import type {
  RuntimeResourceSelection,
  TaskAcceptance,
  TaskEventFact,
  TaskEventPage,
  TaskEventPosition,
  TaskFact,
  TaskInput,
  TaskPort,
  TaskPreview,
  VersionRef,
} from '../application/ports';
import { diagnosticFrom, type DiagnosticInfo, type PartitionState } from '../domain/partition';
import {
  isRecord,
  isValidDigest,
  isValidId,
  partitionFromError,
  requestV2,
  V2RequestError,
} from './http';

type WireVersionRef = { id: string; version_id: string; digest: string };
type WireTaskInput = {
  kind: 'OPEN_TASK' | 'REQUIREMENT';
  project_ref?: string;
  instruction: string;
  material_refs: WireVersionRef[];
  execution_mode: 'LOCAL' | 'BACKGROUND';
  runtime_config_ref: WireVersionRef;
  runtime_resources: { kind: 'SKILL' | 'MCP'; resource_ref: WireVersionRef; tool_keys: string[] }[];
};

function isWireVersionRef(value: unknown): value is WireVersionRef {
  return (
    isRecord(value) &&
    isValidId(value.id) &&
    isValidId(value.version_id) &&
    isValidDigest(value.digest)
  );
}

function toVersionRef(value: WireVersionRef): VersionRef {
  return { id: value.id, versionId: value.version_id, digest: value.digest };
}

function toWireVersionRef(value: VersionRef): WireVersionRef {
  return { id: value.id, version_id: value.versionId, digest: value.digest };
}

function isWireTaskInput(value: unknown): value is WireTaskInput {
  return (
    isRecord(value) &&
    (value.kind === 'OPEN_TASK' || value.kind === 'REQUIREMENT') &&
    (value.project_ref === undefined || isValidId(value.project_ref)) &&
    typeof value.instruction === 'string' &&
    value.instruction.trim().length > 0 &&
    value.instruction.length <= 4096 &&
    Array.isArray(value.material_refs) &&
    value.material_refs.length <= 100 &&
    value.material_refs.every(isWireVersionRef) &&
    (value.execution_mode === 'LOCAL' || value.execution_mode === 'BACKGROUND') &&
    isWireVersionRef(value.runtime_config_ref) &&
    Array.isArray(value.runtime_resources) &&
    value.runtime_resources.length <= 100 &&
    value.runtime_resources.every(
      (item) =>
        isRecord(item) &&
        (item.kind === 'SKILL' || item.kind === 'MCP') &&
        isWireVersionRef(item.resource_ref) &&
        Array.isArray(item.tool_keys) &&
        item.tool_keys.every((key) => typeof key === 'string'),
    )
  );
}

function toWireTaskInput(input: TaskInput): WireTaskInput {
  return {
    kind: input.kind,
    ...(input.projectRef !== undefined ? { project_ref: input.projectRef } : {}),
    instruction: input.instruction,
    material_refs: input.materialRefs.map(toWireVersionRef),
    execution_mode: input.executionMode,
    runtime_config_ref: toWireVersionRef(input.runtimeConfigRef),
    runtime_resources: input.runtimeResources.map((item) => ({
      kind: item.kind,
      resource_ref: toWireVersionRef(item.resourceRef),
      tool_keys: [...item.toolKeys],
    })),
  };
}

function fromWireTaskInput(value: WireTaskInput): TaskInput {
  return {
    kind: value.kind,
    ...(value.project_ref !== undefined ? { projectRef: value.project_ref } : {}),
    instruction: value.instruction,
    materialRefs: value.material_refs.map(toVersionRef),
    executionMode: value.execution_mode,
    runtimeConfigRef: toVersionRef(value.runtime_config_ref),
    runtimeResources: value.runtime_resources.map((item) => ({
      kind: item.kind,
      resourceRef: toVersionRef(item.resource_ref),
      toolKeys: [...item.tool_keys],
    })) as RuntimeResourceSelection[],
  };
}

type WireTaskPreview = {
  input: WireTaskInput;
  input_digest: string;
  budget: { status: string; estimated_units: string; unit: string };
  allowed_execution_modes: string[];
  missing_permissions: string[];
  blocking_issues: { kind: string; message: string }[];
  expected_outputs: string[];
  expires_at: string;
  preview_digest: string;
  continuation: unknown;
  effective_runtime_config_ref: WireVersionRef | null;
};

function isPreview(value: unknown): value is WireTaskPreview {
  return (
    isRecord(value) &&
    isValidDigest(value.input_digest) &&
    isValidDigest(value.preview_digest) &&
    isWireTaskInput(value.input) &&
    isRecord(value.budget) &&
    ['AVAILABLE', 'INSUFFICIENT', 'UNKNOWN'].includes(String(value.budget.status)) &&
    typeof value.budget.estimated_units === 'string' &&
    typeof value.budget.unit === 'string' &&
    Array.isArray(value.allowed_execution_modes) &&
    value.allowed_execution_modes.every((mode) => mode === 'LOCAL' || mode === 'BACKGROUND') &&
    Array.isArray(value.missing_permissions) &&
    value.missing_permissions.every((item) => isValidId(item)) &&
    Array.isArray(value.blocking_issues) &&
    value.blocking_issues.every(
      (item) => isRecord(item) && typeof item.kind === 'string' && typeof item.message === 'string',
    ) &&
    Array.isArray(value.expected_outputs) &&
    value.expected_outputs.every((item) => typeof item === 'string') &&
    typeof value.expires_at === 'string' &&
    Number.isFinite(Date.parse(value.expires_at)) &&
    (value.continuation === null || isRecord(value.continuation)) &&
    (value.effective_runtime_config_ref === null ||
      isWireVersionRef(value.effective_runtime_config_ref))
  );
}

function toPreview(value: WireTaskPreview): TaskPreview {
  const input = fromWireTaskInput(value.input);
  const allowedModes = value.allowed_execution_modes as ('LOCAL' | 'BACKGROUND')[];
  return {
    previewDigest: value.preview_digest,
    inputDigest: value.input_digest,
    confirmedInput: input,
    expiresAt: value.expires_at,
    allowedExecutionModes: allowedModes,
    missingPermissions: value.missing_permissions,
    blockingIssues: value.blocking_issues.map((item) => item.message),
    expectedOutputs: value.expected_outputs,
    budgetStatus: value.budget.status as TaskPreview['budgetStatus'],
    usageEstimate: `${value.budget.estimated_units} ${value.budget.unit}`,
    canConfirm:
      value.budget.status === 'AVAILABLE' &&
      allowedModes.includes(input.executionMode) &&
      !value.missing_permissions.length &&
      !value.blocking_issues.length &&
      value.effective_runtime_config_ref !== null,
  };
}

type WireAcceptance = {
  operation_id: string;
  task_id: string;
  status: string;
  location: string;
};

function isAcceptance(value: unknown): value is WireAcceptance {
  return (
    isRecord(value) &&
    isValidId(value.operation_id) &&
    isValidId(value.task_id) &&
    value.operation_id !== value.task_id &&
    typeof value.status === 'string' &&
    value.location === `/api/v2/task-operations/${encodeURIComponent(value.operation_id)}`
  );
}

type WireTaskFact = {
  id: string;
  status: string;
  stage?: string;
  attempt_id?: string | null;
  snapshot_sequence: number;
};

function isTaskFact(value: unknown): value is WireTaskFact {
  return (
    isRecord(value) &&
    isValidId(value.id) &&
    typeof value.status === 'string' &&
    Number.isSafeInteger(value.snapshot_sequence) &&
    (value.snapshot_sequence as number) >= 0 &&
    (value.attempt_id === undefined || value.attempt_id === null || isValidId(value.attempt_id))
  );
}

function isTaskEventWire(
  value: unknown,
): value is Record<string, unknown> & { event_id: string; sequence: number; type: string } {
  return (
    isRecord(value) &&
    typeof value.event_id === 'string' &&
    value.event_id.trim().length > 0 &&
    Number.isSafeInteger(value.sequence) &&
    (value.sequence as number) >= 1 &&
    typeof value.type === 'string' &&
    value.type.trim().length > 0 &&
    (value.attempt_id === undefined || isValidId(value.attempt_id)) &&
    (value.version === undefined || isValidId(value.version)) &&
    (value.occurred_at === undefined ||
      (typeof value.occurred_at === 'string' && Number.isFinite(Date.parse(value.occurred_at))))
  );
}

function toTaskEventFact(
  value: Record<string, unknown> & { event_id: string; sequence: number; type: string },
): TaskEventFact {
  return {
    eventId: value.event_id,
    sequence: value.sequence,
    type: value.type,
    ...(typeof value.attempt_id === 'string' ? { attemptId: value.attempt_id } : {}),
    ...(typeof value.version === 'string' ? { version: value.version } : {}),
    ...(typeof value.occurred_at === 'string' ? { occurredAt: value.occurred_at } : {}),
  };
}

function isConflict(error: unknown): error is V2RequestError {
  return error instanceof V2RequestError && error.status === 409 && error.code === 409001;
}

function invalidEventDiagnostic(diagnostic?: DiagnosticInfo): V2RequestError {
  return new V2RequestError(
    0,
    'INVALID_EVENTS',
    diagnostic ?? diagnosticFrom(undefined, 'externalUnknown'),
  );
}

export type TaskEventCursorSnapshot = {
  afterSequence: number;
  cursor: string | null;
  seenEventIds: readonly string[];
  latestAttemptId?: string;
  latestVersion?: string;
  lastRecoveredFrom?: number;
};

/** 事件序号/游标续读器：只前进不回退，409/409001 时从权威快照有界恢复一次。 */
export function createTaskEventCursor(getToken: () => string, fetcher?: typeof fetch) {
  let afterSequence = 0;
  let cursor: string | null = null;
  const seen = new Set<string>();
  let latestAttemptId: string | undefined;
  let latestVersion: string | undefined;
  let lastRecoveredFrom: number | undefined;

  async function readPage(taskId: string, position?: TaskEventPosition) {
    const query = new URLSearchParams();
    let lowerBound = afterSequence;
    if (position && 'cursor' in position) {
      if (!position.cursor.trim() || position.cursor.length > 2048) throw invalidEventDiagnostic();
      query.set('cursor', position.cursor);
    } else if (position && 'afterSequence' in position) {
      if (!Number.isSafeInteger(position.afterSequence) || position.afterSequence < 0)
        throw invalidEventDiagnostic();
      lowerBound = position.afterSequence;
      query.set('after_sequence', String(position.afterSequence));
    }
    const suffix = query.size > 0 ? `?${query}` : '';
    const reply = await requestV2<{ items: unknown[]; next_cursor: string | null }>(
      'GET',
      `/api/v2/tasks/${encodeURIComponent(taskId)}/events${suffix}`,
      getToken(),
      { fetcher },
    );
    const data = reply.data;
    if (
      !isRecord(data) ||
      !Array.isArray(data.items) ||
      (data.next_cursor !== null && typeof data.next_cursor !== 'string')
    ) {
      throw invalidEventDiagnostic(reply.diagnostic);
    }
    return {
      items: data.items as unknown[],
      nextCursor: data.next_cursor as string | null,
      lowerBound,
      diagnostic: reply.diagnostic,
    };
  }

  async function readSnapshot(
    taskId: string,
  ): Promise<{ snapshotSequence: number; attemptId?: string; version?: string }> {
    const reply = await requestV2<unknown>(
      'GET',
      `/api/v2/tasks/${encodeURIComponent(taskId)}`,
      getToken(),
      { fetcher },
    );
    const data = reply.data;
    if (
      !isRecord(data) ||
      data.id !== taskId ||
      !Number.isSafeInteger(data.snapshot_sequence) ||
      (data.snapshot_sequence as number) < 0
    ) {
      throw invalidEventDiagnostic(reply.diagnostic);
    }
    return {
      snapshotSequence: data.snapshot_sequence as number,
      ...(typeof data.attempt_id === 'string' ? { attemptId: data.attempt_id } : {}),
      ...(typeof data.version === 'string' ? { version: data.version } : {}),
    };
  }

  function applyPage(
    id: string,
    items: unknown[],
    lowerBound: number,
    snapshot?: { attemptId?: string; version?: string },
  ) {
    const accepted: TaskEventFact[] = [];
    let previous = lowerBound;
    for (const raw of items) {
      if (!isTaskEventWire(raw)) throw invalidEventDiagnostic();
      if (seen.has(raw.event_id) || raw.sequence <= previous) continue;
      if (raw.task_id !== undefined && raw.task_id !== id) continue;
      // 快照声明当前尝试/版本时，旧尝试或旧版本事件不得覆盖已应用的新状态。
      if (
        snapshot?.attemptId &&
        typeof raw.attempt_id === 'string' &&
        raw.attempt_id !== snapshot.attemptId
      )
        continue;
      if (snapshot?.version && typeof raw.version === 'string' && raw.version !== snapshot.version)
        continue;
      seen.add(raw.event_id);
      previous = raw.sequence;
      const fact = toTaskEventFact(raw);
      if (fact.attemptId) latestAttemptId = fact.attemptId;
      if (fact.version) latestVersion = fact.version;
      accepted.push(fact);
    }
    return { accepted, lastSequence: previous };
  }

  let currentTaskId = '';
  const reset = () => {
    afterSequence = 0;
    cursor = null;
    seen.clear();
    latestAttemptId = undefined;
    latestVersion = undefined;
    lastRecoveredFrom = undefined;
    currentTaskId = '';
  };

  return {
    state(): TaskEventCursorSnapshot {
      return {
        afterSequence,
        cursor,
        seenEventIds: [...seen],
        latestAttemptId,
        latestVersion,
        lastRecoveredFrom,
      };
    },
    reset,
    async read(id: string, position?: TaskEventPosition): Promise<PartitionState<TaskEventPage>> {
      if (!isValidId(id)) return { status: 'unconnected', message: '任务编号无效。' };
      if (currentTaskId !== id) {
        reset();
        currentTaskId = id;
      }
      try {
        const start = position ?? (cursor !== null ? { cursor } : { afterSequence });
        let page: Awaited<ReturnType<typeof readPage>>;
        let recoveredFrom: number | undefined;
        let snapshot: Awaited<ReturnType<typeof readSnapshot>> | undefined;
        try {
          page = await readPage(id, start);
        } catch (error) {
          if (!isConflict(error)) throw error;
          // 丢弃失效游标，读取权威快照，只从 snapshot_sequence 有界补读一次。
          cursor = null;
          snapshot = await readSnapshot(id);
          recoveredFrom = snapshot.snapshotSequence;
          page = await readPage(id, { afterSequence: recoveredFrom });
        }
        const lowerBound = recoveredFrom ?? page.lowerBound;
        const { accepted, lastSequence } = applyPage(
          id,
          page.items,
          Math.max(lowerBound, recoveredFrom ?? 0),
          snapshot,
        );
        afterSequence = Math.max(afterSequence, lastSequence);
        cursor = page.nextCursor;
        lastRecoveredFrom = recoveredFrom;
        return {
          status: 'ready',
          data: {
            events: accepted,
            nextCursor: cursor,
            snapshotSequence: afterSequence,
            ...(recoveredFrom !== undefined ? { recoveredFromSequence: recoveredFrom } : {}),
            ...(page.diagnostic.serverRequestId
              ? { serverRequestId: page.diagnostic.serverRequestId }
              : {}),
          },
        };
      } catch (error) {
        if (isConflict(error)) {
          return {
            status: 'dependencyError',
            message: '事件游标再次不可续读，请刷新页面后重试。',
            diagnostic: error.diagnostic,
          };
        }
        return partitionFromError(error);
      }
    },
  };
}

export function createTaskAdapter(getToken: () => string, fetcher?: typeof fetch): TaskPort {
  const events = createTaskEventCursor(getToken, fetcher);
  const read = async <T>(path: string): Promise<PartitionState<T>> => {
    try {
      const reply = await requestV2<T>('GET', path, getToken(), { fetcher });
      return { status: 'ready', data: reply.data };
    } catch (error) {
      return partitionFromError(error);
    }
  };
  const write = async <T>(
    path: string,
    body: unknown,
    idempotencyKey: string,
  ): Promise<PartitionState<T>> => {
    try {
      const reply = await requestV2<T>('POST', path, getToken(), { body, idempotencyKey, fetcher });
      return { status: 'ready', data: reply.data };
    } catch (error) {
      return partitionFromError(error);
    }
  };
  return {
    artifactsAvailable: false,
    async preview(input: TaskInput): Promise<PartitionState<TaskPreview>> {
      try {
        const reply = await requestV2<unknown>('POST', '/api/v2/task-drafts/preview', getToken(), {
          body: { input: toWireTaskInput(input) },
          fetcher,
        });
        if (!isPreview(reply.data))
          return partitionFromError(invalidEventDiagnostic(reply.diagnostic));
        return { status: 'ready', data: toPreview(reply.data) };
      } catch (error) {
        return partitionFromError(error);
      }
    },
    async submit(
      input: TaskInput,
      previewDigest: string,
      idempotencyKey: string,
    ): Promise<PartitionState<TaskAcceptance>> {
      if (!isValidDigest(previewDigest) || !idempotencyKey.trim()) {
        return { status: 'unconnected', message: '预览摘要或提交标识无效，请重新预览。' };
      }
      try {
        const reply = await requestV2<unknown>('POST', '/api/v2/tasks', getToken(), {
          body: { input: toWireTaskInput(input), preview_digest: previewDigest },
          idempotencyKey,
          fetcher,
        });
        const data = isRecord(reply.data) ? { ...reply.data, location: reply.location } : undefined;
        if (!isAcceptance(data))
          return partitionFromError(invalidEventDiagnostic(reply.diagnostic));
        return {
          status: 'ready',
          data: {
            operationId: data.operation_id,
            taskId: data.task_id,
            location: data.location,
            status: data.status,
            ...(reply.diagnostic.serverRequestId
              ? { serverRequestId: reply.diagnostic.serverRequestId }
              : {}),
          },
        };
      } catch (error) {
        return partitionFromError(error);
      }
    },
    async getOperation(operationId): Promise<PartitionState<TaskAcceptance>> {
      if (!isValidId(operationId)) return { status: 'unconnected', message: '操作编号无效。' };
      const state = await read<unknown>(
        `/api/v2/task-operations/${encodeURIComponent(operationId)}`,
      );
      if (state.status !== 'ready') return state;
      const data = state.data;
      if (
        !isRecord(data) ||
        data.id !== operationId ||
        !isValidId(data.task_id) ||
        typeof data.status !== 'string'
      ) {
        return partitionFromError(invalidEventDiagnostic());
      }
      return {
        status: 'ready',
        data: {
          operationId: data.id,
          taskId: data.task_id,
          location: `/api/v2/task-operations/${encodeURIComponent(data.id)}`,
          status: data.status,
        },
      };
    },
    async getTask(taskId): Promise<PartitionState<TaskFact>> {
      if (!isValidId(taskId)) return { status: 'unconnected', message: '任务编号无效。' };
      const state = await read<unknown>(`/api/v2/tasks/${encodeURIComponent(taskId)}`);
      if (state.status !== 'ready') return state;
      if (!isTaskFact(state.data) || state.data.id !== taskId)
        return partitionFromError(invalidEventDiagnostic());
      const data = state.data;
      return {
        status: 'ready',
        data: {
          taskId: data.id,
          status: data.status,
          ...(typeof data.stage === 'string' ? { stage: data.stage } : {}),
          ...(typeof data.attempt_id === 'string' ? { attemptId: data.attempt_id } : {}),
          snapshotSequence: data.snapshot_sequence,
        },
      };
    },
    getEvents(taskId, position) {
      return events.read(taskId, position);
    },
    async cancel(
      taskId,
      idempotencyKey,
    ): Promise<PartitionState<{ accepted: boolean; status: string }>> {
      if (!isValidId(taskId)) return { status: 'unconnected', message: '任务编号无效。' };
      return write(`/api/v2/tasks/${encodeURIComponent(taskId)}/cancellations`, {}, idempotencyKey);
    },
    async continueTask(taskId, input, idempotencyKey): Promise<PartitionState<TaskAcceptance>> {
      if (!isValidId(taskId)) return { status: 'unconnected', message: '任务编号无效。' };
      return write(
        `/api/v2/tasks/${encodeURIComponent(taskId)}/continuations`,
        { input },
        idempotencyKey,
      );
    },
  };
}
