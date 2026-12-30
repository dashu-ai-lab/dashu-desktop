import { diagnosticFrom, type PartitionState } from '../domain/partition';
import type {
  TaskAcceptance,
  TaskFact,
  TaskInput,
  TaskPort,
  TaskPreview,
  VersionRef,
} from './ports';

export type SubmissionReceipt = {
  operationId: string;
  taskId: string;
  location: string;
  status: string;
  submissionKey: string;
  serverRequestId?: string;
  verifiedTask?: TaskFact;
  uncertain?: boolean;
};

export type PendingSubmission = {
  submissionKey: string;
  input: TaskInput;
  previewDigest: string;
  receipt?: SubmissionReceipt;
};

export type CancelOutcome = { accepted: boolean; status: string; settled: false };

export type ContinuationPlan = {
  mode: 'new-root';
  parentTaskId: string;
  parentArtifactRefs: readonly VersionRef[];
  input: TaskInput;
};

export type ExecutionRetryPlan = {
  mode: 'same-root';
  rootTaskId: string;
  input: TaskInput;
};

export function sameTaskInput(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameTaskInput(item, b[index]))
    );
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameTaskInput(left[key], right[key]))
  );
}

/** 普通续改建立新根任务并保留父任务与成果引用；执行重试在原根下新增尝试。 */
export function planContinuation(
  parentTaskId: string,
  parentArtifactRefs: readonly VersionRef[],
  input: TaskInput,
): ContinuationPlan {
  return { mode: 'new-root', parentTaskId, parentArtifactRefs, input };
}

export function planExecutionRetry(rootTaskId: string, input: TaskInput): ExecutionRetryPlan {
  return { mode: 'same-root', rootTaskId, input };
}

