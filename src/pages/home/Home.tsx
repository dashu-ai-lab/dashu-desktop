import { Activity, ArrowRight, Boxes, ClipboardCheck, Layers3, Sparkles } from 'lucide-react';
import { chatTitle } from '../../domain/chatHistory';
import type { Nav, TaskTab } from '../../domain/model';
import type { useHarnessChat } from '../../application/controllers';
import type { ResourceKind } from '../catalog/types';

type Open = (page: Nav, task?: TaskTab) => void;

export function Home({
  open,
  pending,
  openHarness,
  openResources,
  chat,
  connected = false,
}: {
  open: Open;
  pending: number;
  openHarness: (id?: string) => void;
  openResources: (kind: ResourceKind) => void;
  chat: ReturnType<typeof useHarnessChat>;
  connected?: boolean;
}) {
  const recent = chat.conversations
    .filter((item) => item.turns.length && !item.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3);
  return (
    <>
      <div className="home-quick-actions" aria-label="快速入口">
        <button
          className="primary"
          disabled={chat.historyState === 'loading' || chat.historyState === 'blocked'}
          onClick={() => {
            chat.start();
            openHarness();
          }}
        >
          <Sparkles size={16} />
          新建对话
        </button>
        <button className="secondary" onClick={() => open('workflow')}>
          <Activity size={16} />
          流程编排
        </button>
        <button className="secondary" onClick={() => openResources('全部')}>
          <Boxes size={16} />
          资源中心
        </button>
        <button className="secondary" onClick={() => open('projects')}>
          <Layers3 size={16} />
          项目空间
        </button>
        <button className="secondary" onClick={() => open('inbox')}>
          <ClipboardCheck size={16} />
          我的待办{!connected && ` (${pending})`}
        </button>
      </div>
      <h2>最近对话</h2>
      <div className="stack">
        {recent.map((item) => (
          <button key={item.id} className="row card" onClick={() => openHarness(item.id)}>
            <span className="rowtext">
              <strong>{chatTitle(item)}</strong>
              <small>{new Date(item.updatedAt).toLocaleString('zh-CN')}</small>
            </span>
            <ArrowRight size={16} />
          </button>
        ))}
        {!recent.length && (
          <p>{chat.historyState === 'loading' ? '正在加载本机会话…' : '暂无最近对话。'}</p>
        )}
      </div>
      {!connected && (
        <>
          <h2>最近任务</h2>
          <button className="row card" onClick={() => open('projects', 'spec')}>
            <span className="rowtext">
              <strong>订单取消后退券</strong>
              <small>交易系统 · 技术方案 v3</small>
            </span>
            <span className="pill review">待技术评审</span>
            <ArrowRight size={16} />
          </button>
        </>
      )}
    </>
  );
}
