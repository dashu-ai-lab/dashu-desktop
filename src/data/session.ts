import type {
  EnvironmentFact,
  IdentityFact,
  LoginProvider,
  SessionPort,
} from '../application/ports';
import { diagnosticFrom, type PartitionState } from '../domain/partition';
import { isRecord, partitionFromError, requestV2, V2RequestError } from './http';
import { nativeGateway, type ManagedIdentity, type ManagedStatus } from './nativeGateway';

export type SessionAdapterOptions = {
  identityOrigin?: string;
  fetcher?: typeof fetch;
  getToken?: () => string | undefined;
  status?: () => Promise<ManagedStatus>;
  refreshPermissions?: (generation: string) => Promise<ManagedIdentity>;
};

type EnvironmentWire = {
  environment_ref: string;
  issuer: string;
  audience: string;
  api_versions: string[];
};
type IdentityWire = {
  employee_id: string;
  tenant_id: string;
  environment_ref: string;
  display_name?: string;
  capabilities?: string[];
};

function isEnvironment(value: unknown): value is EnvironmentWire {
  return (
    isRecord(value) &&
    typeof value.environment_ref === 'string' &&
    typeof value.issuer === 'string' &&
    typeof value.audience === 'string' &&
    Array.isArray(value.api_versions)
  );
}

function isIdentity(value: unknown): value is IdentityWire {
  return (
    isRecord(value) &&
    typeof value.employee_id === 'string' &&
    typeof value.tenant_id === 'string' &&
    typeof value.environment_ref === 'string'
  );
}

export function createSessionAdapter(options: SessionAdapterOptions = {}): SessionPort {
  const fetcher = options.fetcher;
  const status = options.status ?? (() => nativeGateway.managedStatus());
  const token = () => options.getToken?.();

  const readFact = async <T>(
    path: string,
    guard: (value: unknown) => value is T,
  ): Promise<PartitionState<T>> => {
    const credential = token();
    if (!credential) {
      return { status: 'unconnected', message: '平台会话尚未接入，列表数据未读取。' };
    }
    try {
      const reply = await requestV2<unknown>('GET', path, credential, { fetcher });
      if (!guard(reply.data)) {
        return partitionFromError(
          new V2RequestError(0, 'INVALID_SESSION_FACT', {
            category: 'externalUnknown',
            localDiagnosticId: reply.diagnostic.localDiagnosticId,
          }),
        );
      }
      return { status: 'ready', data: reply.data };
    } catch (error) {
      return partitionFromError(error);
    }
  };

  return {
    async environment(): Promise<PartitionState<EnvironmentFact>> {
      const wire = await readFact('/api/v2/environment', isEnvironment);
      if (wire.status !== 'ready') return wire;
      return {
        status: 'ready',
        data: {
          environmentRef: wire.data.environment_ref,
          issuer: wire.data.issuer,
          audience: wire.data.audience,
          apiVersions: wire.data.api_versions,
        },
      };
    },
    async me(): Promise<PartitionState<IdentityFact>> {
      const wire = await readFact('/api/v2/me', isIdentity);
      if (wire.status !== 'ready') return wire;
      const current = await status().catch(() => null);
      return {
        status: 'ready',
        data: {
          employeeId: wire.data.employee_id,
          tenantId: wire.data.tenant_id,
          environmentRef: wire.data.environment_ref,
          displayName: wire.data.display_name,
          capabilities: Array.isArray(wire.data.capabilities) ? wire.data.capabilities : [],
          adminNavigation:
            current?.active?.adminNavigation === true && !current.active.permissionIssue,
          generation: current?.active?.generation ?? wire.data.employee_id,
          permissionIssue: current?.active?.permissionIssue,
        },
      };
    },
    async loginProviders(): Promise<PartitionState<readonly LoginProvider[]>> {
      const origin = options.identityOrigin;
      if (!origin || !/^https:\/\/[A-Za-z0-9.-]+$/.test(origin)) {
        return {
          status: 'unconnected',
          message: '未配置可信身份服务入口，不展示未装配的登录方式。',
        };
      }
      try {
        const reply = await (fetcher ?? fetch)(`${origin}/api/v1/identity/login-providers`, {
          headers: { Accept: 'application/json' },
        });
        if (!reply.ok) {
          return {
            status: 'dependencyError',
            message: '身份来源发现失败，不跨类型回退。',
            diagnostic: diagnosticFrom(
              reply.headers.get('X-Request-ID') ?? undefined,
              'dependencyUnavailable',
            ),
          };
        }
        const payload: unknown = await reply.json();
        const list = isRecord(payload) && Array.isArray(payload.providers) ? payload.providers : [];
        const enabled = list.filter(
          (item): item is LoginProvider =>
            isRecord(item) &&
            typeof item.id === 'string' &&
            (item.kind === 'password' || item.kind === 'browser') &&
            item.enabled === true,
        );
        return { status: 'ready', data: enabled };
      } catch {
        return {
          status: 'dependencyError',
          message: '无法连接可信身份服务，不跨类型回退。',
          diagnostic: diagnosticFrom(undefined, 'network'),
        };
      }
    },
    async passwordLogin(account, password) {
      const origin = options.identityOrigin;
      if (!origin || !/^https:\/\/[A-Za-z0-9.-]+$/.test(origin)) {
        return { ok: false, message: '密码登录接口未装配，不可用。' };
      }
      if (!account.trim() || !password) return { ok: false, message: '请输入账号和密码。' };
      try {
        const reply = await (fetcher ?? fetch)(`${origin}/api/v1/identity/password-sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ account: account.trim(), password }),
        });
        if (!reply.ok) return { ok: false, message: '身份核验失败，不回退其他登录来源。' };
        const current = await status();
        const generation = current.active?.generation;
        if (!generation) return { ok: false, message: '原生平台会话尚未建立。' };
        return { ok: true, generation };
      } catch {
        return { ok: false, message: '身份服务不可用，不回退其他登录来源。' };
      }
    },
    async refreshPermissions(generation): Promise<PartitionState<IdentityFact>> {
      try {
        const current = await (options.refreshPermissions
          ? options.refreshPermissions(generation)
          : nativeGateway.managedRefreshPermissions(generation));
        const fact: IdentityFact = {
          employeeId: current.employee,
          tenantId: current.tenant,
          environmentRef: current.environment,
          displayName: current.displayName ?? undefined,
          capabilities: [],
          adminNavigation: current.adminNavigation === true,
          generation: current.generation,
          permissionIssue: current.permissionIssue,
        };
        if (current.permissionIssue === 'policyUnavailable') {
          return {
            status: 'dependencyError',
            message: '权限权威暂不可用，已暂停敏感操作。',
            diagnostic: diagnosticFrom(undefined, 'dependencyUnavailable'),
          };
        }
        if (current.permissionIssue === 'denied') {
          return {
            status: 'denied',
            message: '当前账号被拒绝访问。',
            diagnostic: diagnosticFrom(undefined, 'forbidden'),
          };
        }
        return { status: 'ready', data: fact };
      } catch {
        return {
          status: 'dependencyError',
          message: '权限刷新未完成。',
          diagnostic: diagnosticFrom(undefined, 'dependencyUnavailable'),
        };
      }
    },
    async disconnect(generation) {
      await nativeGateway.managedDisconnect(generation);
    },
  };
}
