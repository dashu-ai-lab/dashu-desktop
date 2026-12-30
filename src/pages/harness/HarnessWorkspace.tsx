import {
  Cable,
  Layers3,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { chatTitle, historyInterrupted } from '../../domain/chatHistory';
import { textSkills } from '../../domain/model';
import type { useHarness, useHarnessChat } from '../../application/controllers';
import { ChatMarkdown, CopyText } from './markdown';

type ChatResourceKey = 'skillIds' | 'mcpIds';
type ChatResourceSelectionKey = ChatResourceKey | 'plugin';

function ResizeDivider({
  axis,
  label,
  controls,
  value,
  getSize,
  onResize,
}: {
  axis: 'x' | 'y';
  label: string;
  controls: string;
  value: number;
  getSize: () => number;
  onResize: (size: number) => void;
}) {
  const drag = useRef<{ pointer: number; start: number; size: number }>();
  const delta = (x: number, y: number) => (axis === 'x' ? x : -y);
  return (
    <div
      className={`chat-divider chat-divider-${axis}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={axis === 'x' ? 120 : 46}
      aria-valuemax={axis === 'x' ? 440 : 420}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      title={label}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.focus();
        drag.current = {
          pointer: e.pointerId,
          start: delta(e.clientX, e.clientY),
          size: getSize(),
        };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d?.pointer === e.pointerId) onResize(d.size + delta(e.clientX, e.clientY) - d.start);
      }}
      onLostPointerCapture={() => {
        drag.current = undefined;
      }}
      onKeyDown={(e) => {
        const step =
          axis === 'x'
            ? e.key === 'ArrowLeft'
              ? -16
              : e.key === 'ArrowRight'
                ? 16
                : 0
            : e.key === 'ArrowUp'
              ? 16
              : e.key === 'ArrowDown'
                ? -16
                : 0;
        if (step) {
          e.preventDefault();
          onResize(getSize() + step);
        }
      }}
    />
  );
}

function ChatResourceSelection({
  kind,
  harness,
  chat,
  blocked,
  onBack,
  enterprise = false,
}: {
  kind: ChatResourceKey;
  harness: ReturnType<typeof useHarness>;
  chat: ReturnType<typeof useHarnessChat>;
  blocked: boolean;
  onBack: () => void;
  enterprise?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const catalog = harness.status?.chatResources;
  const skill = kind === 'skillIds';
  const name = skill ? 'Skill' : 'MCP';
  const ids = chat.selected[kind] ?? [];
  const groups = [
    {
      title: skill ? '本地 Skill' : '本机联调 MCP',
      items: skill ? (catalog?.localSkills ?? []) : (catalog?.devMcps ?? []),
      enterprise: false,
    },
    {
      title: skill ? '企业授权 Skill' : '企业授权 MCP',
      items: skill ? (catalog?.enterpriseSkills ?? []) : (catalog?.enterpriseMcps ?? []),
      enterprise: true,
    },
  ].filter((group) => !enterprise || group.enterprise);
  const keyword = query.trim().toLowerCase();
  const matches = (...values: (string | undefined)[]) =>
    values.some((value) => value?.toLowerCase().includes(keyword));
  const toggle = (id: string, checked: boolean) => {
    if (blocked || (checked && ids.length >= 16) || checked === ids.includes(id)) return;
    chat.setResources(kind, checked ? [...ids, id] : ids.filter((value) => value !== id));
  };
  return (
    <section className="chat-resource-page" aria-label={`选择${name}`}>
      <header className="spread chat-resource-page-header">
        <small>为当前会话勾选{skill ? '技能' : '工具'}，选择即时生效，不影响其他会话。</small>
        <button type="button" className="secondary" onClick={onBack}>
          返回对话
        </button>
      </header>
      <div className="card pad chat-resource-filters">
        <input
          type="search"
          aria-label={`搜索${name}`}
          placeholder={`搜索 ${name} 名称、描述或来源`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          className="secondary"
          aria-pressed={selectedOnly}
          onClick={() => setSelectedOnly((value) => !value)}
        >
          仅看已选
        </button>
        <button
          type="button"
          className="secondary"
          disabled={enterprise || harness.checking || !!chat.active}
          onClick={() => void harness.probe()}
        >
          <RefreshCw size={14} />
          {harness.checking ? '刷新中…' : '刷新'}
        </button>
        <span className="pill">已选 {ids.length} / 16</span>
      </div>
      {blocked && <div className="notice">当前会话暂不可修改资源。</div>}
      <small>
        {enterprise
          ? '企业资源目录尚未连接，无法读取授权资源。'
          : catalog?.enterpriseConnected
            ? `控制面本机联调 · 员工 ${catalog.enterpriseEmployee}`
            : '企业授权目录未连接；企业资源不可选。'}
      </small>
      {!enterprise && !skill && (
        <small>
          本机联调 MCP 开放所选服务的工具，不是企业授权工具；企业 MCP 仅开放批准的工具。
        </small>
      )}
      {catalog?.warnings.map((warning) => (
        <small key={warning} className="error">
          {warning}
        </small>
      ))}
      <div className="chat-resource-page-list">
        {groups.map((group) => {
          const items = group.items.filter(
            (item) =>
              (!selectedOnly || ids.includes(item.id)) &&
              matches(item.id, item.label, item.description, item.source),
          );
          const unavailable = ids.filter(
            (id) =>
              id.startsWith('enterprise:') === group.enterprise &&
              !group.items.some((item) => item.id === id) &&
              matches(id, '资源已变更或不可用'),
          );
          return (
            <fieldset key={group.title} className="card chat-resource-group" disabled={blocked}>
              <legend>
                {group.title}（{enterprise ? '未读取' : group.items.length}）
              </legend>
              {!items.length && !unavailable.length && (
                <small className="chat-resource-empty">
                  {enterprise
                    ? '目录数据尚未读取'
                    : keyword || selectedOnly
                      ? '没有匹配资源'
                      : '暂无可选资源'}
                </small>
              )}
              {items.map((item) => (
                <label key={item.id} className="chat-resource-row">
                  <input
                    type="checkbox"
                    checked={ids.includes(item.id)}
                    disabled={!ids.includes(item.id) && ids.length >= 16}
                    onChange={(e) => toggle(item.id, e.target.checked)}
                  />
                  <span>
                    <strong>{item.label}</strong>
                    {item.description && <small>{item.description}</small>}
                    {item.source && <small>{item.source}</small>}
                  </span>
                </label>
              ))}
              {unavailable.map((id) => (
                <label key={id} className="chat-resource-row">
                  <input type="checkbox" checked onChange={() => toggle(id, false)} />
                  <span>
                    <strong>{id}</strong>
                    <small className="error">资源已变更或不可用，请取消勾选。</small>
                  </span>
                </label>
              ))}
            </fieldset>
          );
        })}
      </div>
      <footer className="chat-resource-page-footer">
        <small>所选资源将在下一轮对话中使用。</small>
        <button type="button" className="primary" onClick={onBack}>
          完成并返回对话
        </button>
      </footer>
    </section>
  );
}

export function HarnessWorkspace({
  harness,
  chat,
  openSettings,
  offlineTrial = false,
  enterprise = false,
  resourceSelection,
  openResourceSelection,
  closeResourceSelection,
}: {
  harness: ReturnType<typeof useHarness>;
  chat: ReturnType<typeof useHarnessChat>;
  openSettings: () => void;
  offlineTrial?: boolean;
  enterprise?: boolean;
  resourceSelection?: ChatResourceSelectionKey;
  openResourceSelection: (key: ChatResourceSelectionKey) => void;
  closeResourceSelection: () => void;
}) {
  // 企业执行桥尚未接通，不能以本机运行时状态作为企业发送许可。
  const ready = !enterprise && harness.status?.configured === true && !harness.checking;
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previous = useRef('');
  const [atBottom, setAtBottom] = useState(true);
  const [search, setSearch] = useState('');
  const [archives, setArchives] = useState(false);
  const [sessionsHidden, setSessionsHidden] = useState(false);
  const layoutRef = useRef<HTMLDivElement>(null),
    sessionsRef = useRef<HTMLElement>(null),
    inputRef = useRef<HTMLTextAreaElement>(null);
  const [sessionWidth, setSessionWidth] = useState<number>();
  const [inputHeight, setInputHeight] = useState<number>();
  const resizeSessions = (width: number) =>
    setSessionWidth(
      Math.max(120, Math.min(440, (layoutRef.current?.clientWidth ?? 980) * 0.45, width)),
    );
  const resizeInput = (height: number) =>
    setInputHeight(Math.max(46, Math.min(420, window.innerHeight * 0.45, height)));
  const newChat = () => {
    setArchives(false);
    setSearch('');
    chat.start();
  };
  const [editing, setEditing] = useState<string>();
  const [title, setTitle] = useState('');
  const visible = chat.conversations
    .filter(
      (item) =>
        item.archived === archives &&
        chatTitle(item).toLowerCase().includes(search.trim().toLowerCase()),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  function scrollToLatest() {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
    follow.current = true;
    setAtBottom(true);
  }
  const useScrollEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
  useScrollEffect(() => {
    if (resourceSelection) return;
    if (previous.current !== chat.selected.id || follow.current) scrollToLatest();
    previous.current = chat.selected.id;
  }, [chat.selected.id, chat.selected.turns, resourceSelection]);
  const tooLong = new TextEncoder().encode(chat.draft).length > 48_000;
  const models = enterprise ? [] : (harness.status?.chatModels ?? [{ id: '', label: '默认模型' }]);
  const modelAvailable = models.some((item) => item.id === chat.selected.modelId);
  const selectedModel = models.find((item) => item.id === chat.selected.modelId);
  const catalog = harness.status?.chatResources;
  const skillIds = chat.selected.skillIds ?? [],
    mcpIds = chat.selected.mcpIds ?? [];
  const allSkills = [...(catalog?.localSkills ?? []), ...(catalog?.enterpriseSkills ?? [])],
    allMcps = [...(catalog?.devMcps ?? []), ...(catalog?.enterpriseMcps ?? [])];
  const resourcesAvailable =
    skillIds.every((id) => allSkills.some((item) => item.id === id)) &&
    mcpIds.every((id) => allMcps.some((item) => item.id === id));
  const blocked =
    chat.historyState === 'loading' ||
    chat.historyState === 'blocked' ||
    chat.selected.archived ||
    historyInterrupted(chat.selected);
  const canSend =
    !offlineTrial &&
    ready &&
    !blocked &&
    modelAvailable &&
    resourcesAvailable &&
    !chat.active &&
    !harness.running &&
    !!chat.draft.trim() &&
    !tooLong;
  const disabledReason = enterprise
    ? '受管模型网关委托与短期凭据尚未接入，拒绝发送且不直连模型厂商；可以编辑草稿。'
    : offlineTrial
      ? '离线试用：可体验布局和输入，不会发送消息或调用模型。'
      : chat.historyState === 'loading'
        ? '正在加载本机会话…'
        : chat.historyState === 'blocked'
          ? '无法读取本机历史，请查看运行诊断。'
          : chat.selected.archived
            ? '归档会话只读，恢复后方可发送。'
            : historyInterrupted(chat.selected)
              ? '上次生成中断，无法确认上下文，请新建对话。'
              : harness.checking
                ? '正在检查 Harness 运行环境…'
                : tooLong
                  ? '消息超过 48 KB'
                  : !ready
                    ? harness.error || harness.status?.detail || '尚未检测到本机 SDK，请重新检测。'
                    : !modelAvailable
                      ? '当前模型已不可选，请重新选择或新建对话。'
                      : !resourcesAvailable
                        ? '部分资源已变更或不可用，请刷新或取消勾选。'
                        : harness.running
                          ? '另一项 SDK 任务正在运行，请稍候。'
                          : !chat.draft.trim()
                            ? ''
                            : 'Enter 发送 · Shift + Enter 换行';
  return (
    <>
      {resourceSelection === 'plugin' ? (
        <section className="chat-resource-page" aria-label="选择插件">
          <div className="spread">
            <small>会话级 Harness 插件</small>
            <button className="secondary" onClick={closeResourceSelection}>
              返回对话
            </button>
          </div>
          <div className="card pad stack">
            <strong>插件授权目录与运行服务尚未连接</strong>
            <small>接入后仅显示已发布、已授权且兼容当前运行时的会话级 Harness 插件。</small>
          </div>
        </section>
      ) : (
        resourceSelection && (
          <ChatResourceSelection
            key={resourceSelection}
            kind={resourceSelection}
            harness={harness}
            chat={chat}
            enterprise={enterprise}
            blocked={blocked || !!chat.active}
            onBack={closeResourceSelection}
          />
        )
      )}
      <div
        ref={layoutRef}
        className={`chat-layout${sessionsHidden ? ' sessions-hidden' : ''}`}
        style={
          sessionWidth
            ? ({ '--chat-session-width': `${sessionWidth}px` } as import('react').CSSProperties)
            : undefined
        }
        hidden={!!resourceSelection}
      >
        <aside
          ref={sessionsRef}
          id="chat-session-list"
          className="card pad chat-sessions"
          hidden={sessionsHidden}
        >
          <div className="spread session-header">
            <strong>会话</strong>
            <button
              className="iconbutton"
              type="button"
              aria-label="隐藏会话列表"
              title="隐藏会话列表"
              onClick={() => setSessionsHidden(true)}
            >
              <PanelLeftClose size={17} />
            </button>
          </div>
          <button
            className="primary"
            disabled={chat.historyState === 'loading' || chat.historyState === 'blocked'}
            onClick={newChat}
          >
            <Plus size={15} />
            新建对话
          </button>
          <input
            type="search"
            aria-label="搜索对话标题"
            placeholder="搜索对话标题"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="tabs" aria-label="会话范围">
            <button aria-pressed={!archives} onClick={() => setArchives(false)}>
              最近
            </button>
            <button aria-pressed={archives} onClick={() => setArchives(true)}>
              归档
            </button>
          </div>
          <nav aria-label="对话列表" className="stack">
            {visible.map((item) => (
              <button
                className="secondary chat-session"
                key={item.id}
                title={chatTitle(item)}
                aria-current={item.id === chat.selected.id ? 'true' : undefined}
                onClick={() => chat.select(item.id)}
              >
                {chatTitle(item)}
                {chat.active?.chatId === item.id ? ' · 生成中' : ''}
              </button>
            ))}
          </nav>
          {!visible.length && (
            <small>
              {search.trim() ? '没有匹配的对话标题。' : archives ? '暂无归档。' : '暂无对话。'}
            </small>
          )}
          <div className="chat-runtime">
            <small role="status" title={harness.error || harness.status?.detail}>
              {enterprise
                ? '对话服务未连接'
                : harness.checking
                  ? '检测中…'
                  : ready
                    ? '运行环境就绪'
                    : '运行环境未就绪'}
            </small>
            <button className="subtle" onClick={openSettings}>
              运行诊断
            </button>
          </div>
        </aside>
        {!sessionsHidden && (
          <ResizeDivider
            axis="x"
            label="拖动调整会话列表宽度"
            controls="chat-session-list"
            value={sessionWidth ?? 185}
            getSize={() => sessionsRef.current?.getBoundingClientRect().width ?? 185}
            onResize={resizeSessions}
          />
        )}
        <section className="card chat-panel" aria-label="智能对话">
          <div className="chat-toolbar spread">
            <div className="chat-title-group">
              {sessionsHidden && (
                <>
                  <button
                    type="button"
                    className="iconbutton"
                    aria-controls="chat-session-list"
                    aria-expanded={false}
                    aria-label="展开会话列表"
                    title="展开会话列表"
                    onClick={() => setSessionsHidden(false)}
                  >
                    <PanelLeftOpen size={18} />
                  </button>
                  <button
                    type="button"
                    className="iconbutton"
                    title="新建对话"
                    aria-label="新建对话"
                    disabled={chat.historyState === 'loading' || chat.historyState === 'blocked'}
                    onClick={newChat}
                  >
                    <Plus size={18} />
                  </button>
                </>
              )}
              <strong title={chatTitle(chat.selected)}>{chatTitle(chat.selected)}</strong>
              <small className="chat-project-context" title="当前为独立会话，项目关联尚未接入">
                未关联项目
              </small>
            </div>
            <div className="actions">
              {chat.selected.turns.length > 0 && (
                <>
                  <button
                    type="button"
                    className="subtle"
                    onClick={() => {
                      setTitle(chatTitle(chat.selected));
                      setEditing(chat.selected.id);
                    }}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    className="subtle"
                    disabled={chat.active?.chatId === chat.selected.id}
                    onClick={() => {
                      setArchives(!chat.selected.archived);
                      setSearch('');
                      chat.toggleArchive();
                    }}
                  >
                    {chat.selected.archived ? '取消归档' : '归档'}
                  </button>
                </>
              )}
            </div>
          </div>
          {editing === chat.selected.id && (
            <form
              className="chat-toolbar actions"
              onSubmit={(e) => {
                e.preventDefault();
                if (title.trim()) {
                  chat.rename(title);
                  setEditing(undefined);
                }
              }}
            >
              <input
                autoFocus
                aria-label="对话名称"
                maxLength={80}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setEditing(undefined);
                }}
              />
              <button className="secondary" disabled={!title.trim()}>
                保存名称
              </button>
              <button type="button" className="subtle" onClick={() => setEditing(undefined)}>
                取消
              </button>
            </form>
          )}
          <div
            ref={log}
            className="chat-log"
            role="log"
            aria-label="消息记录"
            aria-live="off"
            onScroll={(e) => {
              const el = e.currentTarget;
              const near = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
              follow.current = near;
              setAtBottom(near);
            }}
          >
            {!chat.selected.turns.length && (
              <div className="chat-empty">
                <Sparkles size={22} />
                <h2>想聊点什么？</h2>
                <p>可以先描述问题，再根据回答继续追问。</p>
              </div>
            )}
            {chat.selected.turns.map((turn) => (
              <div className="chat-turn" key={turn.id}>
                <div className="chat-user" aria-label="我的消息">
                  <div>{turn.prompt}</div>
                </div>
                <div className="chat-assistant">
                  <b>智能助手{turn.model ? ` · ${turn.model}` : ''}</b>
                  {turn.answer && (
                    <div className="chat-markdown">
                      <ChatMarkdown>{turn.answer}</ChatMarkdown>
                    </div>
                  )}
                  {turn.status === 'running' &&
                    (turn.answer ? (
                      <span className="chat-stream-cursor" aria-hidden="true" />
                    ) : (
                      <p>正在生成…</p>
                    ))}
                  {turn.status === 'stopped' && (
                    <small className="chat-turn-note">已停止生成。</small>
                  )}
                  {turn.status === 'interrupted' && (
                    <small className="chat-turn-note">
                      上次生成中断，已保留最近一次保存的内容。
                    </small>
                  )}
                  {turn.status === 'error' && (
                    <small role="alert" className="error chat-turn-note">
                      {turn.error}
                    </small>
                  )}
                  {turn.status !== 'running' && turn.answer && (
                    <CopyText label="复制回复" getText={() => turn.answer ?? ''} />
                  )}
                </div>
              </div>
            ))}
          </div>
          {!atBottom && (
            <div className="chat-jump">
              <button className="secondary" type="button" onClick={scrollToLatest}>
                回到最新消息
              </button>
            </div>
          )}
          {chat.historyError && (
            <p className="error chat-toolbar" role="alert">
              {chat.historyError}
            </p>
          )}
          <ResizeDivider
            axis="y"
            label="拖动调整消息输入区高度"
            controls="chat-message-input"
            value={inputHeight ?? 58}
            getSize={() => inputRef.current?.getBoundingClientRect().height ?? 58}
            onResize={resizeInput}
          />
          <form
            className="chat-compose"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSend) void chat.send(selectedModel?.model ?? chat.selected.modelId);
            }}
          >
            <textarea
              ref={inputRef}
              id="chat-message-input"
              style={inputHeight ? { height: inputHeight } : undefined}
              rows={2}
              disabled={blocked}
              aria-label="对话消息"
              placeholder={
                enterprise
                  ? '输入消息草稿…'
                  : offlineTrial
                    ? '在此体验输入，不会发送…'
                    : ready
                      ? '输入消息…'
                      : '配置运行环境后即可发送'
              }
              value={chat.draft}
              onChange={(e) => chat.setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  if (canSend) void chat.send(selectedModel?.model ?? chat.selected.modelId);
                }
              }}
            />
            <div className="chat-compose-toolbar">
              <div className="chat-options" role="group" aria-label="本轮对话配置">
                <label>
                  模型{' '}
                  <select
                    value={chat.selected.modelId}
                    disabled={!ready || blocked || !!chat.active}
                    onChange={(e) => chat.setModel(e.target.value)}
                  >
                    {enterprise ? (
                      <option value="">等待模型目录</option>
                    ) : (
                      !modelAvailable && (
                        <option value={chat.selected.modelId}>
                          {chat.selected.modelId}（不可选）
                        </option>
                      )
                    )}
                    {models.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  提示词模板{' '}
                  <select
                    value={chat.selected.skillId}
                    disabled={blocked || !!chat.active}
                    onChange={(e) => {
                      const skill = textSkills.find((item) => item.id === e.target.value);
                      if (skill) chat.setSkill(skill.id);
                    }}
                  >
                    {textSkills.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => openResourceSelection('skillIds')}
                  disabled={blocked || !!chat.active}
                >
                  <Layers3 size={14} />
                  Skill ({skillIds.length})
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => openResourceSelection('mcpIds')}
                  disabled={blocked || !!chat.active}
                >
                  <Cable size={14} />
                  MCP ({mcpIds.length})
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => openResourceSelection('plugin')}
                  title="查看会话级插件接入状态"
                >
                  <Plug size={14} />
                  插件
                </button>
                <span className="pill">
                  {skillIds.length || mcpIds.length ? '按本轮选择组装工具' : '仅文本 · 无工具'}
                </span>
              </div>
              {chat.active ? (
                chat.active.chatId === chat.selected.id ? (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => void chat.stop()}
                    disabled={chat.stopping}
                  >
                    {chat.stopping ? '正在停止…' : '停止生成'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      setArchives(false);
                      setSearch('');
                      chat.select(chat.active!.chatId);
                    }}
                  >
                    查看正在生成的会话
                  </button>
                )
              ) : (
                <button
                  type="submit"
                  className="primary"
                  disabled={!canSend}
                  title={disabledReason}
                >
                  发送
                </button>
              )}
            </div>
            {(chat.active || disabledReason) && (
              <small role="status">
                {!chat.active
                  ? disabledReason
                  : chat.active.chatId === chat.selected.id
                    ? 'Harness 正在处理当前消息。'
                    : '另一会话正在生成，当前仅支持一路生成。'}
              </small>
            )}
            {chat.stopError && (
              <small className="error" role="alert">
                {chat.stopError}
              </small>
            )}
          </form>
        </section>
      </div>
    </>
  );
}
