import {
  readdirSync,
  lstatSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
} from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { root } from './environment.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const maxSkillBytes = 64 * 1024;
const readRegular = (path, max) => {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > max || realpathSync(path) !== path)
    throw new Error('invalid resource file');
  const contents = readFileSync(path, 'utf8');
  if (Buffer.byteLength(contents) > max) throw new Error('resource too large');
  return contents;
};

// Only explicit local skill roots; never load a user's entire plugin installation.
export function discoverChatResources(env = process.env) {
  const skills = [],
    mcps = [],
    warnings = [];
  const roots = [
    ...new Set([
      join(root, '.dsh', 'skills'),
      join(root, '.agents', 'skills'),
      ...(env.HOME && isAbsolute(env.HOME)
        ? [join(env.HOME, '.dsh', 'skills'), join(env.HOME, '.agents', 'skills')]
        : []),
      ...(env.ENTERPRISE_LOCAL_SKILLS_DIR ? [env.ENTERPRISE_LOCAL_SKILLS_DIR] : []),
    ]),
  ];
  for (const dir of roots) {
    if (!isAbsolute(dir)) {
      warnings.push('本地 Skill 目录必须为绝对路径。');
      continue;
    }
    let entries;
    try {
      if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir)
        throw new Error('invalid root');
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') warnings.push('部分本地 Skill 目录无法安全读取。');
      continue;
    }
    for (const entry of entries.slice(0, 256)) {
      if (skills.length >= 128) break;
      const path = entry.isDirectory()
        ? join(dir, entry.name, 'SKILL.md')
        : entry.isFile() && entry.name.endsWith('.md')
          ? join(dir, entry.name)
          : null;
      if (!path) continue;
      try {
        const contents = readRegular(path, maxSkillBytes);
        const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(contents);
        if (!match) continue;
        const meta = parse(match[1], { maxAliasCount: 0 });
        if (
          typeof meta?.name !== 'string' ||
          meta.name.length > 64 ||
          !skillName.test(meta.name) ||
          typeof meta.description !== 'string' ||
          !meta.description.trim()
        )
          continue;
        // Respect explicit invocation restrictions; this UI only supports model-invocable skills.
        if (
          (meta['disable-model-invocation'] !== undefined &&
            meta['disable-model-invocation'] !== false) ||
          (meta['user-invocable'] !== undefined && meta['user-invocable'] !== true)
        )
          continue;
        skills.push({
          id: `local-skill:${sha(path + '\0' + contents)}`,
          label: meta.name,
          description: meta.description.slice(0, 300),
          source: dir,
          contents,
        });
      } catch (e) {
        if (e.code !== 'ENOENT') warnings.push('部分 Skill 文件格式不受支持或不可读。');
      }
    }
  }
  // Explicit development-only loopback MCP fixture. Never treat this as the enterprise catalog.
  if (env.ENTERPRISE_DEV_MCP_CONFIG) {
    try {
      const path = env.ENTERPRISE_DEV_MCP_CONFIG;
      if (!isAbsolute(path)) throw new Error('invalid path');
      const entries = JSON.parse(readRegular(path, 32 * 1024));
      if (!Array.isArray(entries) || entries.length > 16) throw new Error('invalid config');
      const names = new Set();
      for (const entry of entries) {
        if (
          !entry ||
          typeof entry.name !== 'string' ||
          !/^[A-Za-z0-9_-]{1,32}$/.test(entry.name) ||
          names.has(entry.name) ||
          typeof entry.url !== 'string'
        )
          throw new Error('invalid server');
        const url = new URL(entry.url);
        if (
          url.protocol !== 'http:' ||
          !['127.0.0.1', '[::1]'].includes(url.hostname) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw new Error('only loopback development endpoints');
        names.add(entry.name);
        mcps.push({
          id: `dev-mcp:${sha(entry.name + '\0' + url.href)}`,
          label: entry.name,
          description: '本机联调 MCP（非企业授权）',
          url: url.href,
        });
      }
    } catch {
      mcps.length = 0;
      warnings.push('本机联调 MCP 配置无效，仅支持明确配置的回环 HTTP 端点。');
    }
  }
  return { skills, mcps, warnings: [...new Set(warnings)] };
}
export function publicChatResources(catalog, enterprise = {}) {
  return {
    localSkills: catalog.skills.map(({ contents, ...item }) => item),
    devMcps: catalog.mcps.map(({ url, ...item }) => item),
    warnings: [...catalog.warnings, ...(enterprise.warnings ?? [])],
    enterpriseConnected: enterprise.connected === true,
    enterpriseConfigured: enterprise.configured === true,
    enterpriseEmployee: enterprise.employee,
    enterpriseSkills: enterprise.skills ?? [],
    enterpriseMcps: enterprise.mcps ?? [],
  };
}

