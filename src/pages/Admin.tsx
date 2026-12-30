import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  controlApi,
  resourceKinds,
  type Actor,
  type Plan,
  type Snapshot,
} from '../data/controlApi';

const statusLabels: Record<string, string> = {
  PENDING: '待审批',
  APPROVED: '已批准',
  RETURNED: '已退回',
  WITHDRAWN: '已撤回',
  QUEUED: '已受理，待执行',
  APPLYING: '执行中',
  VERIFYING: '验证中',
  SUCCEEDED: '已发布',
  RECONCILING: '待核对',
  VERIFIED: '已读回确认',
  UNKNOWN: '结果未明',
  NOT_APPLIED: '目标确认未应用',
  FAILED: '发布失败',
};
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const field = (data: FormData, key: string) => String(data.get(key) ?? '').trim();

export type BoardSection = 'overview' | 'bindings' | 'approvals' | 'operations' | 'governance';
type SectionControl = { section: BoardSection; onSelect: (section: BoardSection) => void };
export function Admin({
  api,
  approvalsOnly = false,
  sectionControl,
}: {
  api: ReturnType<typeof controlApi>;
  approvalsOnly?: boolean;
  sectionControl?: SectionControl;
}) {
  return <Board api={api} approvalsOnly={approvalsOnly} sectionControl={sectionControl} />;
}

