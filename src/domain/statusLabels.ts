export { errorCategoryLabels, diagnosticText, errorCategoryFromHttp } from './partition';

export const taskStatusLabels: Record<string, string> = {
  QUEUED: '排队中',
  RUNNING: '执行中',
  SUCCEEDED: '已完成',
  FAILED: '执行失败',
  CANCELLED: '已取消',
  CANCELLING: '正在取消',
  WAITING_REVIEW: '待资源负责人审批',
  RETURNED: '已退回',
  DISPATCHED: '已确认派发',
  RECONCILING: '派发待核对',
  PENDING: '待审批',
  APPROVED: '已批准',
  CLOSED: '已关闭',
  OWNER: '资源负责人审批',
};

export const mockTaskStatusLabels: Record<string, string> = {
  QUEUED: '待模拟执行',
  SUCCEEDED: '模拟成果已就绪',
  CANCELLED: '已取消',
  WAITING_REVIEW: '待资源负责人审批',
  RETURNED: '已退回',
  DISPATCHED: '已确认模拟派发',
  RECONCILING: '模拟派发待核对',
  PENDING: '待审批',
  APPROVED: '已批准',
  CLOSED: '已关闭',
  OWNER: '资源负责人审批',
};

export const taskEventLabels: Record<string, string> = {
  STARTED: '开始执行',
  PROGRESS: '进度更新',
  ARTIFACT_READY: '成果就绪',
  STATE_CHANGED: '状态变更',
  CANCEL_REQUESTED: '取消请求',
};

export const statusLabel = (labels: Record<string, string>, status: string) =>
  labels[status] ?? status;
