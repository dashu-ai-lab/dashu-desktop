import {
  managedResourceKinds,
  type CatalogRow,
  type ManagedCatalogKind,
  type ManagedCatalogRow,
} from '../../domain/model';

export const catalogScopeLabel: Record<CatalogRow['scope'], string> = {
  example: '离线示例',
  local: '本机联调',
  runtimeGrant: '独立运行授权',
  enterprise: '企业目录',
};
export const catalogKey = (row: CatalogRow) =>
  JSON.stringify([row.scope, row.kind, row.id, row.version]);

export const managedKinds = Object.keys(managedResourceKinds) as ManagedCatalogKind[];
export const managedKindLabel: Record<ManagedCatalogRow['kind'], ManagedCatalogKind> = {
  MODEL: '模型',
  SKILL: 'Skill',
  MCP: 'MCP 工具',
};
export const managedAccessLabel: Record<ManagedCatalogRow['accessState'], string> = {
  AVAILABLE: '可使用',
  REQUESTABLE: '可申请',
  BLOCKED: '已阻断',
  NOT_AUTHORIZED: '未授权',
};
export const managedCompatibilityLabel: Record<ManagedCatalogRow['compatibility'], string> = {
  COMPATIBLE: '兼容',
  ADAPTER_REQUIRED: '需适配',
  INCOMPATIBLE: '不兼容',
  UNKNOWN: '兼容性未知',
};
export const resourceReadErrors: Record<string, string> = {
  unauthenticated: '会话无法访问资源目录，请重新登录。',
  forbidden: '当前账号没有查看该目录的权限。',
  notConnected: '当前环境尚未启用资源目录接口。',
  dependencyUnavailable: '资源目录的授权或发布依赖尚未就绪。',
  resourceNotFound: '资源不存在或对当前账号不可见。',
  connectionError: '无法连接资源目录。',
  timeout: '资源目录查询超时。',
  invalidQuery: '资源查询条件无效。',
  invalidResponse: '资源目录返回的数据不符合读取协议。',
};
