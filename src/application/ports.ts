import type { DiagnosticInfo, PartitionState } from '../domain/partition';

export type EnvironmentFact = {
  environmentRef: string;
  issuer: string;
  audience: string;
  apiVersions: readonly string[];
  tenantType?: 'personal' | 'enterprise';
  tenantName?: string;
};

export type IdentityFact = {
  employeeId: string;
  tenantId: string;
  environmentRef: string;
  displayName?: string;
  capabilities: readonly string[];
  adminNavigation: boolean;
  generation: string;
  permissionIssue?: 'policyUnavailable' | 'denied' | 'unavailable' | null;
};

export type LoginProvider = { id: string; kind: 'password' | 'browser'; enabled: boolean };

export type VersionRef = { id: string; versionId: string; digest: string };

export type RuntimeResourceSelection = {
  kind: 'SKILL' | 'MCP';
  resourceRef: VersionRef;
  toolKeys: readonly string[];
};

export type TaskInput = {
  kind: 'OPEN_TASK' | 'REQUIREMENT';
  projectRef?: string;
  instruction: string;
  materialRefs: readonly VersionRef[];
  executionMode: 'LOCAL' | 'BACKGROUND';
  runtimeConfigRef: VersionRef;
  runtimeResources: readonly RuntimeResourceSelection[];
};

export type TaskPreview = {
  previewDigest: string;
  inputDigest: string;
  confirmedInput: TaskInput;
  expiresAt: string;
  allowedExecutionModes: readonly ('LOCAL' | 'BACKGROUND')[];
  missingPermissions: readonly string[];
  blockingIssues: readonly string[];
  expectedOutputs: readonly string[];
  budgetStatus: 'AVAILABLE' | 'INSUFFICIENT' | 'UNKNOWN';
  canConfirm: boolean;
  usageEstimate?: string;
};

export type TaskAcceptance = {
  operationId: string;
  location: string;
  taskId: string;
  status: string;
  serverRequestId?: string;
};

export type TaskFact = {
  taskId: string;
  status: string;
  stage?: string;
  attemptId?: string;
  snapshotSequence: number;
  serverRequestId?: string;
};

export type TaskEventFact = {
  eventId: string;
  sequence: number;
  type: string;
  attemptId?: string;
  version?: string;
  occurredAt?: string;
};

export type TaskEventPosition = { cursor: string } | { afterSequence: number };

export type TaskEventPage = {
  events: readonly TaskEventFact[];
  nextCursor: string | null;
  snapshotSequence: number;
  recoveredFromSequence?: number;
  serverRequestId?: string;
};

export type ResourceFact = {
  resourceId: string;
  name: string;
  kind: string;
  status: string;
};

export type UsageFact = {
  invocationId: string;
  employeeId?: string | null;
  taskId?: string | null;
  resourceId?: string;
  modelRef?: string;
  unit?: string;
  reserved?: string | null;
  settled?: string | null;
  cost?: string | null;
  unknownCount?: number;
};

export type EmployeeUsageFact = {
  employeeId: string;
  displayName?: string | null;
  invocationCount: number;
  unknownCount: number;
  costCurrency?: string;
  confirmedCost?: string | null;
  estimatedCost?: string | null;
  costUnknownCount: number;
  asOf?: string;
};

export type SandboxLifecycle = 'ensure' | 'inspect' | 'ready' | 'attach' | 'stop' | 'reclaim';

export type SandboxState = {
  available: boolean;
  phase: SandboxLifecycle;
  reason?: string;
  diagnostic: DiagnosticInfo;
};

export interface SessionPort {
  environment(): Promise<PartitionState<EnvironmentFact>>;
  me(): Promise<PartitionState<IdentityFact>>;
  loginProviders(): Promise<PartitionState<readonly LoginProvider[]>>;
  passwordLogin(
    account: string,
    password: string,
  ): Promise<{ ok: true; generation: string } | { ok: false; message: string }>;
  refreshPermissions(generation: string): Promise<PartitionState<IdentityFact>>;
  disconnect(generation: string): Promise<void>;
}

export interface TaskPort {
  preview(input: TaskInput): Promise<PartitionState<TaskPreview>>;
  submit(
    input: TaskInput,
    previewDigest: string,
    idempotencyKey: string,
  ): Promise<PartitionState<TaskAcceptance>>;
  getOperation(operationId: string): Promise<PartitionState<TaskAcceptance>>;
  getTask(taskId: string): Promise<PartitionState<TaskFact>>;
  getEvents(taskId: string, position?: TaskEventPosition): Promise<PartitionState<TaskEventPage>>;
  cancel(
    taskId: string,
    idempotencyKey: string,
  ): Promise<PartitionState<{ accepted: boolean; status: string }>>;
  continueTask(
    taskId: string,
    input: TaskInput,
    idempotencyKey: string,
  ): Promise<PartitionState<TaskAcceptance>>;
  readonly artifactsAvailable: false;
}

export interface CatalogPort {
  listResources(
    cursor?: string,
  ): Promise<PartitionState<{ items: readonly ResourceFact[]; nextCursor: string | null }>>;
  getResource(resourceId: string): Promise<PartitionState<ResourceFact>>;
  readonly runtimeCatalogAvailable: false;
}

export interface UsagePort {
  employeeUsage(
    employeeId: string,
    from?: string,
    to?: string,
  ): Promise<PartitionState<readonly EmployeeUsageFact[]>>;
  invocation(invocationId: string): Promise<PartitionState<UsageFact>>;
}

export interface HarnessPort {
  readonly governedSendAvailable: false;
  readonly governedModelDelegationAvailable: false;
  status(): Promise<PartitionState<{ ready: boolean; detail?: string }>>;
}

export interface SandboxPort {
  ensure(): Promise<SandboxState>;
  inspect(): Promise<SandboxState>;
  attach(workspace: string, writeAllowed: boolean): Promise<SandboxState>;
  stop(): Promise<SandboxState>;
  reclaim(): Promise<SandboxState>;
}

export type WorkbenchPorts = {
  session: SessionPort;
  tasks: TaskPort;
  catalog: CatalogPort;
  usage: UsagePort;
  harness: HarnessPort;
  sandbox: SandboxPort;
};
