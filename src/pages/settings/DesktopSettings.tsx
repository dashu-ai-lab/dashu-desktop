import { RefreshCw } from 'lucide-react';
import type { useHarness, useHarnessChat } from '../../application/controllers';
import { CopyText } from '../harness/markdown';

export function DesktopSettings({
  harness,
  chat,
  connectionLabel,
  onConnect,
}: {
  harness: ReturnType<typeof useHarness>;
  chat: ReturnType<typeof useHarnessChat>;
  connectionLabel: string;
  onConnect: () => void;
}) {
  const d = harness.status?.diagnostics;
  return (
    <>
      <section className="card pad stack">
        <div className="spread">
          <strong>控制面连接</strong>
          <button className="secondary" onClick={onConnect}>
            管理连接
          </button>
        </div>
        <small>{connectionLabel}</small>
        <small>当前仅支持本机测试环境；正式企业登录、环境切换和凭据托管尚未接入。</small>
      </section>
      <section className="card pad stack">
        <h2>本机运行环境</h2>
        <p role="status">
          {harness.checking ? '正在检查…' : harness.error || harness.status?.detail || '尚未检查'}
        </p>
        <dl className="diagnostics">
          <div>
            <dt>Node.js</dt>
            <dd>{d?.nodeVersion ?? '未知'}</dd>
          </div>
          <div>
            <dt>官方 SDK</dt>
            <dd>{harness.status?.version ?? '未识别'}</dd>
          </div>
          <div>
            <dt>DeepSeek Harness 运行时</dt>
            <dd>
              {d
                ? `${d.runtimeReady ? '匹配' : '未通过'} · ${d.runtimeVersion ?? '未识别'}（要求 ${d.expectedVersion}）`
                : '未知'}
            </dd>
          </div>
          <div>
            <dt>运行时路径</dt>
            <dd>{d?.runtimePath ?? '未识别'}</dd>
          </div>
          <div>
            <dt>模型凭据</dt>
            <dd>{d ? (d.keyPresent ? '已检测到（未验证服务有效性）' : '未检测到') : '未知'}</dd>
          </div>
          <div>
            <dt>对话能力</dt>
            <dd>{d?.mode ?? '未知'}</dd>
          </div>
        </dl>
        <div className="actions">
          <button
            className="secondary"
            disabled={harness.checking}
            onClick={() => void harness.probe()}
          >
            <RefreshCw size={15} />
            重新检测
          </button>
          {d && (
            <CopyText
              label="复制脱敏诊断"
              getText={() =>
                `Node ${d.nodeVersion}；SDK ${harness.status?.version ?? '未识别'}；dsh ${d.runtimeVersion ?? '未识别'}（要求 ${d.expectedVersion}）；凭据${d.keyPresent ? '存在' : '缺失'}；${d.mode}`
              }
            />
          )}
        </div>
        <p>
          如运行环境缺失或版本不匹配，请退出当前窗口并在项目目录运行 <code>npm run desktop</code>
          ，启动器会检查并准备匹配的项目依赖。
        </p>
      </section>
      <section className="card pad stack">
        <h2>环境、账号与会话</h2>
        <p>
          {harness.status?.chatResources?.enterpriseConnected
            ? `本机控制面联调 · 员工 ${harness.status.chatResources.enterpriseEmployee}，非正式企业登录。`
            : '本地开发模式，未连接企业授权目录。'}
        </p>
        <p>
          当前仅本地开发环境；正式企业 SSO 和多环境切换尚未接入。可通过 ENTERPRISE_CONTROL_URL 和
          ENTERPRISE_CONTROL_TOKEN 启用本机员工联调。
        </p>
        <p>
          {chat.historyState === 'local'
            ? '对话仅保存在当前系统用户的本机应用目录，不进行云同步。归档不会删除记录，请勿输入生产敏感数据。'
            : chat.historyState === 'off'
              ? '当前模式不保存跨重启会话。'
              : chat.historyState === 'blocked'
                ? '本机历史不可用，新对话已暂时禁用。'
                : '正在检查本机历史。'}
        </p>
        {chat.historyError && (
          <p className="error" role="alert">
            {chat.historyError}
          </p>
        )}
      </section>
    </>
  );
}