function Board({
  api,
  approvalsOnly,
  sectionControl,
}: {
  api: ReturnType<typeof controlApi>;
  approvalsOnly: boolean;
  sectionControl?: SectionControl;
}) {
  const [actor, setActor] = useState<Actor>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [busy, setBusy] = useState(true);
  const locked = useRef(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<Plan>();
  const [returning, setReturning] = useState<string>();
  const [ownSection, setOwnSection] = useState<BoardSection>(
    approvalsOnly ? 'approvals' : 'overview',
  );
  const section = sectionControl?.section ?? ownSection;
  const setSection = sectionControl?.onSelect ?? setOwnSection;
  const [pendingOnly, setPendingOnly] = useState(false);
  const [reconcileOnly, setReconcileOnly] = useState(false);

  useEffect(() => {
    let current = true;
    void api
      .actor()
      .then(async (value) => {
        const data = await api.snapshot();
        if (current) {
          setActor(value);
          setSnapshot(data);
        }
      })
      .catch((e) => {
        if (current) setError(errorText(e));
      })
      .finally(() => {
        if (current) {
          locked.current = false;
          setBusy(false);
        }
      });
    return () => {
      current = false;
    };
  }, [api]);

  async function run(action: () => Promise<unknown>, success = '', refresh = true) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      if (success) setNotice(success);
      if (refresh) {
        try {
          const who = await api.actor();
          const data = await api.snapshot();
          setActor(who);
          setSnapshot(data);
        } catch (e) {
          setSnapshot(undefined);
          setError(`无法读取最新状态：${errorText(e)}`);
        }
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  function handle(
    event: FormEvent<HTMLFormElement>,
    action: (data: FormData) => Promise<unknown>,
    success: string,
    reset = true,
  ) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void run(async () => {
      await action(data);
      if (reset) form.reset();
    }, success);
  }

  const isOwner = actor?.Role === 'owner';
  const resourceName = (id: string) =>
    snapshot?.resources.find((item) => item.id === id)?.name ?? id;
  const visibleApprovals =
    snapshot?.approvals.filter((item) => {
      if (approvalsOnly)
        return (
          (item.state === 'PENDING' &&
            (item.requester === actor?.ID ||
              (actor?.Role === 'reviewer' && item.requester !== actor.ID))) ||
          (item.state === 'APPROVED' &&
            actor?.Role === 'publisher' &&
            !snapshot.failedShards.operations &&
            !snapshot.failedShards.bindings &&
            !snapshot.operations.some((op) => op.approval_id === item.id))
        );
      return !pendingOnly || item.state === 'PENDING';
    }) ?? [];
  return (
    <>
      <div className="spread workflow-page-tools">
        {approvalsOnly ? (
          <small>当前可办理的发布审批</small>
        ) : sectionControl ? (
          <small>本机控制面联调数据</small>
        ) : (
          <div className="tabs" aria-label="治理模块">
            {(
              [
                ['overview', '治理概览'],
                ['bindings', '环境绑定'],
                ['approvals', '审批管理'],
                ['operations', '发布回执'],
                ['governance', '授权与用量'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                aria-pressed={section === key}
                onClick={() => {
                  setPendingOnly(false);
                  setReconcileOnly(false);
                  setSection(key);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <button
          className="secondary"
          disabled={busy}
          onClick={() => void run(async () => undefined)}
        >
          刷新
        </button>
      </div>
      <p role="status">
        {busy
          ? '正在办理或读取…'
          : actor
            ? `当前身份：${actor.ID} · ${actor.Scope.Environment}`
            : '尚未读取到控制面数据'}
        {notice && ` · ${notice}`}
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {section === 'governance' && (
        <div className="card pad stack">
          <strong>授权、审计与用量</strong>
          <p>
            当前本机面板接口尚未开放组织授权、调用审计及额度账本查询。接入后按当前身份与环境展示，不使用模拟统计。
          </p>
        </div>
      )}
      {snapshot && section === 'overview' && (
        <>
          <div className="admin-summary">
            {(
              [
                {
                  label: '登记资源',
                  value: snapshot.resources.length,
                  failed: snapshot.failedShards.resources,
                  to: 'bindings',
                },
                {
                  label: '环境绑定',
                  value: snapshot.bindings.length,
                  failed: snapshot.failedShards.bindings,
                  to: 'bindings',
                },
                {
                  label: '待审批',
                  value: snapshot.approvals.filter((a) => a.state === 'PENDING').length,
                  failed: snapshot.failedShards.approvals,
                  to: 'approvals',
                },
                {
                  label: '待核对',
                  value: snapshot.operations.filter((op) => op.state === 'RECONCILING').length,
                  failed: snapshot.failedShards.operations,
                  to: 'operations',
                },
              ] as const
            ).map((item) => (
              <button
                className="card pad admin-stat"
                key={item.label}
                disabled={!!item.failed || item.label === '登记资源'}
                onClick={() => {
                  setPendingOnly(item.to === 'approvals');
                  setReconcileOnly(item.to === 'operations');
                  setSection(item.to);
                }}
              >
                <span>{item.label}</span>
                <strong>{item.failed ? '不可用' : item.value}</strong>
              </button>
            ))}
          </div>
          <small>统计仅限当前身份可见的本机控制面记录。</small>
        </>
      )}
      {snapshot && section === 'bindings' && (
        <>
          {snapshot.failedShards.resources && (
            <p className="error" role="alert">
              资源目录暂不可用：{snapshot.failedShards.resources}
            </p>
          )}
          {snapshot.failedShards.bindings && (
            <p className="error" role="alert">
              环境绑定暂不可用：{snapshot.failedShards.bindings}
            </p>
          )}
          {isOwner && !snapshot.failedShards.bindings && snapshot.resources.length > 0 && (
            <form
              className="card pad form"
              onSubmit={(event) =>
                handle(
                  event,
                  (data) =>
                    api.bind({
                      resource_id: field(data, 'resource'),
                      environment_ref: actor.Scope.Environment,
                      lane_key: field(data, 'lane'),
                    }),
                  '绑定已创建',
                )
              }
            >
              <label>
                资源
                <select name="resource">
                  {snapshot.resources.map((item) => (
                    <option value={item.id} key={item.id}>
                      {item.name} · {resourceKinds[item.kind]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                测试泳道
                <input name="lane" required defaultValue="default" maxLength={40} />
              </label>
              <button className="primary" disabled={busy}>
                绑定到 {actor.Scope.Environment}
              </button>
            </form>
          )}
          {!snapshot.failedShards.bindings && snapshot.bindings.length === 0 && (
            <p>暂无环境绑定。</p>
          )}
          {snapshot.bindings.map((binding) => (
            <div className="card pad" key={binding.id}>
              <b>
                {resourceName(binding.resource_id)} · {binding.environment_ref} / {binding.lane_key}
              </b>
              {binding.deployment_ref && (
                <p className="admin-id">部署配置：{binding.deployment_ref}（模拟绑定）</p>
              )}
              <p>
                {binding.active_approval_id
                  ? `当前生效审批：${binding.active_approval_id}`
                  : '尚无生效版本'}
              </p>
              {isOwner && (
                <form
                  className="form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const data = new FormData(event.currentTarget);
                    const endpoint = field(data, 'endpoint');
                    setPreview(undefined);
                    void run(
                      async () =>
                        setPreview(
                          await api.preview(binding.id, {
                            revision_ref: field(data, 'revision'),
                            ...(endpoint ? { endpoint } : {}),
                          }),
                        ),
                      '',
                      false,
                    );
                  }}
                >
                  <label>
                    候选版本引用
                    <input
                      name="revision"
                      required
                      maxLength={180}
                      placeholder="例如 test-build-001"
                    />
                  </label>
                  <label>
                    测试端点（MCP 必填）
                    <input
                      name="endpoint"
                      type="url"
                      maxLength={300}
                      placeholder="https://mcp.example.com/test"
                    />
                  </label>
                  <button className="secondary" disabled={busy}>
                    预览发布计划
                  </button>
                </form>
              )}
              {preview?.binding_id === binding.id && (
                <div className="actions">
                  <span>
                    冻结快照：{preview.revision_ref}
                    {preview.deployment_ref ? ` · 部署配置 ${preview.deployment_ref}` : ''}
                    {preview.endpoint ? ` · ${preview.endpoint}` : ''}
                  </span>
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await api.submit(binding.id, {
                          revision_ref: preview.revision_ref,
                          expected_generation: preview.expected_generation,
                          ...(preview.endpoint ? { endpoint: preview.endpoint } : {}),
                        });
                        setPreview(undefined);
                      }, '已提交审批')
                    }
                  >
                    提交此预览
                  </button>
                </div>
              )}
            </div>
          ))}
        </>
      )}
      {snapshot && section === 'approvals' && (
        <>
          {snapshot.failedShards.approvals && (
            <p className="error" role="alert">
              审批暂不可用：{snapshot.failedShards.approvals}
            </p>
          )}
          {!snapshot.failedShards.approvals && visibleApprovals.length === 0 && (
            <p>{approvalsOnly ? '暂无可办理的发布审批。' : '暂无匹配审批。'}</p>
          )}
          {pendingOnly && (
            <div className="actions">
              <small>仅待审批</small>
              <button className="subtle" onClick={() => setPendingOnly(false)}>
                查看全部
              </button>
            </div>
          )}
          {visibleApprovals.map((item) => (
            <article className="card pad" key={item.id}>
              <b>
                {resourceName(item.plan.resource_id)} · {item.plan.environment_ref}/
                {item.plan.lane_key} · {item.plan.revision_ref}
              </b>
              {item.plan.deployment_ref && (
                <p className="admin-id">部署配置：{item.plan.deployment_ref}</p>
              )}
              <p>
                {statusLabels[item.state]} · {item.requester}
                {item.reason ? ` · ${item.reason}` : ''}
              </p>
              <small className="admin-id">审批 ID：{item.id}</small>
              <div className="actions">
                {item.state === 'PENDING' && item.requester === actor?.ID && (
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() => void run(() => api.withdraw(item.id), '审批已撤回')}
                  >
                    撤回
                  </button>
                )}
                {item.state === 'PENDING' &&
                  actor?.Role === 'reviewer' &&
                  item.requester !== actor.ID && (
                    <>
                      <button
                        className="primary"
                        disabled={busy}
                        onClick={() =>
                          void run(() => api.decide(item.id, 'APPROVE'), '已批准，尚未发布')
                        }
                      >
                        批准
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => setReturning(returning === item.id ? undefined : item.id)}
                      >
                        退回
                      </button>
                    </>
                  )}
                {item.state === 'APPROVED' &&
                  actor?.Role === 'publisher' &&
                  !snapshot.failedShards.operations &&
                  !snapshot.failedShards.bindings &&
                  !snapshot.operations.some((op) => op.approval_id === item.id) && (
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () => api.publish(item.plan.binding_id, item.id),
                          '发布已受理，请查看回执',
                        )
                      }
                    >
                      执行发布
                    </button>
                  )}
              </div>
              {returning === item.id && item.state === 'PENDING' && (
                <form
                  className="form"
                  onSubmit={(event) =>
                    handle(
                      event,
                      async (data) => {
                        await api.decide(item.id, 'RETURN', field(data, 'reason'));
                        setReturning(undefined);
                      },
                      '已退回',
                    )
                  }
                >
                  <label>
                    退回原因
                    <input name="reason" required maxLength={200} />
                  </label>
                  <button className="secondary" disabled={busy}>
                    确认退回
                  </button>
                </form>
              )}
            </article>
          ))}
        </>
      )}
      {snapshot && section === 'operations' && (
        <>
          {snapshot.failedShards.operations && (
            <p className="error" role="alert">
              发布操作暂不可用，刷新核对前不能发起发布：{snapshot.failedShards.operations}
            </p>
          )}
          {!snapshot.failedShards.operations && snapshot.operations.length === 0 && (
            <p>暂无发布操作。</p>
          )}
          {reconcileOnly && (
            <div className="actions">
              <small>仅待核对</small>
              <button className="subtle" onClick={() => setReconcileOnly(false)}>
                查看全部
              </button>
            </div>
          )}
          {snapshot.operations
            .filter((item) => !reconcileOnly || item.state === 'RECONCILING')
            .map((item) => (
              <article className="card pad" key={item.id}>
                <b>
                  {resourceName(item.plan.resource_id)} · {statusLabels[item.state] ?? item.state}
                </b>
                <p>
                  操作 ID：{item.id} · {item.plan.environment_ref}/{item.plan.lane_key}
                </p>
                <dl className="admin-results">
                  {item.receipts.map((receipt) => (
                    <div key={receipt.target}>
                      <dt>{receipt.target}</dt>
                      <dd>{statusLabels[receipt.state] ?? receipt.state}</dd>
                    </div>
                  ))}
                </dl>
                {item.state === 'RECONCILING' && actor?.Role === 'publisher' && (
                  <button
                    className="secondary"
                    disabled={busy}
                    onClick={() =>
                      void run(() => api.reconcile(item.id), '已发起核对，沿用原操作 ID')
                    }
                  >
                    核对原操作
                  </button>
                )}
              </article>
            ))}
        </>
      )}
    </>
  );
}
