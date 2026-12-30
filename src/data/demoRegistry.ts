import {
  canTransition,
  publishTargets,
  stageLabels,
  type Registration,
  type RegistrationInput,
  type Registry,
} from '../domain/model';

import { resourceCategories, type CatalogRow, type CatalogState } from '../domain/model';

const demoCatalogRows: readonly CatalogRow[] = [
  {
    id: 'demo:order.lookup',
    name: '订单状态查询',
    kind: 'MCP 工具',
    description: '仅查询订单状态，不执行退款或修改。',
    source: '交易平台组',
    detail: '输入：订单号。输出：状态、更新时间。',
    scope: 'example',
  },
  {
    id: 'demo:review.checklist',
    name: '技术方案评审助手',
    kind: 'Skill',
    description: '按固定结构整理技术方案的评审检查项。',
    source: '工程效能组',
    detail: '检查主责系统、接口与数据变更、兼容迁移、测试方案和回滚。',
    scope: 'example',
  },
  {
    id: 'demo:deepseek.reasoning',
    name: 'DeepSeek 推理',
    kind: '模型',
    description: '用于拆解任务、编写规划和整理验收条件。',
    source: 'AI 平台组',
    detail: '示例不代表当前模型授权或额度。',
    scope: 'example',
  },
  {
    id: 'demo:engineering.docs',
    name: '研发规范与接口契约',
    kind: '知识库',
    description: '面向研发的工程规范、变更约定及接口证据。',
    source: '研发治理组',
    scope: 'example',
  },
  {
    id: 'demo:artifact.review',
    name: '制品检查适配器',
    kind: '插件',
    description: '展示受管插件的来源与审批边界。',
    source: '工程效能组',
    scope: 'example',
  },
  {
    id: 'demo:code.order',
    name: '订单服务代码',
    kind: '代码',
    description: '订单业务的主应用仓库。',
    source: '交易平台组',
    scope: 'example',
  },
  {
    id: 'demo:service.order',
    name: '订单服务',
    kind: '服务',
    description: '订单生命周期管理服务。',
    source: '交易平台组',
    scope: 'example',
  },
];
export const demoResourceCatalog: CatalogState = {
  state: 'ready',
  rows: demoCatalogRows,
  kinds: resourceCategories.filter((kind) => kind !== '全部'),
  message: '离线开发目录 · 仅展示示例，未同步授权目录',
};

const key = 'dashu-ai-desktop:registrations:v1';
const previousKey = key.replace(/^dashu-/, 'enterprise-');
const seed: Registration[] = [
  {
    id: 'MCP-101',
    name: '订单状态查询',
    team: '交易平台组',
    endpoint: 'https://mcp.example.com/orders',
    nacosRef: 'demo/orders@v1',
    version: 1,
    stage: 'review',
    audit: ['v1 · 提交待审核（演示）'],
  },
];

export function createDemoRegistry(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Registry {
  const list = (): Registration[] => {
    const current = storage.getItem(key);
    const previous = current === null ? storage.getItem(previousKey) : null;
    const stored = JSON.parse(current ?? previous ?? JSON.stringify(seed)) as Registration[];
    // 只在新键不存在时迁移旧数据，不覆盖已保存的新版本。
    if (previous !== null) storage.setItem(key, previous);
    return stored.map((item) => ({ ...item, version: item.version ?? 1 }));
  };
  const save = (items: Registration[]) => storage.setItem(key, JSON.stringify(items));
  const record = (item: Registration, event: string) =>
    item.audit.push(`${new Date().toLocaleString('zh-CN')} · v${item.version} · ${event}（演示）`);
  const update = (id: string, change: (item: Registration, items: Registration[]) => void) => {
    const items = list();
    const item = items.find((entry) => entry.id === id);
    if (!item) throw new Error('资源不存在。');
    change(item, items);
    save(items);
    return item;
  };
  const validate = (
    input: RegistrationInput,
    items: Registration[],
    editingId?: string,
  ): RegistrationInput => {
    const name = input.name.trim();
    const team = input.team.trim();
    const nacosRef = input.nacosRef?.trim() || undefined;
    let url: URL;
    try {
      url = new URL(input.endpoint.trim());
    } catch {
      throw new Error('请输入有效的 HTTPS 地址。');
    }
    if (
      !name ||
      !team ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('名称和负责人团队为必填。地址须为 HTTPS，且不含凭据、参数或片段。');
    if (items.some((item) => item.id !== editingId && item.endpoint === url.href))
      throw new Error('该服务地址已登记。');
    return { name, team, endpoint: url.href, nacosRef };
  };

  const recovered = list();
  const interrupted = recovered.filter((item) => item.stage === 'publishing');
  if (interrupted.length) {
    interrupted.forEach((item) => {
      item.stage = 'reconcile';
      if (item.release)
        for (const target of publishTargets) {
          if (item.release.results[target] === 'pending')
            item.release.results[target] = 'unconfirmed';
        }
      record(item, '应用重启，发布结果待核对');
    });
    save(recovered);
  }

  return {
    list,
    create(input) {
      const items = list();
      const item: Registration = {
        ...validate(input, items),
        id: `MCP-${crypto.randomUUID()}`,
        version: 1,
        stage: 'draft',
        audit: [],
      };
      record(item, '创建草稿');
      save([item, ...items]);
      return item;
    },
    edit(id, input) {
      return update(id, (item, items) => {
        if (item.stage !== 'draft') throw new Error('只有草稿可以编辑。');
        const next = validate(input, items, id);
        if (
          item.name === next.name &&
          item.team === next.team &&
          item.endpoint === next.endpoint &&
          item.nacosRef === next.nacosRef
        )
          return;
        Object.assign(item, next, { version: item.version + 1 });
        record(item, '保存草稿变更');
      });
    },
    advance(id, to, reason) {
      if (to !== 'review' && to !== 'approved' && to !== 'draft')
        throw new Error('发布状态须由发布流程更新。');
      return update(id, (item) => {
        if (!canTransition(item.stage, to)) throw new Error('当前状态不允许执行此操作。');
        const note = reason?.trim();
        if (to === 'draft' && !note) throw new Error('请填写审核退回原因。');
        item.stage = to;
        record(item, to === 'draft' ? `审核退回：${note}` : stageLabels[to]);
      });
    },
    async publish(id, simulatedFailure) {
      const started = update(id, (item) => {
        if (!canTransition(item.stage, 'publishing')) throw new Error('当前状态不允许发布。');
        item.release ??= {
          operationId: crypto.randomUUID(),
          version: item.version,
          results: {
            HiMarket: 'pending',
            Nacos: item.nacosRef ? 'pending' : 'skipped',
            Higress: 'pending',
          },
        };
        record(
          item,
          `${item.stage === 'reconcile' ? '重新核对并模拟补发' : '开始发布'} · ${item.release.operationId}`,
        );
        item.stage = 'publishing';
      });
      await wait(400);
      update(id, (item) => {
        const release = item.release;
        if (
          item.stage !== 'publishing' ||
          !release ||
          release.operationId !== started.release?.operationId
        )
          return;
        for (const target of publishTargets) {
          const previous = release.results[target];
          if (previous === 'skipped' || previous === 'confirmed') continue;
          release.results[target] = target === simulatedFailure ? 'unconfirmed' : 'confirmed';
          record(
            item,
            `${target}：${release.results[target] === 'confirmed' ? '已确认' : '回执未确认'}`,
          );
        }
        item.stage = publishTargets.some((target) => release.results[target] === 'unconfirmed')
          ? 'reconcile'
          : 'published';
        record(item, stageLabels[item.stage]);
      });
    },
  };
}
