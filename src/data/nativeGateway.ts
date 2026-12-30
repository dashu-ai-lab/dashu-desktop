import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import type { ManagedCatalogReply, ManagedCatalogRequest } from '../domain/model';
import type { WorkflowResponse } from '../application/workflowDefinitions';
import type { HarnessStreamFrame } from './harnessGateway';

export type ManagedIdentity = {
  generation: string;
  employee: string;
  tenant: string;
  environment: string;
  profile: string;
  expiresAtMs: number | null;
  displayName?: string | null;
  policyRevision?: string | null;
  capabilityCount?: number | null;
  adminNavigation?: boolean;
  permissionIssue?: 'policyUnavailable' | 'denied' | 'unavailable' | null;
};

export type ManagedStatus = {
  availability: 'configured' | 'unconfigured' | 'invalid';
  active: ManagedIdentity | null;
  pendingAttempt: string | null;
  canceling: boolean;
};

export type LoginMethods = { password: boolean; browser: boolean };
export type ManagedTaskPage =
  | {
      state: 'ready';
      items: { id: string; kind: string; status: string; stage: string; updatedAt: string }[];
      nextCursor: string | null;
    }
  | {
      state: 'ready';
      id: string;
      status: string;
      stage: string;
      artifacts: { id: string; version: string }[];
    }
  | { state: string; httpStatus?: number };

export type RecoveryRecord = {
  key: string;
  environmentRef: string;
  tenantId: string;
  employeeId: string;
  command: string;
  idemKey: string;
  createdAtMs: number;
};

export type ManagedUsageQuery =
  | { mode: 'employees'; from: string; to: string; subjectRef: string }
  | { mode: 'invocation'; invocationId: string };
export type ManagedEmployeeUsageRow = {
  employeeId: string;
  displayName?: string | null;
  invocationCount: number;
  unknownCount: number;
  costCurrency?: string | null;
  confirmedCost?: string | null;
  estimatedCost?: string | null;
  costUnknownCount: number;
  asOf?: string | null;
};
export type ManagedUsageDetail = {
  invocationId: string;
  employeeId?: string | null;
  taskId?: string | null;
  resourceId?: string | null;
  modelRef?: string | null;
  unit?: string | null;
  reserved?: string | null;
  settled?: string | null;
  cost?: string | null;
};
export type ManagedUsagePage =
  | { state: 'ready'; items: ManagedEmployeeUsageRow[] }
  | ({ state: 'ready' } & ManagedUsageDetail)
  | { state: string; httpStatus?: number };

// 所有原生 IPC 的唯一入口，页面与用例层不直接调用 invoke。
export const nativeGateway = {
  isAvailable: isTauri,
  managedStatus(): Promise<ManagedStatus> {
    return invoke('managed_status');
  },
  managedLoginMethods(): Promise<LoginMethods> {
    return invoke('managed_login_methods');
  },
  managedConnect(): Promise<void> {
    return invoke('managed_connect');
  },
  managedConnectPassword(account: string, password: string): Promise<void> {
    return invoke('managed_connect_password', { account, password });
  },
  managedCancel(attempt: string): Promise<void> {
    return invoke('managed_cancel', { attempt });
  },
  managedDisconnect(generation: string): Promise<void> {
    return invoke('managed_disconnect', { generation });
  },
  managedRefreshPermissions(generation: string): Promise<ManagedIdentity> {
    return invoke('managed_refresh_permissions', { generation });
  },
  managedReadTasks(
    generation: string,
    cursor: string | null,
    taskId: string | null,
  ): Promise<ManagedTaskPage> {
    return invoke('managed_read_tasks', { generation, cursor, taskId });
  },
  managedReadUsage(generation: string, query: ManagedUsageQuery): Promise<ManagedUsagePage> {
    return invoke('managed_read_usage', { generation, query });
  },
  managedReadResources(
    generation: string,
    request: ManagedCatalogRequest,
  ): Promise<ManagedCatalogReply> {
    return invoke('managed_read_resources', { generation, request });
  },
  managedWorkflowDefinition(generation: string, operation: unknown): Promise<WorkflowResponse> {
    return invoke('managed_workflow_definition', { generation, operation });
  },
  recoveryReserve(generation: string, recordJson: string): Promise<boolean> {
    return invoke('task_recovery_reserve', { generation, recordJson });
  },
  recoveryRead(generation: string): Promise<string | null> {
    return invoke('task_recovery_read', { generation });
  },
  recoveryRemove(generation: string, key: string): Promise<void> {
    return invoke('task_recovery_remove', { generation, key });
  },
  sandboxEnsure(): Promise<{ available: boolean; reason?: string; revision?: string }> {
    return invoke('sandbox_ensure');
  },
  sandboxInspect(): Promise<{ available: boolean; reason?: string; phase?: string }> {
    return invoke('sandbox_inspect');
  },
  sandboxAttach(
    workspace: string,
    writeAllowed: boolean,
  ): Promise<{ available: boolean; reason?: string; phase?: string }> {
    return invoke('sandbox_attach', { workspace, writeAllowed });
  },
  sandboxStop(): Promise<{ stopped: boolean; reason?: string }> {
    return invoke('sandbox_stop');
  },
  sandboxReclaim(): Promise<{ reclaimed?: boolean; phase?: string; reason?: string }> {
    return invoke('sandbox_reclaim');
  },
  harnessStream(onFrame: (frame: HarnessStreamFrame) => void): Channel<HarnessStreamFrame> {
    const stream = new Channel<HarnessStreamFrame>();
    stream.onmessage = onFrame;
    return stream;
  },
};
