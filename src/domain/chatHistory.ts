import { textSkills, type ChatSkillId } from './model';
import { isValidUuid } from './validators';

export type Reply = {
  id: string;
  prompt: string;
  answer?: string;
  status: 'running' | 'done' | 'stopped' | 'error' | 'interrupted';
  error?: string;
  model?: string;
};
export type Conversation = {
  id: string;
  turns: Reply[];
  modelId: string;
  skillId: ChatSkillId;
  skillIds?: string[];
  mcpIds?: string[];
  title: string;
  archived: boolean;
  updatedAt: number;
};
export type ChatSnapshot = { version: 1; conversations: Conversation[]; selection?: string };
const isId = isValidUuid;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new Error('本机会话记录格式不受支持，未覆盖原文件。');

export function restoreHistory(value: unknown): ChatSnapshot {
  if (!record(value) || value.version !== 1 || !Array.isArray(value.conversations)) throw invalid();
  const ids = new Set<string>();
  const conversations = value.conversations.map((item: unknown): Conversation => {
    if (
      !record(item) ||
      !isId(item.id) ||
      ids.has(item.id) ||
      typeof item.modelId !== 'string' ||
      item.modelId.length > 128 ||
      typeof item.title !== 'string' ||
      item.title.length > 80 ||
      typeof item.archived !== 'boolean' ||
      typeof item.updatedAt !== 'number' ||
      !Number.isFinite(item.updatedAt) ||
      !Array.isArray(item.turns)
    )
      throw invalid();
    const skill = textSkills.find((option) => option.id === item.skillId);
    if (!skill) throw invalid();
    const resourceIds = (value: unknown): string[] => {
      if (value === undefined) return [];
      if (
        !Array.isArray(value) ||
        value.length > 16 ||
        value.some((id) => typeof id !== 'string' || id.length > 96) ||
        new Set(value).size !== value.length
      )
        throw invalid();
      return value;
    };
    const skillIds = resourceIds(item.skillIds),
      mcpIds = resourceIds(item.mcpIds);
    ids.add(item.id);
    const turnIds = new Set<string>();
    const turns = item.turns.map((turn: unknown): Reply => {
      if (
        !record(turn) ||
        !isId(turn.id) ||
        turnIds.has(turn.id) ||
        typeof turn.prompt !== 'string' ||
        (turn.answer !== undefined && typeof turn.answer !== 'string') ||
        (turn.error !== undefined && typeof turn.error !== 'string') ||
        (turn.status !== 'running' &&
          turn.status !== 'done' &&
          turn.status !== 'stopped' &&
          turn.status !== 'error' &&
          turn.status !== 'interrupted')
      )
        throw invalid();
      turnIds.add(turn.id);
      if (turn.model !== undefined && (typeof turn.model !== 'string' || turn.model.length > 128))
        throw invalid();
      return {
        id: turn.id,
        prompt: turn.prompt,
        answer: turn.answer,
        error: turn.error,
        ...(turn.model === undefined ? {} : { model: turn.model }),
        status: turn.status === 'running' ? 'interrupted' : turn.status,
      };
    });
    return {
      id: item.id,
      modelId: item.modelId,
      skillId: skill.id,
      ...(item.skillIds !== undefined ? { skillIds } : {}),
      ...(item.mcpIds !== undefined ? { mcpIds } : {}),
      title: item.title,
      archived: item.archived,
      updatedAt: item.updatedAt,
      turns,
    };
  });
  return {
    version: 1,
    conversations,
    selection: conversations.some((item) => item.id === value.selection && !item.archived)
      ? (value.selection as string)
      : undefined,
  };
}

export const chatTitle = (chat: Conversation) =>
  chat.title || chat.turns[0]?.prompt.replace(/\s+/g, ' ').slice(0, 32) || '新对话';
export const historyNeedsContext = (chat: Conversation) =>
  chat.turns.some((turn) => turn.status === 'done' || !!turn.answer);
export const historyInterrupted = (chat: Conversation) =>
  chat.turns.some((turn) => turn.status === 'interrupted');
