import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CatalogKind,
  CatalogRow,
  ChatResourceOption,
  ChatSkillId,
  HarnessResult,
  HarnessStatus,
  ResourceCatalog,
} from '../domain/model';
import { demoResourceCatalog } from '../data/demoRegistry';
import { harnessGateway } from '../data/harnessGateway';
import {
  historyInterrupted,
  historyNeedsContext,
  restoreHistory,
  type Conversation,
  type Reply,
} from '../domain/chatHistory';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
// 企业会话没有接入原生执行桥之前，不调用本机联调 IPC。
export function useHarness(mode: 'local' | 'enterprise' = 'local') {
  const [status, setStatus] = useState<HarnessStatus>();
  const [result, setResult] = useState<HarnessResult>();
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [checking, setChecking] = useState(false);
  const probe = useCallback(async () => {
    if (mode === 'enterprise') return;
    setChecking(true);
    setError('');
    try {
      setStatus(await harnessGateway.status());
    } catch (e) {
      setStatus(undefined);
      setError(message(e));
    } finally {
      setChecking(false);
    }
  }, [mode]);
  useEffect(() => {
    void probe();
  }, [probe]);
  return {
    status,
    result,
    error,
    running,
    checking,
    probe,
    async run() {
      if (mode === 'enterprise') return;
      setRunning(true);
      setError('');
      setResult(undefined);
      try {
        setResult(await harnessGateway.run());
      } catch (e) {
        setError(message(e));
      } finally {
        setRunning(false);
      }
    },
  };
}

// Enterprise shell has no authorized catalog transport yet. Never derive it from local Harness or navigation grants.
export const enterpriseResourceCatalog: ResourceCatalog = {
  snapshot: { state: 'unconnected', message: '尚未连接企业资源目录，列表数据未读取。' },
};

export function localResourceCatalog(
  input:
    | { mode: 'offline' }
    | {
        mode: 'development';
        connected: boolean;
        harness: Pick<ReturnType<typeof useHarness>, 'status' | 'checking' | 'error' | 'probe'>;
        register?: () => void;
      },
): ResourceCatalog {
  if (input.mode === 'offline') return { snapshot: demoResourceCatalog };
  const { harness, connected, register } = input;
  const actions = { refresh: () => void harness.probe(), register };
  if (harness.checking)
    return { ...actions, snapshot: { state: 'loading', message: '正在查询资源目录…' } };
  if (!harness.status)
    return {
      ...actions,
      snapshot: harness.error
        ? { state: 'error', message: '无法读取本机资源目录，请重试或检查客户端诊断。' }
        : { state: 'loading', message: '正在检测资源目录…' },
    };
  const catalog = harness.status.chatResources;
  const local = Boolean(catalog?.localSkills.length || catalog?.devMcps.length);
  // Examples are available only in explicit developer/preview mode without a configured directory.
  if (!connected && !local && !catalog?.enterpriseConfigured && !catalog?.enterpriseConnected)
    return { ...actions, snapshot: demoResourceCatalog };
  if (!catalog?.enterpriseConnected && !local)
    return {
      ...actions,
      snapshot: { state: 'unconnected', message: '独立运行授权目录未连接，列表数据未读取。' },
    };
  const rows = (
    options: ChatResourceOption[] | undefined,
    kind: CatalogKind,
    scope: CatalogRow['scope'],
  ): CatalogRow[] =>
    (options ?? []).map((row) => ({
      id: row.id,
      name: row.label,
      description: row.description,
      source: row.source,
      kind,
      scope,
    }));
  return {
    ...actions,
    snapshot: {
      state: 'ready',
      kinds: ['Skill', 'MCP 工具'],
      partial: !catalog?.enterpriseConnected,
      message: catalog?.enterpriseConnected
        ? '独立运行授权目录 · 不代表当前办公账号的企业权限'
        : '仅显示本机联调资源，独立运行授权目录未连接。',
      rows: [
        ...rows(catalog?.localSkills, 'Skill', 'local'),
        ...rows(catalog?.devMcps, 'MCP 工具', 'local'),
        ...rows(
          catalog?.enterpriseConnected ? catalog.enterpriseSkills : undefined,
          'Skill',
          'runtimeGrant',
        ),
        ...rows(
          catalog?.enterpriseConnected ? catalog.enterpriseMcps : undefined,
          'MCP 工具',
          'runtimeGrant',
        ),
      ],
    },
  };
}

const newConversation = (): Conversation => ({
  id: crypto.randomUUID(),
  turns: [],
  modelId: '',
  skillId: '',
  title: '',
  archived: false,
  updatedAt: Date.now(),
});