function enterpriseConfig(env) {
  if (!env.ENTERPRISE_CONTROL_URL && !env.ENTERPRISE_CONTROL_TOKEN) return null;
  // The current control-plane binary explicitly supports local-demo only.
  const url = new URL(env.ENTERPRISE_CONTROL_URL);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    Number(url.port) < 1024 ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    typeof env.ENTERPRISE_CONTROL_TOKEN !== 'string' ||
    env.ENTERPRISE_CONTROL_TOKEN.length < 24
  )
    throw new Error('控制面联调配置无效。');
  return { base: url.origin, token: env.ENTERPRISE_CONTROL_TOKEN };
}
async function controlRequest(config, path, body) {
  try {
    const response = await fetch(config.base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
      throw new Error(
        response.status === 403
          ? '授权已撤销或资源版本已变更。'
          : response.status === 401
            ? '企业联调身份无效。'
            : '控制面请求失败。',
      );
    const text = await response.text();
    if (Buffer.byteLength(text) > 3 * 1024 * 1024) throw new Error('控制面响应超限。');
    return JSON.parse(text);
  } catch (e) {
    throw new Error(
      [
        '授权已撤销或资源版本已变更。',
        '企业联调身份无效。',
        '控制面请求失败。',
        '控制面响应超限。',
      ].includes(e.message)
        ? e.message
        : '无法连接控制面，请检查本机联调服务。',
    );
  }
}
const enterpriseId = /^enterprise:[0-9a-f]{32}$/;
const rawId = /^[0-9a-f]{32}$/;
function validCatalogItem(item) {
  return (
    item &&
    enterpriseId.test(item.id) &&
    rawId.test(item.resource_id) &&
    rawId.test(item.version_id) &&
    ['SKILL', 'MCP'].includes(item.kind) &&
    typeof item.label === 'string' &&
    typeof item.description === 'string' &&
    (item.kind === 'SKILL'
      ? skillName.test(item.label)
      : Array.isArray(item.tools) &&
        item.tools.length > 0 &&
        item.tools.every((t) => typeof t === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(t)))
  );
}
export async function discoverEnterpriseResources(env = process.env) {
  try {
    const config = enterpriseConfig(env);
    if (!config) return {};
    const actor = await controlRequest(config, '/api/v1/me');
    if (actor.Role !== 'employee' || typeof actor.ID !== 'string')
      throw new Error('必须配置员工联调身份。');
    const rows = await controlRequest(config, '/api/v1/catalog');
    if (!Array.isArray(rows) || rows.some((item) => !validCatalogItem(item)))
      throw new Error('企业目录响应无效。');
    const options = (kind) =>
      rows
        .filter((r) => r.kind === kind)
        .map((r) => ({
          id: r.id,
          label: r.label,
          description: r.description + (r.tools?.length ? `：${r.tools.join('、')}` : ''),
          source: `已发布版本 ${r.version_id.slice(0, 8)}`,
        }));
    return {
      configured: true,
      connected: true,
      employee: actor.ID,
      skills: options('SKILL'),
      mcps: options('MCP'),
    };
  } catch (e) {
    return {
      configured: true,
      connected: false,
      warnings: [e.message === 'Invalid URL' ? '控制面联调地址无效。' : e.message],
    };
  }
}
export async function resolveEnterpriseSelection(input, historyIds = [], env = process.env) {
  const skillIds = (input.skillIds ?? []).filter(
    (id) => typeof id === 'string' && id.startsWith('enterprise:'),
  );
  const mcpIds = (input.mcpIds ?? []).filter(
    (id) => typeof id === 'string' && id.startsWith('enterprise:'),
  );
  const ids = [...skillIds, ...mcpIds];
  if (!ids.length && !historyIds.length) return { skills: [], mcps: [], ids: [] };
  if (
    [...ids, ...historyIds].some((id) => !enterpriseId.test(id)) ||
    new Set(ids).size !== ids.length
  )
    throw new Error('企业资源选择无效。');
  const config = enterpriseConfig(env);
  if (!config) throw new Error('企业资源库未连接。');
  const context = await controlRequest(config, '/api/v1/context', { ids, history_ids: historyIds });
  if (
    !Array.isArray(context.items) ||
    context.items.length !== ids.length ||
    !Number.isFinite(Date.parse(context.expires_at)) ||
    Date.parse(context.expires_at) <= Date.now()
  )
    throw new Error('企业执行上下文无效。');
  const seen = new Set(),
    skills = [],
    mcps = [];
  for (const item of context.items) {
    if (!validCatalogItem(item) || !ids.includes(item.id) || seen.has(item.id))
      throw new Error('企业执行上下文不匹配。');
    seen.add(item.id);
    if (
      item.kind === 'SKILL' &&
      skillIds.includes(item.id) &&
      typeof item.contents === 'string' &&
      Buffer.byteLength(item.contents) <= maxSkillBytes &&
      sha(item.contents) === item.digest
    )
      skills.push({ id: item.id, label: item.label, contents: item.contents });
    else if (item.kind === 'MCP' && mcpIds.includes(item.id) && rawId.test(item.lease))
      mcps.push({
        id: item.id,
        label: `e-${item.resource_id.slice(0, 24)}`,
        url: config.base + `/api/v1/mcp/${item.resource_id}`,
        headers: { Authorization: `Bearer ${item.lease}` },
      });
    else throw new Error('企业资源类型或制品校验失败。');
  }
  return { skills, mcps, ids };
}
export function selectChatResources(input, catalog) {
  function select(ids = [], available, kind) {
    if (!Array.isArray(ids) || ids.length > 16 || new Set(ids).size !== ids.length)
      throw new Error(`${kind} 选择无效。`);
    return ids.map((id) => {
      const item = available.find((row) => row.id === id);
      if (!item) throw new Error(`${kind} 未授权、已变更或不可用，请刷新资源选择。`);
      return item;
    });
  }
  const skills = select(input.skillIds, catalog.skills, 'Skill');
  if (new Set(skills.map((s) => s.label)).size !== skills.length)
    throw new Error('不能同时选择同名 Skill。');
  return { skills, mcps: select(input.mcpIds, catalog.mcps, 'MCP') };
}
export function composeResourceRows(selection, snapshotDir) {
  const rows = [];
  if (selection.skills.length) {
    mkdirSync(snapshotDir, { mode: 0o700 });
    for (const skill of selection.skills) {
      // Copy only the selected, versioned instructions. Never grant arbitrary filesystem/shell access.
      writeFileSync(join(snapshotDir, `${skill.label}.md`), skill.contents, {
        mode: 0o600,
        flag: 'wx',
      });
    }
    rows.push(
      { id: 'desktop-skill-registry', name: '@deepseek-ai/dsh-skill' },
      {
        id: 'desktop-skill-filesystem',
        name: '@deepseek-ai/dsh-skill-filesystem',
        config: { includeDefaultRoots: false, customSkillDirs: [snapshotDir], watch: false },
      },
      { id: 'desktop-skill-tool', name: '@deepseek-ai/dsh-tool-skill' },
    );
  }
  for (const server of selection.mcps)
    rows.push({
      id: `desktop-mcp-${server.label}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: server.label,
        transport: 'streamable-http',
        url: server.url,
        ...(server.headers ? { headers: server.headers } : {}),
        failOnStartupError: true,
        startupTimeoutMs: 8000,
        reconnect: { enabled: false },
      },
    });
  return rows;
}
