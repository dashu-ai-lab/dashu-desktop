import { useMemo, useState, type FormEvent } from 'react';
import type { EmployeeUsageFact, UsageFact, UsagePort } from '../../application/ports';
import { useGenerationSafeQuery } from '../../application/useGenerationSafeQuery';
import { createManagedUsageAdapter } from '../../data/managedUsage';
import { diagnosticFrom, loadingState, type PartitionState } from '../../domain/partition';
import { PartitionView } from '../../app/PartitionView';

const unknown = (value: string | null | undefined) => value ?? '未知（未结算）';

export function ManagedUsageRows({ rows }: { rows: readonly EmployeeUsageFact[] }) {
  return rows.length ? (
    <table className="managed-directory-table" aria-label="个人用量汇总">
      <thead>
        <tr>
          <th scope="col">员工</th>
          <th scope="col">调用次数</th>
          <th scope="col">未知调用</th>
          <th scope="col">确认费用</th>
          <th scope="col">估算费用</th>
          <th scope="col">费用未知数</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.employeeId}>
            <td>{row.displayName || row.employeeId}</td>
            <td>{row.invocationCount}</td>
            <td>{row.unknownCount}</td>
            <td>{unknown(row.confirmedCost)}</td>
            <td>{unknown(row.estimatedCost)}</td>
            <td>{row.costUnknownCount}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ) : (
    <p>当前授权范围内没有可见用量记录。</p>
  );
}

export function ManagedUsagePanel({
  generation,
  employeeId,
  usage,
}: {
  generation: string;
  employeeId: string;
  usage?: UsagePort;
}) {
  const port = useMemo(() => usage ?? createManagedUsageAdapter(generation), [generation, usage]);
  const { state, refresh } = useGenerationSafeQuery(generation, `usage:${employeeId}`, () =>
    port.employeeUsage(employeeId),
  );
  const [invocationId, setInvocationId] = useState('');
  const [detail, setDetail] = useState<PartitionState<UsageFact>>();
  const lookup = async (event: FormEvent) => {
    event.preventDefault();
    const id = invocationId.trim();
    if (!id || id.length > 128) return;
    setDetail(loadingState('正在查证调用用量…'));
    const active = generation;
    try {
      const next = await port.invocation(id);
      if (active === generation) setDetail(next);
    } catch {
      if (active === generation) {
        setDetail({
          status: 'dependencyError',
          message: '调用用量查证未完成，请按诊断号查证。',
          diagnostic: diagnosticFrom(undefined, 'externalUnknown'),
        });
      }
    }
  };
  return (
    <section className="card pad stack" aria-label="个人用量">
      <div className="spread">
        <h2>个人用量（只读）</h2>
        <button type="button" className="secondary" onClick={refresh}>
          重新读取
        </button>
      </div>
      <small>
        仅显示当前已核验会话授权范围内的只读计量事实；未知结算不显示为零，也不提供额度变更或厂商直连。
      </small>
      <PartitionView state={state} label="个人用量">
        {(rows) => <ManagedUsageRows rows={rows} />}
      </PartitionView>
      <form className="actions" onSubmit={(e) => void lookup(e)}>
        <input
          aria-label="调用编号"
          placeholder="按调用编号查证单次用量"
          maxLength={128}
          value={invocationId}
          onChange={(e) => setInvocationId(e.target.value)}
        />
        <button type="submit" className="secondary" disabled={!invocationId.trim()}>
          查证调用用量
        </button>
      </form>
      {detail && (
        <PartitionView state={detail} label="单次调用用量">
          {(fact) => (
            <dl className="diagnostics">
              <div>
                <dt>调用编号</dt>
                <dd>{fact.invocationId}</dd>
              </div>
              <div>
                <dt>模型</dt>
                <dd>{fact.modelRef ?? '未记录'}</dd>
              </div>
              <div>
                <dt>预占</dt>
                <dd>{unknown(fact.reserved)}</dd>
              </div>
              <div>
                <dt>结算</dt>
                <dd>{unknown(fact.settled)}</dd>
              </div>
              <div>
                <dt>费用</dt>
                <dd>{unknown(fact.cost)}</dd>
              </div>
            </dl>
          )}
        </PartitionView>
      )}
    </section>
  );
}