export function useHarnessChat(mode: 'local' | 'enterprise' = 'local') {
  const [conversations, setConversations] = useState(() => [newConversation()]);
  const [selection, setSelection] = useState<string>();
  const [draft, setDraft] = useState('');
  const [active, setActive] = useState<{ id: string; chatId: string }>();
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const request = useRef<string>();
  const [historyState, setHistoryState] = useState<'loading' | 'local' | 'off' | 'blocked'>(
    mode === 'enterprise' ? 'off' : 'loading',
  );
  const [historyError, setHistoryError] = useState('');
  const saveTail = useRef(Promise.resolve());
  const lastQueued = useRef({ at: 0, requestId: undefined as string | undefined });
  useEffect(() => {
    if (mode === 'enterprise') return;
    let alive = true;
    void harnessGateway
      .history()
      .then((payload) => {
        if (!alive) return;
        if (payload === null) {
          setHistoryState('off');
          return;
        }
        const restored = restoreHistory(payload);
        const ordered = restored.conversations.sort((a, b) => b.updatedAt - a.updatedAt);
        setConversations(
          ordered.some((chat) => !chat.archived) ? ordered : [newConversation(), ...ordered],
        );
        setSelection(restored.selection ?? ordered.find((chat) => !chat.archived)?.id);
        setHistoryState('local');
      })
      .catch((e) => {
        if (alive) {
          setHistoryError(message(e));
          setHistoryState('blocked');
        }
      });
    return () => {
      alive = false;
    };
  }, [mode]);
  useEffect(() => {
    if (mode === 'enterprise' || historyState !== 'local') return;
    const persist = () => {
      lastQueued.current = { at: Date.now(), requestId: active?.id };
      const snapshot = {
        version: 1 as const,
        conversations: conversations.filter((item) => item.turns.length),
        selection,
      };
      saveTail.current = saveTail.current
        .then(() => harnessGateway.saveHistory(snapshot))
        .then(
          () => setHistoryError(''),
          (e) => setHistoryError(message(e)),
        );
    };
    if (
      !active ||
      lastQueued.current.requestId !== active.id ||
      Date.now() - lastQueued.current.at >= 1500
    ) {
      persist();
      return;
    }
    const timer = window.setTimeout(persist, 350);
    return () => window.clearTimeout(timer);
  }, [active, conversations, historyState, selection, mode]);
  const selected =
    conversations.find((chat) => chat.id === selection) ??
    conversations.find((chat) => !chat.archived) ??
    conversations[0];
  const update = (chatId: string, action: (turns: Reply[]) => Reply[], touch = false) =>
    setConversations((items) =>
      items.map((item) =>
        item.id === chatId
          ? { ...item, turns: action(item.turns), updatedAt: touch ? Date.now() : item.updatedAt }
          : item,
      ),
    );
  return {
    conversations,
    selected,
    active,
    draft,
    setDraft,
    stopping,
    stopError,
    historyState,
    historyError,
    select(id: string) {
      if (id !== selected.id) {
        setSelection(id);
        setDraft('');
      }
    },
    rename(title: string) {
      const clean = title.trim().slice(0, 80);
      if (!clean || !selected.turns.length) return;
      setConversations((items) =>
        items.map((item) => (item.id === selected.id ? { ...item, title: clean } : item)),
      );
    },
    toggleArchive() {
      if (!selected.turns.length || active?.chatId === selected.id) return;
      setConversations((items) =>
        items.map((item) =>
          item.id === selected.id ? { ...item, archived: !item.archived } : item,
        ),
      );
    },
    setModel(modelId: string) {
      if (request.current) return;
      setConversations((items) =>
        items.map((item) => (item.id === selected.id ? { ...item, modelId } : item)),
      );
    },
    setSkill(skillId: ChatSkillId) {
      if (request.current) return;
      setConversations((items) =>
        items.map((item) => (item.id === selected.id ? { ...item, skillId } : item)),
      );
    },
    start() {
      const chat = newConversation();
      setConversations((items) => [chat, ...items.filter((item) => item.turns.length)]);
      setSelection(chat.id);
      setDraft('');
    },
    setResources(kind: 'skillIds' | 'mcpIds', ids: string[]) {
      if (request.current || selected.archived || ids.length > 16) return;
      setConversations((items) =>
        items.map((item) => (item.id === selected.id ? { ...item, [kind]: ids } : item)),
      );
    },
    async send(model: string) {
      if (mode === 'enterprise') return;
      const prompt = draft.trim();
      if (
        request.current ||
        selected.archived ||
        historyInterrupted(selected) ||
        historyState === 'loading' ||
        historyState === 'blocked' ||
        !prompt ||
        new TextEncoder().encode(prompt).length > 48_000
      )
        return;
      const chatId = selected.id;
      const id = crypto.randomUUID();
      request.current = id;
      setActive({ id, chatId });
      setDraft('');
      setStopError('');
      update(chatId, (turns) => [...turns, { id, prompt, model, status: 'running' }], true);
      const settle = (reply: Partial<Reply>) =>
        update(chatId, (turns) =>
          turns.map((turn) => (turn.id === id ? { ...turn, ...reply } : turn)),
        );
      try {
        const reply = await harnessGateway.chat(
          chatId,
          id,
          prompt,
          selected.modelId,
          selected.skillId,
          selected.skillIds ?? [],
          selected.mcpIds ?? [],
          historyNeedsContext(selected),
          (frame) => {
            if (request.current !== id) return;
            update(chatId, (turns) =>
              turns.map((turn) =>
                turn.id !== id || turn.status !== 'running'
                  ? turn
                  : {
                      ...turn,
                      answer: frame.kind === 'reset' ? '' : (turn.answer ?? '') + frame.text,
                    },
              ),
            );
          },
        );
        if (reply.stopped) settle({ status: 'stopped' });
        else if (reply.finalResponse) settle({ status: 'done', answer: reply.finalResponse });
        else throw new Error('Harness 未返回可显示的回复。');
      } catch (e) {
        settle({ status: 'error', error: message(e) });
      } finally {
        request.current = undefined;
        setActive(undefined);
        setStopping(false);
      }
    },
    async stop() {
      if (mode === 'enterprise' || !active || stopping) return;
      setStopping(true);
      setStopError('');
      try {
        if (!(await harnessGateway.stop(active.id)) && request.current === active.id) {
          setStopError('本轮尚未进入运行状态，或已结束。');
          setStopping(false);
        }
      } catch (e) {
        if (request.current === active.id) {
          setStopError(message(e));
          setStopping(false);
        }
      }
    },
  };
}
