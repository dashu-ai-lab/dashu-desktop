import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  chatTitle,
  historyInterrupted,
  historyNeedsContext,
  restoreHistory,
} from '../src/domain/chatHistory';

const base = {
  id: '11111111-1111-4111-9111-111111111111',
  modelId: '',
  skillId: '',
  title: '',
  archived: false,
  updatedAt: 100,
  turns: [
    {
      id: '22222222-2222-4222-9222-222222222222',
      prompt: '你好\nHarness',
      answer: '已保存片段',
      status: 'running',
    },
  ],
};

describe('本机会话恢复', () => {
  it('保留会话标识及已输出片段，把运行中标记成中断', () => {
    const snapshot = restoreHistory({ version: 1, selection: base.id, conversations: [base] });
    const [chat] = snapshot.conversations;
    expect(snapshot.selection).toBe(base.id);
    expect(chatTitle(chat)).toBe('你好 Harness');
    expect(chat.turns[0]).toMatchObject({ status: 'interrupted', answer: '已保存片段' });
    expect(historyInterrupted(chat)).toBe(true);
    expect(historyNeedsContext(chat)).toBe(true);
  });

  it('保留已完成状态，不把归档会话设为默认选中', () => {
    const archived = { ...base, archived: true, turns: [{ ...base.turns[0], status: 'done' }] };
    const snapshot = restoreHistory({
      version: 1,
      selection: archived.id,
      conversations: [archived],
    });
    expect(snapshot.selection).toBeUndefined();
    expect(historyInterrupted(snapshot.conversations[0])).toBe(false);
    expect(historyNeedsContext(snapshot.conversations[0])).toBe(true);
  });

  it('恢复多选资源和历史消息的实际模型', () => {
    const snapshot = restoreHistory({
      version: 1,
      conversations: [
        {
          ...base,
          modelId: 'deepseek-v4-pro',
          skillIds: ['local-skill:1', 'local-skill:2'],
          mcpIds: ['dev-mcp:1'],
          turns: [{ ...base.turns[0], status: 'done', model: 'deepseek-v4-flash' }],
        },
      ],
    });
    expect(snapshot.conversations[0]).toMatchObject({
      modelId: 'deepseek-v4-pro',
      skillIds: ['local-skill:1', 'local-skill:2'],
      mcpIds: ['dev-mcp:1'],
    });
    expect(snapshot.conversations[0].turns[0].model).toBe('deepseek-v4-flash');
    expect(() =>
      restoreHistory({
        version: 1,
        conversations: [{ ...base, skillIds: ['duplicate', 'duplicate'] }],
      }),
    ).toThrow();
  });

  it('拒绝未知版本、重复会话与损坏状态，不替换成空列表', () => {
    expect(() => restoreHistory({ version: 2, conversations: [] })).toThrow();
    expect(() => restoreHistory({ version: 1, conversations: [base, base] })).toThrow();
    expect(() =>
      restoreHistory({
        version: 1,
        conversations: [{ ...base, turns: [{ ...base.turns[0], status: 'unknown' }] }],
      }),
    ).toThrow();
  });

  it('blocks the next local turn on an interrupted conversation and recycles the harness child process', () => {
    const root = resolve(import.meta.dirname, '..');
    const controller = readFileSync(resolve(root, 'src/application/controllers.ts'), 'utf8');
    expect(controller).toMatch(/historyInterrupted\(selected\)[\s\S]{0,600}?return/);
    expect(controller).toMatch(/harnessGateway\.chat\(/);
    const rust = readFileSync(resolve(root, 'src-tauri/src/harness.rs'), 'utf8');
    expect(rust).toMatch(/child\.kill\(\)/);
    expect(rust).toMatch(/harness_chat_stop/);
  });
});
