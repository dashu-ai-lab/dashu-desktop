import type { ReactNode } from 'react';
import { diagnosticText, hasAuthoritativeData, type PartitionState } from '../domain/partition';

export function PartitionView<T>({
  state,
  label,
  actionLabel,
  children,
}: {
  state: PartitionState<T> | undefined;
  label: string;
  actionLabel?: string;
  children?: (data: T) => ReactNode;
}) {
  if (!state || state.status === 'loading') {
    return (
      <section className="card pad stack" role="status" aria-label={label}>
        <strong>{label}</strong>
        <p>正在读取{label}…</p>
        <button type="button" className="secondary" disabled>
          刷新
        </button>
      </section>
    );
  }
  if (state.status === 'ready') {
    return (
      <section className="card pad stack" aria-label={label}>
        <strong>{label}</strong>
        {state.message && <p>{state.message}</p>}
        {children?.(state.data)}
        <button type="button" className="secondary">
          刷新
        </button>
      </section>
    );
  }
  const message =
    state.status === 'unconnected'
      ? state.message
      : `${state.message}（${diagnosticText(state.diagnostic)}）`;
  return (
    <section
      className="card pad stack"
      role={
        state.status === 'denied' ||
        state.status === 'dependencyError' ||
        state.status === 'sessionExpired'
          ? 'alert'
          : 'status'
      }
      aria-label={label}
    >
      <div className="spread">
        <strong>{label}</strong>
        <button type="button" className="primary" disabled title={message}>
          {actionLabel ?? `操作${label}`}
        </button>
      </div>
      <p>{message}</p>
      <small>列表数据未读取，不以 0 条表示未接入或无权限。</small>
    </section>
  );
}

export function partitionSummary(state: PartitionState<unknown> | undefined): string {
  if (!state) return '未读取';
  if (hasAuthoritativeData(state)) return '已读取';
  return state.status;
}
