import { useEffect, useState } from 'react';
import type { SandboxLifecycle, SandboxPort, SandboxState } from '../../application/ports';
import { createSandboxAdapter } from '../../data/sandbox';
import { diagnosticText } from '../../domain/partition';

const phaseLabels: Record<SandboxLifecycle, string> = {
  ensure: '准备中',
  inspect: '就绪核验',
  ready: '就绪',
  attach: '运行中',
  stop: '停止核对中',
  reclaim: '已回收',
};

export function SandboxStatusPanel({
  generation,
  sandbox,
  initialState,
}: {
  generation: string;
  sandbox?: SandboxPort;
  initialState?: SandboxState;
}) {
  const [state, setState] = useState<SandboxState | undefined>(initialState);
  const [busy, setBusy] = useState(false);
  const port = () => sandbox ?? createSandboxAdapter();
  useEffect(() => {
    let active = true;
    setBusy(true);
    void port()
      .ensure()
      .then((next) => {
        if (active) setState(next);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [generation, sandbox]);
  const stopAndReclaim = async () => {
    setBusy(true);
    const stopped = await port().stop();
    setState(stopped);
    if (stopped.available) setState(await port().reclaim());
    setBusy(false);
  };
  const running = state?.phase === 'attach';
  return (
    <section className="card pad stack" aria-label="本机执行隔离">
      <div className="spread">
        <h2>本机执行隔离（macOS Seatbelt）</h2>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void port().ensure()}
        >
          重新检测
        </button>
      </div>
      <dl className="diagnostics">
        <div>
          <dt>当前阶段</dt>
          <dd>{state ? phaseLabels[state.phase] : '准备中'}</dd>
        </div>
        <div>
          <dt>隔离边界</dt>
          <dd>{state?.available ? '已核验，仅按本轮最小策略放行' : '不可用，拒绝受管执行'}</dd>
        </div>
        {state?.reason && (
          <div>
            <dt>不可用原因</dt>
            <dd role="status">{state.reason}</dd>
          </div>
        )}
        {state && (
          <div>
            <dt>诊断</dt>
            <dd>{diagnosticText(state.diagnostic)}</dd>
          </div>
        )}
      </dl>
      {running && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void stopAndReclaim()}
        >
          停止并回收
        </button>
      )}
      <small>
        无无沙箱绕过开关；隔离不可用时目录、待办与设置等不依赖执行的分区仍可用。工作区默认只读，写入须单独授权，模型请求仅经本轮宿主代理。
      </small>
    </section>
  );
}