export function createTaskOrchestration(
  port: TaskPort,
  options: { continuationPilot?: boolean; now?: () => number; createKey?: () => string } = {},
) {
  const now = options.now ?? (() => Date.now());
  const createKey = options.createKey ?? (() => crypto.randomUUID());
  let pending: PendingSubmission | undefined;
  let cancelInFlight = false;
  let cancelRequestedFor: string | undefined;
  let cancelKey: string | undefined;

  const unconnected = <T>(message: string): PartitionState<T> => ({
    status: 'unconnected',
    message,
  });

  return {
    get pending(): PendingSubmission | undefined {
      return pending;
    },
    restorePending(value: PendingSubmission | undefined): void {
      pending = value;
    },
    reset(): void {
      pending = undefined;
      cancelInFlight = false;
      cancelRequestedFor = undefined;
      cancelKey = undefined;
    },
    async preview(input: TaskInput): Promise<PartitionState<TaskPreview>> {
      // 预览只读解析与预算检查，绝不建单；自由对话不调用此入口。
      const state = await port.preview(input);
      if (state.status !== 'ready') return state;
      if (!sameTaskInput(state.data.confirmedInput, input)) {
        return {
          status: 'dependencyError',
          message: '预览与当前输入不一致，请重新预览。',
          diagnostic: diagnosticFrom(undefined, 'externalUnknown'),
        };
      }
      return state;
    },
    async confirm(
      preview: TaskPreview,
      input: TaskInput,
      mode: 'LOCAL' | 'BACKGROUND',
      submissionKey?: string,
    ): Promise<PartitionState<SubmissionReceipt>> {
      if (!preview.canConfirm || !preview.allowedExecutionModes.includes(mode)) {
        return unconnected('预览存在阻断项或所选执行模式未接通，请先重新预览。');
      }
      if (!sameTaskInput(preview.confirmedInput, input) || input.executionMode !== mode) {
        return unconnected('预览摘要与当前输入或执行模式不一致，请重新预览。');
      }
      if (Date.parse(preview.expiresAt) <= now()) {
        return unconnected('预览已过期，请重新预览。');
      }
      const key = submissionKey ?? pending?.submissionKey ?? createKey();
      if (
        pending &&
        (pending.submissionKey !== key ||
          pending.previewDigest !== preview.previewDigest ||
          !sameTaskInput(pending.input, input))
      ) {
        return {
          status: 'dependencyError',
          message: '上一笔交办结果未确认，请按原键核对或安全重放，不要另建任务。',
          diagnostic: diagnosticFrom(undefined, 'externalUnknown'),
        };
      }
      const result = await port.submit(preview.confirmedInput, preview.previewDigest, key);
      if (result.status !== 'ready') {
        // 写入未决：保留原输入与原幂等键，换键重建会形成第二个任务。
        pending = {
          submissionKey: key,
          input: preview.confirmedInput,
          previewDigest: preview.previewDigest,
        };
        return result;
      }
      const receipt: SubmissionReceipt = {
        ...result.data,
        submissionKey: key,
        uncertain: false,
      };
      pending = {
        submissionKey: key,
        input: preview.confirmedInput,
        previewDigest: preview.previewDigest,
        receipt,
      };
      // 可信完整 202：直接按原 task_id 读任务，不把 202 当成执行完成。
      const task = await port.getTask(receipt.taskId);
      if (task.status === 'ready') receipt.verifiedTask = task.data;
      return { status: 'ready', data: receipt };
    },
    /** 写入应答丢失：按原键安全重放；已有受理回执：只读核对原操作，不新增写。 */
    async reconcile(): Promise<PartitionState<SubmissionReceipt>> {
      if (!pending) return unconnected('没有待核对的原提交。');
      if (pending.receipt) {
        const operation = await port.getOperation(pending.receipt.operationId);
        if (operation.status !== 'ready') return operation;
        if (operation.data.taskId !== pending.receipt.taskId) {
          return {
            status: 'dependencyError',
            message: '操作回执关联的任务与原受理不一致，请按原编号核对。',
            diagnostic: diagnosticFrom(undefined, 'externalUnknown'),
          };
        }
        const task = await port.getTask(pending.receipt.taskId);
        if (task.status === 'ready') pending.receipt.verifiedTask = task.data;
        pending.receipt.uncertain = false;
        return { status: 'ready', data: pending.receipt };
      }
      const result = await port.submit(pending.input, pending.previewDigest, pending.submissionKey);
      if (result.status !== 'ready') return result;
      const receipt: SubmissionReceipt = {
        ...result.data,
        submissionKey: pending.submissionKey,
        uncertain: false,
      };
      pending.receipt = receipt;
      const task = await port.getTask(receipt.taskId);
      if (task.status === 'ready') receipt.verifiedTask = task.data;
      return { status: 'ready', data: receipt };
    },
    async cancel(taskId: string): Promise<PartitionState<CancelOutcome>> {
      if (cancelRequestedFor === taskId || cancelInFlight) {
        // 重复点击不新增取消请求；受理不等于执行已停止或计量已结清。
        return {
          status: 'ready',
          data: { accepted: false, status: 'CANCEL_REQUESTED', settled: false },
        };
      }
      const key = cancelKey ?? createKey();
      cancelInFlight = true;
      cancelKey = key;
      try {
        const result = await port.cancel(taskId, key);
        if (result.status === 'ready') {
          cancelRequestedFor = taskId;
          return {
            status: 'ready',
            data: { accepted: true, status: result.data.status, settled: false },
          };
        }
        return result;
      } finally {
        cancelInFlight = false;
      }
    },
    async continueTask(taskId: string, input: TaskInput): Promise<PartitionState<TaskAcceptance>> {
      if (!options.continuationPilot) {
        return unconnected('续改链路尚未接通后端试点，未发出提交。');
      }
      return port.continueTask(taskId, input, createKey());
    },
    artifacts(): PartitionState<never> {
      return unconnected('成果域尚未接入，不展示票据或下载链接。');
    },
    accessTicket(): PartitionState<never> {
      return unconnected('访问票据尚未接入，未签发或展示下载地址。');
    },
  };
}
