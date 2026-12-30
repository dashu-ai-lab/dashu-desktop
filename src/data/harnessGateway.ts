import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
export type HarnessStreamFrame = { kind: 'reset' } | { kind: 'delta'; text: string };
import type { HarnessResult, HarnessStatus } from '../domain/model';
import type { ChatSnapshot } from '../domain/chatHistory';
import type { HarnessPort } from '../application/ports';
import { diagnosticFrom, type PartitionState } from '../domain/partition';

export const harnessGateway = {
  status(): Promise<HarnessStatus> {
    return isTauri()
      ? invoke<HarnessStatus>('harness_status')
      : Promise.resolve({
          installed: false,
          configured: false,
          detail: '浏览器预览只展示页面。使用 npm run desktop 运行原生客户端以调用 SDK。',
        });
  },
  run(): Promise<HarnessResult> {
    if (!isTauri()) return Promise.reject(new Error('只有桌面窗口可以运行真实 SDK。'));
    return invoke<HarnessResult>('harness_demo');
  },
  history(): Promise<unknown> {
    return isTauri() ? invoke('harness_history_load') : Promise.resolve(null);
  },
  saveHistory(snapshot: ChatSnapshot): Promise<void> {
    return invoke('harness_history_save', { snapshot });
  },
  chat(
    sessionId: string,
    requestId: string,
    text: string,
    modelId: string,
    skillId: string,
    skillIds: string[],
    mcpIds: string[],
    requireResume: boolean,
    onFrame: (frame: HarnessStreamFrame) => void,
  ): Promise<{ finalResponse?: string; stopped?: boolean }> {
    if (!isTauri()) return Promise.reject(new Error('请在原生桌面窗口中使用真实对话。'));
    const onStream = new Channel<HarnessStreamFrame>();
    onStream.onmessage = onFrame;
    return invoke('harness_chat', {
      sessionId,
      requestId,
      text,
      modelId,
      skillId,
      skillIds,
      mcpIds,
      requireResume,
      onStream,
    });
  },
  stop(requestId: string): Promise<boolean> {
    return invoke('harness_chat_stop', { requestId });
  },
};

export function createHarnessAdapter(): HarnessPort {
  return {
    governedSendAvailable: false,
    governedModelDelegationAvailable: false,
    async status(): Promise<PartitionState<{ ready: boolean; detail?: string }>> {
      try {
        const status = await harnessGateway.status();
        return {
          status: 'ready',
          data: { ready: status.installed && status.configured, detail: status.detail },
        };
      } catch {
        return {
          status: 'dependencyError',
          message: '本机 Harness 运行时不可用。',
          diagnostic: diagnosticFrom(undefined, 'runtimeMismatch'),
        };
      }
    },
  };
}
