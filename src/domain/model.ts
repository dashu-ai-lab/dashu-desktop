export type Nav = 'home' | 'workflow' | 'projects' | 'inbox' | 'resources' | 'admin';
export type TaskTab = 'impact' | 'spec' | 'verify';
export type Stage = 'draft' | 'review' | 'approved' | 'publishing' | 'published' | 'reconcile';
export const stageLabels: Record<Stage, string> = {
  draft: '草稿',
  review: '待审核',
  approved: '已批准',
  publishing: '发布中',
  published: '已发布',
  reconcile: '待核对',
};
const transitions: Record<Stage, Stage[]> = {
  draft: ['review'],
  review: ['approved', 'draft'],
  approved: ['publishing'],
  publishing: ['published', 'reconcile'],
  published: [],
  reconcile: ['publishing'],
};
export const canTransition = (from: Stage, to: Stage) => transitions[from].includes(to);
export const publishTargets = ['HiMarket', 'Nacos', 'Higress'] as const;
export type PublishTarget = (typeof publishTargets)[number];
export type PublishResult = 'pending' | 'confirmed' | 'unconfirmed' | 'skipped';
export interface RegistrationInput {
  name: string;
  team: string;
  endpoint: string;
  nacosRef?: string;
}
export interface Registration extends RegistrationInput {
  id: string;
  version: number;
  stage: Stage;
  audit: string[];
  release?: { operationId: string; version: number; results: Record<PublishTarget, PublishResult> };
}
export interface Registry {
  list(): Registration[];
  create(input: RegistrationInput): Registration;
  edit(id: string, input: RegistrationInput): Registration;
  advance(id: string, to: 'review' | 'approved' | 'draft', reason?: string): Registration;
  publish(id: string, simulatedFailure?: PublishTarget): Promise<void>;
}
export type ChatResourceOption = {
  id: string;
  label: string;
  description: string;
  source?: string;
};

export const resourceCategories = [
  '全部',
  'MCP 工具',
  'Skill',
  '模型',
  '知识库',
  '插件',
  '代码',
  '服务',
  '工作流',
] as const;
export type ResourceCategory = (typeof resourceCategories)[number];
export type CatalogKind = Exclude<ResourceCategory, '全部'>;
export type CatalogRow = {
  id: string;
  kind: CatalogKind;
  name: string;
  description: string;
  scope: 'example' | 'local' | 'runtimeGrant' | 'enterprise';
  source?: string;
  version?: string;
  detail?: string;
};
export type CatalogState =
  | { state: 'loading' | 'unconnected' | 'forbidden' | 'error'; message: string }
  | {
      state: 'ready';
      rows: readonly CatalogRow[];
      kinds: readonly CatalogKind[];
      message: string;
      partial?: boolean;
    };
export const managedResourceKinds = { 模型: 'MODEL', Skill: 'SKILL', 'MCP 工具': 'MCP' } as const;
export type ManagedCatalogKind = keyof typeof managedResourceKinds;
export type ManagedCatalogFilter = 'AVAILABLE' | 'REQUESTABLE';
export type ManagedCatalogAccess = ManagedCatalogFilter | 'BLOCKED' | 'NOT_AUTHORIZED';
export type ManagedCatalogCompatibility =
  'COMPATIBLE' | 'ADAPTER_REQUIRED' | 'INCOMPATIBLE' | 'UNKNOWN';
export type ManagedCatalogList = {
  mode: 'list';
  kind: (typeof managedResourceKinds)[ManagedCatalogKind];
  accessState: ManagedCatalogFilter;
  q?: string;
  cursor?: string;
};
export type ManagedCatalogRequest = ManagedCatalogList | { mode: 'detail'; id: string };
export type ManagedCatalogRow = {
  id: string;
  kind: ManagedCatalogList['kind'];
  name: string;
  description: string;
  version: string | null;
  accessState: ManagedCatalogAccess;
  compatibility: ManagedCatalogCompatibility;
};
export type ManagedCatalogReply =
  | { state: 'ready'; items: ManagedCatalogRow[]; nextCursor: string | null }
  | { state: 'ready'; detail: ManagedCatalogRow }
  | { state: string; httpStatus?: number };
export type ResourceCatalog = {
  snapshot: CatalogState;
  refresh?: () => void;
  register?: () => void;
  managed?: {
    sessionKey: string;
    read: (request: ManagedCatalogRequest) => Promise<ManagedCatalogReply>;
  };
};
export interface HarnessStatus {
  installed: boolean;
  configured: boolean;
  version?: string;
  detail: string;
  chatModels?: { id: string; label: string; model?: string }[];
  chatResources?: {
    localSkills: ChatResourceOption[];
    devMcps: ChatResourceOption[];
    warnings: string[];
    enterpriseConnected: boolean;
    enterpriseConfigured?: boolean;
    enterpriseEmployee?: string;
    enterpriseSkills?: ChatResourceOption[];
    enterpriseMcps?: ChatResourceOption[];
  };
  diagnostics?: {
    nodeVersion: string;
    expectedVersion: string;
    runtimePath?: string;
    runtimeVersion?: string;
    runtimeReady: boolean;
    keyPresent: boolean;
    mode: string;
  };
}
export const textSkills = [
  { id: '', label: '不使用模板' },
  { id: 'design-review', label: '技术方案评审' },
  { id: 'task-breakdown', label: '任务拆解' },
] as const;
export type ChatSkillId = (typeof textSkills)[number]['id'];
export interface HarnessResult {
  sessionId: string;
  finalResponse: string;
  finishReason: string;
}
