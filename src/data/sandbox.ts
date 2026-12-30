import type { SandboxLifecycle, SandboxPort, SandboxState } from '../application/ports';
import { diagnosticFrom, type ErrorCategory } from '../domain/partition';
import { nativeGateway } from './nativeGateway';

type NativeSandboxReply = {
  available?: boolean;
  reason?: string;
  phase?: string;
  stopped?: boolean;
  reclaimed?: boolean;
  revision?: string;
};

const phaseCategory: Record<SandboxLifecycle, ErrorCategory> = {
  ensure: 'dependencyUnavailable',
  inspect: 'dependencyUnavailable',
  ready: 'dependencyUnavailable',
  attach: 'runtimeMismatch',
  stop: 'externalUnknown',
  reclaim: 'externalUnknown',
};

const phaseMessage: Record<SandboxLifecycle, string> = {
  ensure: '正在准备 macOS 隔离环境…',
  inspect: '正在核对隔离能力…',
  ready: '隔离环境已就绪，等待本轮 Attach。',
  attach: '沙箱正在运行中。',
  stop: '正在阻断新调用并核对旧运行是否已停止…',
  reclaim: '正在回收本轮临时资源…',
};

function fromReply(
  phase: SandboxLifecycle,
  reply: NativeSandboxReply | undefined,
  failure?: unknown,
): SandboxState {
  const message =
    failure instanceof Error ? failure.message : (reply?.reason ?? phaseMessage[phase]);
  const available = !failure && reply?.available !== false;
  return {
    available,
    phase,
    ...(available ? {} : { reason: message }),
    diagnostic: diagnosticFrom(undefined, failure ? 'runtimeMismatch' : phaseCategory[phase]),
  };
}

// 渲染层只读原生隔离状态；无无沙箱绕过开关。
export function createSandboxAdapter(): SandboxPort {
  return {
    async ensure() {
      try {
        return fromReply('ensure', await nativeGateway.sandboxEnsure());
      } catch (error) {
        return fromReply('ensure', undefined, error);
      }
    },
    async inspect() {
      try {
        return fromReply('inspect', await nativeGateway.sandboxInspect());
      } catch (error) {
        return fromReply('inspect', undefined, error);
      }
    },
    async attach(workspace, writeAllowed) {
      try {
        return fromReply('attach', await nativeGateway.sandboxAttach(workspace, writeAllowed));
      } catch (error) {
        return fromReply('attach', undefined, error);
      }
    },
    async stop() {
      try {
        return fromReply('stop', await nativeGateway.sandboxStop());
      } catch (error) {
        return fromReply('stop', undefined, error);
      }
    },
    async reclaim() {
      try {
        return fromReply('reclaim', await nativeGateway.sandboxReclaim());
      } catch (error) {
        return fromReply('reclaim', undefined, error);
      }
    },
  };
}
