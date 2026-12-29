import { Activity, ArrowRight, Boxes, Cable, ClipboardCheck, FileText, GitBranch, Layers3, PanelLeftClose, PanelLeftOpen, Plus, Rocket, Sparkles, Plug, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type FormEvent, type ReactNode } from 'react';
import { connectProjectFixture, controlApi, PROJECT_SEARCH_MAX, resourceKinds, UnknownMutationError, type ProjectFixtureSession, type ProjectPage, type Resource, type ResourceKind as ManagedKind } from '../data/controlApi';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { chatTitle, historyInterrupted } from '../domain/chatHistory';
import { managedResourceKinds, resourceCategories, textSkills, type CatalogRow, type Nav, type ResourceCatalog, type ResourceCategory, type TaskTab, type ManagedCatalogKind, type ManagedCatalogList, type ManagedCatalogReply, type ManagedCatalogRequest, type ManagedCatalogRow } from '../domain/model';
import type { useHarness, useHarnessChat } from '../application/controllers';

type Open = (page: Nav, task?: TaskTab) => void;
export type ResourceKind = ResourceCategory;
const managedKindFor = (kind:ResourceKind):ManagedKind|'ALL' => ({'MCP 工具':'MCP',Skill:'SKILL',插件:'PLUGIN',代码:'CODE',服务:'SERVICE',工作流:'WORKFLOW'} as Partial<Record<ResourceKind,ManagedKind>>)[kind]??'ALL';
export function Home({ open, pending, openHarness, openResources, chat, connected=false }: {open: Open; pending: number; openHarness:(id?:string)=>void; openResources:(kind:ResourceKind)=>void; chat:ReturnType<typeof useHarnessChat>;connected?:boolean}) {
  const recent = chat.conversations.filter(item => item.turns.length && !item.archived).sort((a,b) => b.updatedAt - a.updatedAt).slice(0, 3);
  return <>
    <div className="home-quick-actions" aria-label="快速入口">
    <button className="primary" disabled={chat.historyState==='loading'||chat.historyState==='blocked'} onClick={()=>{chat.start();openHarness();}}><Sparkles size={16}/>新建对话</button>
    <button className="secondary" onClick={()=>open('workflow')}><Activity size={16}/>流程编排</button>
    <button className="secondary" onClick={()=>openResources('全部')}><Boxes size={16}/>资源中心</button>
    <button className="secondary" onClick={()=>open('projects')}><Layers3 size={16}/>项目空间</button>
    <button className="secondary" onClick={()=>open('inbox')}><ClipboardCheck size={16}/>我的待办{!connected&&` (${pending})`}</button></div>
    <h2>最近对话</h2><div className="stack">{recent.map(item => <button key={item.id} className="row card" onClick={()=>openHarness(item.id)}><span className="rowtext"><strong>{chatTitle(item)}</strong><small>{new Date(item.updatedAt).toLocaleString('zh-CN')}</small></span><ArrowRight size={16}/></button>)}{!recent.length&&<p>{chat.historyState==='loading'?'正在加载本机会话…':'暂无最近对话。'}</p>}</div>
    {!connected&&<><h2>最近任务</h2><button className="row card" onClick={() => open('projects','spec')}><span className="rowtext"><strong>订单取消后退券</strong><small>交易系统 · 技术方案 v3</small></span><span className="pill review">待技术评审</span><ArrowRight size={16}/></button></>}</>;
}
const tabs: {id:TaskTab; label:string}[] = [{id:'impact',label:'影响分析'},{id:'spec',label:'技术方案'},{id:'verify',label:'开发验证'}];
const services = {
  order:{name:'订单服务',team:'交易平台组',repos:['order-service · 主应用','order-contracts · 接口契约'],env:'订单测试环境 · 专用验证目标',pipeline:'订单 CI：构建 / 部署测试 / 接口验证'},
  coupon:{name:'优惠券服务',team:'营销平台组',repos:['coupon-service · 主应用','coupon-events · 退券事件'],env:'优惠券联调环境',pipeline:'优惠券 CI：构建 / 幂等回归'},
  payment:{name:'支付服务',team:'支付平台组'},
  cart:{name:'购物车服务',team:'交易平台组'},
  checkout:{name:'结算服务',team:'交易平台组'},
  inventory:{name:'库存中心',team:'商品平台组',repos:['inventory-service · 主应用','inventory-events · 事件契约'],env:'库存联调环境 · 独立数据集',pipeline:'库存 CI：契约检查 / 部署联调 / 一致性验证'},
  fulfillment:{name:'履约服务',team:'履约平台组'},
  risk:{name:'风控服务',team:'风险平台组'},
  notify:{name:'消息通知服务',team:'基础平台组'},
  member:{name:'会员服务',team:'用户平台组'},
  event:{name:'交易事件服务',team:'交易平台组'},
  ledger:{name:'对账服务',team:'财务平台组'},
  warehouse:{name:'仓储协同服务',team:'供应链组',repos:['warehouse-sync · 仓储同步'],env:'仓储联调环境',pipeline:'仓储 CI：同步回归验证'},
  knowledge:{name:'研发知识平台',team:'工程效能组',repos:['engineering-knowledge · 文档来源'],env:'知识解析测试环境',pipeline:'知识索引：文档解析 / 增量构建'},
  access:{name:'知识访问服务',team:'工程效能组',repos:['knowledge-access · 检索授权服务'],env:'检索授权测试环境',pipeline:'知识访问 CI：文档权限回归'},
} satisfies Record<string,{name:string;team:string;repos?:string[];env?:string;pipeline?:string}>;
type ServiceId = keyof typeof services;
type Relation = '主责' | '上游' | '下游' | '协作' | '待确认';
type ServiceLink = readonly [ServiceId, Relation];
const projects = [
  {id:'order',name:'交易体验升级',team:'交易平台组',status:'进行中',links:[['order','主责'],['cart','上游'],['checkout','上游'],['coupon','下游'],['notify','下游'],['fulfillment','下游'],['payment','协作'],['inventory','协作'],['risk','协作'],['member','协作'],['event','协作'],['ledger','待确认']],task:'订单取消后退券',taskRef:'REQ-0241 · 技术方案 v3'},
  {id:'stock',name:'库存协同改造',team:'商品平台组',status:'进行中',links:[['inventory','主责'],['order','上游'],['warehouse','下游'],['fulfillment','协作']],task:'库存预占超时释放',taskRef:'REQ-0318 · 待需求确认'},
  {id:'knowledge',name:'研发知识治理',team:'工程效能组',status:'规划中',links:[['knowledge','主责'],['access','下游']],task:'检查政策文档的检索权限',taskRef:'REQ-0426 · 待排期'},
] as const satisfies ReadonlyArray<{id:string;name:string;team:string;status:string;links:readonly ServiceLink[];task:string;taskRef:string}>;
type ProjectId = typeof projects[number]['id'];

type ProjectLoad<T> = {status:'loading'} | {status:'ready';value:T} | {status:'error';message:string};
function ProjectRead<T>({load,children}:{load:(signal:AbortSignal)=>Promise<T>;children:(value:T)=>ReactNode}) {
  const [state,setState]=useState<ProjectLoad<T>>({status:'loading'});
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return load(signal);
    }).then(value=>{
      if(!signal.aborted)setState({status:'ready',value});
    }).catch(error=>{
      if(!signal.aborted)setState({status:'error',message:error instanceof Error?error.message:'项目数据读取失败。'});
    });
    return ()=>controller.abort();
  },[load,attempt]);
  if(state.status==='loading')return <p role="status">正在读取联调数据…</p>;
  if(state.status==='error')return <div className="error" role="alert">{state.message}{' '}<button type="button" className="secondary" onClick={()=>{setState({status:'loading'});setAttempt(v=>v+1);}}>重试</button></div>;
  return <>{children(state.value)}</>;
}

type ProjectPageLoader<T> = (cursor:string|undefined,signal:AbortSignal)=>Promise<ProjectPage<T>>;
function ProjectPages<T>({load,empty,children}:{load:ProjectPageLoader<T>;empty:string;children:(items:T[])=>ReactNode}) {
  const [cursors,setCursors]=useState<(string|undefined)[]>([undefined]);
  const index=cursors.length-1;
  const cursor=cursors[index];
  const read=useCallback((signal:AbortSignal)=>load(cursor,signal),[cursor,load]);
  return <>
    {index>0&&<div className="actions"><button type="button" className="secondary" onClick={()=>setCursors([undefined])}>返回第一页</button><button type="button" className="secondary" onClick={()=>setCursors(cursors.slice(0,-1))}>上一页</button></div>}
    <ProjectRead key={JSON.stringify([index,cursor])} load={read}>{page=>{
      const next=page.nextCursor;
      const repeated=next!==null&&cursors.includes(next);
      return <>
        {page.items.length?children(page.items):<p>{index===0&&next===null?empty:'本页没有可显示的记录。'}</p>}
        {repeated&&<p className="error" role="alert">分页游标重复，请返回第一页核对。</p>}
        {(next!==null||index>0)&&<div className="actions"><small>第 {index+1} 页</small><button type="button" className="secondary" disabled={next===null||repeated} onClick={()=>{if(next!==null&&!repeated)setCursors([...cursors,next]);}}>下一页</button></div>}
      </>;
    }}</ProjectRead>
  </>;
}

function ProjectTaskDetail({session,projectId,taskId,onBack}:{session:ProjectFixtureSession;projectId:string;taskId:string;onBack:()=>void}) {
  const [revision,refresh]=useState(0);
  const task=useCallback((signal:AbortSignal)=>session.task(projectId,taskId,signal),[session,projectId,taskId]);
  const events=useCallback((cursor:string|undefined,signal:AbortSignal)=>session.taskEvents(taskId,{cursor,signal}),[session,taskId]);
  return <section className="stack" aria-label="项目任务详情">
    <div className="actions"><button type="button" className="secondary" onClick={onBack}>返回项目任务</button><button type="button" className="secondary" onClick={()=>refresh(value=>value+1)}>刷新任务</button></div>
    <ProjectRead key={revision} load={task}>{item=><>
      <section className="card pad stack"><strong>{item.stage}</strong><small>任务：{item.id} · 状态：{item.status}</small><small>计划执行位置：{item.executionMode==='LOCAL'?'本机':'后台'}（仅展示联调记录）</small><small>操作编号：{item.operationID} · 更新：{new Date(item.updatedAt).toLocaleString()}</small></section>
      <strong>任务事件</strong>
      <ProjectPages load={events} empty="暂无任务事件。">{items=><ol className="stack">{items.map(event=><li className="row card" key={event.id}><span className="rowtext"><strong>{event.summary || event.type}</strong><small>#{event.sequence} · {event.type} · {new Date(event.occurredAt).toLocaleString()}</small></span></li>)}</ol>}</ProjectPages>
    </>}</ProjectRead>
  </section>;
}

function ProjectFixtureDetail({session,id,onBack}:{session:ProjectFixtureSession;id:string;onBack:()=>void}) {
  const [tab,setTab]=useState<'tasks'|'services'>('tasks');
  const [taskId,setTaskId]=useState<string>();
  const project=useCallback((signal:AbortSignal)=>session.project(id,signal),[session,id]);
  const tasks=useCallback((cursor:string|undefined,signal:AbortSignal)=>session.tasks(id,{cursor,signal}),[session,id]);
  const services=useCallback((cursor:string|undefined,signal:AbortSignal)=>session.services(id,{cursor,signal}),[session,id]);
  return <div className="stack">
    <div className="actions"><button className="secondary" onClick={onBack}>返回项目列表</button></div>
    <ProjectRead load={project}>{item=><>
      <section className="card pad"><strong>{item.name}</strong><p>{item.description || '暂无项目说明。'}</p><small>{item.id}</small></section>
      <div hidden={taskId!==undefined}><div className="stack">
        <div className="tabs" aria-label="项目视图"><button aria-pressed={tab==='tasks'} onClick={()=>setTab('tasks')}>项目任务</button><button aria-pressed={tab==='services'} onClick={()=>setTab('services')}>关联服务</button></div>
        {tab==='tasks'?<ProjectPages key="tasks" load={tasks} empty="当前项目暂无可见任务。">{items=><div className="stack">{items.map(item=><button type="button" className="row card" key={item.id} onClick={()=>setTaskId(item.id)}><span className="rowtext"><strong>{item.stage}</strong><small>{item.id}</small></span><span className="pill">{item.status}</span><ArrowRight size={16}/></button>)}</div>}</ProjectPages>:<ProjectPages key="services" load={services} empty="当前项目暂无可见关联服务。">{items=><div className="stack">{items.map(item=><div className="row card" key={item.id}><span className="rowtext"><strong>{item.name}</strong><small>{item.description || item.id}</small></span><span className="pill">{item.status}</span></div>)}</div>}</ProjectPages>}
      </div></div>
      {taskId&&<ProjectTaskDetail key={taskId} session={session} projectId={id} taskId={taskId} onBack={()=>setTaskId(undefined)}/>}
    </>}</ProjectRead>
  </div>;
}

export function ProjectFixtureWorkspace({onExit}:{onExit:()=>void}) {
  const [session,setSession]=useState<ProjectFixtureSession>();
  const [projectId,setProjectId]=useState<string>();
  const [query,setQuery]=useState('');
  const [search,setSearch]=useState({query:'',version:0});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const connecting=useRef<AbortController|null>(null);
  useEffect(()=>()=>connecting.current?.abort(),[]);
  const loadProjects=useCallback((cursor:string|undefined,signal:AbortSignal)=>{
    if(!session)throw new Error('项目联调尚未连接。');
    return session.projects({cursor,signal,query:search.query});
  },[session,search]);
  function submitSearch(event:FormEvent<HTMLFormElement>){event.preventDefault();setSearch(previous=>({query:query.trim(),version:previous.version+1}));}
  function clearSearch(){setQuery('');setSearch(previous=>({query:'',version:previous.version+1}));}
  async function connect(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=event.currentTarget, token=String(new FormData(form).get('token')??'').trim();
    if(!token||connecting.current)return;
    const controller=new AbortController();
    connecting.current=controller;
    form.reset();setBusy(true);setError('');
    try {
      const next=await connectProjectFixture(token,controller.signal);
      if(!controller.signal.aborted)setSession(next);
    } catch(cause) {if(!controller.signal.aborted)setError(cause instanceof Error?cause.message:'项目联调连接失败。');}
    finally {connecting.current=null;if(!controller.signal.aborted)setBusy(false);}
  }
  function disconnect(){setSession(undefined);setProjectId(undefined);clearSearch();setError('');}
  return <div className="stack">
    <div className="workflow-page-tools spread"><small className="offline-status"><span className="status-dot"/>隔离项目联调 · 模拟数据 · 只读</small><div className="actions">{session&&<button className="secondary" onClick={disconnect}>断开</button>}<button className="secondary" onClick={onExit}>返回本地示例</button></div></div>
    {!session?<section className="card pad stack"><strong>连接项目联调服务</strong><p>使用独立联调令牌，不沿用办公控制面或智能对话身份。离开项目页面即断开。</p>
      <form className="form connection-form" onSubmit={connect}><label>项目联调令牌<input name="token" type="password" autoComplete="off" required disabled={busy}/></label><div className="actions"><button className="primary" type="submit" disabled={busy}>{busy?'正在验证…':'连接项目联调'}</button></div></form>
      {error&&<div role="alert" className="error">{error}</div>}
    </section>:<><small>当前联调身份：{session.employee}</small>{projectId?<ProjectFixtureDetail key={projectId} session={session} id={projectId} onBack={()=>setProjectId(undefined)}/>:<>
      <form className="filters" role="search" aria-label="搜索联调项目" onSubmit={submitSearch}><input type="search" aria-label="项目名称或说明" placeholder="按项目名称或说明搜索" value={query} maxLength={PROJECT_SEARCH_MAX} onChange={e=>setQuery(e.target.value)}/><button type="submit" className="secondary">搜索</button>{(query||search.query)&&<button type="button" className="subtle" onClick={clearSearch}>清除</button>}</form>
      {search.query&&<small>当前搜索：{search.query}</small>}
      <ProjectPages key={search.version} load={loadProjects} empty={search.query?'没有匹配的联调项目。':'当前身份暂无可见项目。'}>{items=><div className="stack">{items.map(item=><button className="row card" key={item.id} onClick={()=>setProjectId(item.id)}><span className="rowtext"><strong>{item.name}</strong><small>{item.description || item.id}</small></span><ArrowRight size={16}/></button>)}</div>}</ProjectPages>
    </>}</>}
  </div>;
}
export function Projects({ task, setTask, approved, approve, harness }: {task:TaskTab|null;setTask:(tab:TaskTab|null)=>void;approved:boolean;approve:()=>void;harness:ReturnType<typeof useHarness>}) {
  const [catalog,setCatalog] = useState<'repos'|'pipeline'>('repos');
  const [evidence,setEvidence] = useState(false);
  const [projectId,setProjectId] = useState<ProjectId|null>(null);
  const [projectQuery,setProjectQuery] = useState('');
  const [serviceId,setServiceId] = useState<ServiceId|null>(null);
  const [serviceQuery,setServiceQuery] = useState('');
  const [relation,setRelation] = useState<Relation|'全部'>('全部');
  const [projectView,setProjectView] = useState<'tasks'|'services'>('tasks');
  const project=projects.find(p=>p.id===projectId);
  const links:readonly ServiceLink[]=project?.links??[];
  const primary=links.find(([,role])=>role==='主责');
  const serviceLink=links.find(([id])=>id===serviceId);
  const service:{name:string;team:string;repos?:string[];env?:string;pipeline?:string}|undefined=serviceLink?services[serviceLink[0]]:undefined;
  const visibleLinks=links.filter(([id,role])=>(relation==='全部'||role===relation)&&`${services[id].name} ${services[id].team} ${id}`.toLowerCase().includes(serviceQuery.trim().toLowerCase()));
  const matches=projects.filter(p=>`${p.name} ${p.team} ${p.links.map(([id])=>services[id].name).join(' ')}`.includes(projectQuery.trim()));
  if (!task&&!project) return <>
    <div className="filters page-tools"><input type="search" aria-label="搜索项目" placeholder="搜索项目、系统或负责人团队" value={projectQuery} onChange={e=>setProjectQuery(e.target.value)}/><span className="pill">{matches.length} / {projects.length} 个项目</span></div>
    <div className="stack">{matches.map(p=><button key={p.id} className="row card" onClick={()=>{setProjectId(p.id);setProjectView('tasks');setServiceId(null);setRelation('全部');setServiceQuery('');setEvidence(false);}}>
      <span className="rowtext"><strong>{p.name}</strong><small>{p.team} · {p.links.length} 个关联服务</small></span><span className="pill">{p.status}</span><ArrowRight size={16}/>
    </button>)}</div>
    {!matches.length&&<div className="card pad">没有匹配项目，试试其他关键词。</div>}
  </>;
  if (!task&&project) return <>
    <button className="subtle" onClick={()=>service?setServiceId(null):setProjectId(null)}>{service?'返回关联服务':'返回项目列表'}</button>
    <header className="pagehead"><div className="eyebrow">{service?project.name:'PROJECTS'}</div><h1>{service?.name??project.name}</h1><p>{service?`${serviceLink?.[1]}服务 · ${service.team}`:`${project.team} · ${primary?`主责服务：${services[primary[0]].name} · `:''}${links.length} 个关联服务`}</p></header>
    {service?<section className="card pad"><div className="tabs" aria-label="服务资料"><button aria-pressed={catalog==='repos'} onClick={()=>setCatalog('repos')}>关联仓库</button><button aria-pressed={catalog==='pipeline'} onClick={()=>setCatalog('pipeline')}>环境与流水线</button></div>
      {catalog==='repos'?service.repos?.length?<div className="stack compact">{service.repos.map(repo=><div key={repo}><GitBranch size={16}/> {repo}</div>)}</div>:<p>该服务的仓库尚未配置。</p>:<div className="stack compact"><div><Activity size={16}/> {service.env??'环境尚未配置'}</div><div><Rocket size={16}/> {service.pipeline??'流水线尚未配置'}</div></div>}
    </section>:<>
      <div className="tabs" aria-label="项目视图"><button aria-pressed={projectView==='tasks'} onClick={()=>setProjectView('tasks')}>项目任务</button><button aria-pressed={projectView==='services'} onClick={()=>setProjectView('services')}>关联服务（{links.length}）</button></div>
      {projectView==='tasks'?<>
        {project.id==='order'?<button className="row card" onClick={()=>setTask('impact')}><span className="rowtext"><strong>{project.task}</strong><small>{project.taskRef}</small></span><ArrowRight size={16}/></button>:<div className="row card"><span className="rowtext"><strong>{project.task}</strong><small>{project.taskRef}</small></span><span className="pill">详情未接入</span></div>}
      </>:<>
        <p>服务关系表示项目涉及范围，不代表每条任务都会修改这些服务。打开服务再查看其工程配置。</p>
        <div className="filters"><input type="search" aria-label="搜索关联服务" placeholder="搜索服务名或团队" value={serviceQuery} onChange={e=>setServiceQuery(e.target.value)}/><select aria-label="服务关系" value={relation} onChange={e=>setRelation(e.target.value as Relation|'全部')}>{(['全部','主责','上游','下游','协作','待确认'] as const).map(role=><option key={role}>{role}</option>)}</select></div>
        <p role="status">显示 {visibleLinks.length} / {links.length} 个服务</p>
        <div className="stack">{visibleLinks.map(([id,role])=><button key={id} className="row card" onClick={()=>{setServiceId(id);setCatalog('repos');}}><span className="rowtext"><strong>{services[id].name}</strong><small>{services[id].team}</small></span><span className="pill">{role}</span><ArrowRight size={16}/></button>)}</div>
        {!visibleLinks.length&&<div className="card pad">没有匹配的关联服务。</div>}
      </>}
    </>}
  </>;
  return <><button className="subtle" onClick={()=>{setProjectId('order');setTask(null);setEvidence(false);}}>返回交易体验升级</button><header className="pagehead"><div className="eyebrow">REQ-0241 · 交易体验升级</div><h1>订单取消后退券</h1><p>主责：订单服务</p></header><div className="tabs" aria-label="任务详情">{tabs.map(t=><button key={t.id} aria-pressed={task===t.id} onClick={()=>setTask(t.id)}>{t.label}</button>)}</div><div className={evidence?'task-grid':'task-grid single'}><section className="card pad">
    {task==='impact' && <><h2>变更影响</h2><p>按系统依赖、代码契约和文档知识分层展示证据。</p><div className="stack impact"><div><b>订单服务</b><span>建议修改 · 订单取消事件</span></div><div><b>优惠券服务</b><span>联调与回归 · 退券幂等</span></div><div><b>订单事件表</b><span>待确认 · 重试与迁移影响</span></div></div><button className="secondary" onClick={()=>setEvidence(!evidence)}>{evidence?'收起证据':'展开证据'}</button></>}
    {task==='spec' && <><div className="spread"><h2>技术方案 v3</h2><span className={`pill ${approved?'published':'review'}`}>{approved?'已评审':'待技术评审'}</span></div><p>订单取消后发出领域事件，优惠券服务按订单与券编号做幂等处理，失败时由既有重试机制补偿。</p><p>验证顺序：构建候选制品，再部署到测试环境，最后运行接口测试。</p><button className="primary" disabled={approved} onClick={approve}>{approved?'本地评审已通过':'通过 v3 本地评审'}</button></>}
    {task==='verify' && <><h2>开发验证</h2><p>{approved?'本地评审已通过。下方执行 SDK 文本验证，不操作仓库或流水线。':'等待技术方案 v3 评审。评审前不能开始验证。'}</p><div className="notice"><b>DeepSeek Harness SDK</b><p>{harness.status?.detail ?? '检测本地 SDK…'} {harness.status?.version && `版本 ${harness.status.version}`}</p><button className="primary" disabled={!approved || !harness.status?.configured || harness.running} onClick={()=>void harness.run()}>{harness.running?'正在调用 SDK…':'运行 SDK 文本验证'}</button>{harness.error && <p role="alert" className="error">{harness.error}</p>}{harness.result && <div className="result"><small>{harness.result.sessionId} · {harness.result.finishReason}</small><pre>{harness.result.finalResponse}</pre></div>}</div></>}
  </section>{evidence && <aside className="card pad evidence"><h2>影响证据</h2><p><FileText size={15}/> 取消订单接口契约</p><p><GitBranch size={15}/> 订单事件定义</p><small>证据来源未同步。</small></aside>}</div></>;
}
export function Inbox({open, approved}:{open:Open;approved:boolean}) {
  return <><div className="stack">{!approved && <button className="row card" onClick={()=>open('projects','spec')}><span className="rowtext"><strong>评审「订单取消后退券」</strong><small>技术方案 v3 · 研发评审</small></span><span className="pill review">待处理</span></button>}<button className="row card" onClick={()=>open('admin')}><span className="rowtext"><strong>资源审批</strong><small>登录控制面后查看当前审批，不显示未授权计数</small></span></button>{approved && <div className="card pad">暂无待处理的本地项目事项。</div>}</div></>;
}
const catalogScopeLabel:Record<CatalogRow['scope'],string>={example:'离线示例',local:'本机联调',runtimeGrant:'独立运行授权',enterprise:'企业目录'};
const catalogKey=(row:CatalogRow)=>JSON.stringify([row.scope,row.kind,row.id,row.version]);

const managedKinds = Object.keys(managedResourceKinds) as ManagedCatalogKind[];
const managedKindLabel:Record<ManagedCatalogRow['kind'],ManagedCatalogKind>={MODEL:'模型',SKILL:'Skill',MCP:'MCP 工具'};
const managedAccessLabel:Record<ManagedCatalogRow['accessState'],string>={AVAILABLE:'可使用',REQUESTABLE:'可申请',BLOCKED:'已阻断',NOT_AUTHORIZED:'未授权'};
const managedCompatibilityLabel:Record<ManagedCatalogRow['compatibility'],string>={COMPATIBLE:'兼容',ADAPTER_REQUIRED:'需适配',INCOMPATIBLE:'不兼容',UNKNOWN:'兼容性未知'};
const resourceReadErrors:Record<string,string>={
  unauthenticated:'会话无法访问资源目录，请重新登录。',forbidden:'当前账号没有查看该目录的权限。',
  notConnected:'当前环境尚未启用资源目录接口。',dependencyUnavailable:'资源目录的授权或发布依赖尚未就绪。',
  resourceNotFound:'资源不存在或对当前账号不可见。',connectionError:'无法连接资源目录。',timeout:'资源目录查询超时。',
  invalidQuery:'资源查询条件无效。',invalidResponse:'资源目录返回的数据不符合读取协议。',
};

export function ResourceCatalogPage({catalog,initialKind='全部',openHarness}:{catalog:ResourceCatalog;initialKind?:ResourceKind;openHarness:()=>void}) {
  const [filter,setFilter]=useState<ResourceKind>(initialKind);
  const [query,setQuery]=useState('');
  const [scope,setScope]=useState<CatalogRow['scope']|''>('');
  const [selected,setSelected]=useState<string>();
  const [page,setPage]=useState(0);
  const {snapshot}=catalog;
  const read=catalog.managed?.read;
  const [listRequest,setListRequest]=useState<ManagedCatalogList>(()=>({mode:'list',
    kind:managedResourceKinds[managedKinds.find(kind=>kind===initialKind)??'模型'],accessState:'AVAILABLE'}));
  const [detailRequest,setDetailRequest]=useState<Extract<ManagedCatalogRequest,{mode:'detail'}>>();
  const request=detailRequest??listRequest;
  const [result,setResult]=useState<{request:ManagedCatalogRequest; reply:ManagedCatalogReply}>();
  useEffect(()=>{
    if(!read)return;
    let active=true;
    queueMicrotask(()=>{
      if(!active)return;
      void read(request).then(reply=>{if(active)setResult({request,reply});})
        .catch(()=>{if(active)setResult({request,reply:{state:'requestFailed'}});});
    });
    return()=>{active=false;};
  },[read,request]);
  const reply=read&&result?.request===request?result.reply:undefined;
  const remotePage=reply?.state==='ready'&&'items' in reply?reply:undefined;
  const remoteDetail=reply?.state==='ready'&&'detail' in reply?reply.detail:undefined;
  const remoteStatus=!reply?'正在读取当前账号可见的资源…':reply.state==='ready'?'当前分类没有匹配资源。':
    resourceReadErrors[reply.state]??'暂时无法读取资源，请重试。';
  const changeList=(patch:Partial<ManagedCatalogList>)=>{
    setDetailRequest(undefined);
    setListRequest({...listRequest,cursor:undefined,...patch});
  };
  const ready=snapshot.state==='ready'?snapshot:undefined;
  const supported=!!ready&&(filter==='全部'||ready.kinds.includes(filter));
  const scopes=[...new Set(ready?.rows.map(row=>row.scope))];
  const activeScope=scope&&scopes.includes(scope)?scope:'';
  const needle=query.trim().toLowerCase();
  const rows=(supported?ready.rows:[]).filter(row=>(filter==='全部'||row.kind===filter)&&(!activeScope||row.scope===activeScope)
    &&`${row.name} ${row.description} ${row.source??''} ${row.id}`.toLowerCase().includes(needle));
  const detail=rows.find(row=>catalogKey(row)===selected);
  const pages=Math.ceil(rows.length/20);
  const currentPage=Math.min(page,Math.max(0,pages-1));
  const status=!ready?snapshot.message:!supported?'该类资源的可用目录尚未接入。':ready.partial?'当前已连接来源中没有匹配资源。':'暂无匹配资源。';
  const reset=()=>{setPage(0);setSelected(undefined);};
  const search=(e:FormEvent)=>{e.preventDefault();if(read)changeList({q:query.trim()||undefined});};
  return <section className="stack" aria-label="资源中心">
    <nav className="tabs" aria-label="资源类型">{read?managedKinds.map(kind=><button type="button" key={kind}
      aria-pressed={listRequest.kind===managedResourceKinds[kind]} onClick={()=>changeList({kind:managedResourceKinds[kind]})}>{kind}</button>):
      resourceCategories.map(kind=><button type="button" key={kind} aria-pressed={filter===kind} onClick={()=>{setFilter(kind);reset();}}>{kind}</button>)}</nav>
    {read&&<nav className="tabs" aria-label="资源可用范围">{(['AVAILABLE','REQUESTABLE'] as const).map(state=><button type="button" key={state}
      aria-pressed={listRequest.accessState===state} onClick={()=>changeList({accessState:state})}>{managedAccessLabel[state]}</button>)}</nav>}
    <form className="actions page-tools" onSubmit={search}>
      <input type="search" aria-label="搜索资源" placeholder={read?'输入服务端搜索词':'搜索名称、描述或标识'} value={query} disabled={!read&&!supported}
        maxLength={read?256:undefined} onChange={e=>{setQuery(e.target.value);if(!read)reset();}}/>
      {read&&<button type="submit" className="secondary">搜索</button>}
      {scopes.length>1&&<select aria-label="资源来源" value={activeScope} onChange={e=>{const value=scopes.find(item=>item===e.target.value);setScope(value??'');reset();}}><option value="">全部来源</option>{scopes.map(item=><option key={item} value={item}>{catalogScopeLabel[item]}</option>)}</select>}
      <button type="button" className="secondary" disabled={read?!reply:!catalog.refresh||snapshot.state==='loading'} onClick={()=>{
        if(read){if(detailRequest)setDetailRequest({...detailRequest});else changeList({});}
        else {reset();catalog.refresh?.();}
      }}>刷新</button>
      <button type="button" className="primary" disabled={!catalog.register} onClick={catalog.register}><Plus size={15}/>新增资源</button>
      <button type="button" className="secondary" onClick={openHarness}>进入智能对话</button>
    </form>
    {read?<small>当前只读范围：模型、Skill、MCP 工具。目录可见状态不等于已接通执行或申请办理。
      {listRequest.q&&` · 当前搜索：${listRequest.q}`}</small>:ready&&<small>{ready.message}{supported&&!ready.partial?` · ${rows.length} 项匹配`:''}</small>}
    {!detailRequest&&<table className="managed-directory-table" aria-label="资源列表"><thead><tr><th scope="col">资源名称</th><th scope="col">类型</th><th scope="col">版本</th><th scope="col">来源</th>{read&&<th scope="col">访问与兼容性</th>}</tr></thead><tbody>
      {read?<>{remotePage?.items.map(row=><tr key={row.id}><td><button type="button" className="subtle" onClick={()=>setDetailRequest({mode:'detail',id:row.id})}>{row.name}</button><small>{row.description}</small></td>
        <td>{managedKindLabel[row.kind]}</td><td>{row.version??'—'}</td><td>{catalogScopeLabel.enterprise}</td><td>{managedAccessLabel[row.accessState]} · {managedCompatibilityLabel[row.compatibility]}</td></tr>)}
        {!remotePage?.items.length&&<tr><td colSpan={5} role={reply&&reply.state!=='ready'?'alert':'status'}>{remoteStatus}</td></tr>}</>:
        <>{rows.slice(currentPage*20,(currentPage+1)*20).map(row=><tr key={catalogKey(row)}><td><button type="button" className="subtle" aria-pressed={selected===catalogKey(row)} onClick={()=>setSelected(selected===catalogKey(row)?undefined:catalogKey(row))}>{row.name}</button><small>{row.description}</small></td><td>{row.kind}</td><td>{row.version??'—'}</td><td>{catalogScopeLabel[row.scope]}</td></tr>)}
        {!rows.length&&<tr><td colSpan={4} role={snapshot.state==='error'?'alert':'status'}>{status}</td></tr>}</>}
    </tbody></table>}
    {read&&!detailRequest&&(listRequest.cursor||remotePage?.nextCursor)&&<div className="resource-pagination">
      {listRequest.cursor&&<button type="button" className="secondary" onClick={()=>changeList({})}>返回第一页</button>}
      {remotePage?.nextCursor&&<button type="button" className="secondary" onClick={()=>changeList({cursor:remotePage.nextCursor??undefined})}>下一页</button>}
    </div>}
    {read&&detailRequest&&<section className="card pad skill-detail" aria-label="资源详情">
      {remoteDetail?<><h2>{remoteDetail.name}</h2><p>{remoteDetail.description}</p><p>资源编号：{remoteDetail.id}</p>
        <small>{managedKindLabel[remoteDetail.kind]} · {remoteDetail.version??'暂无可见活动版本'} · {managedAccessLabel[remoteDetail.accessState]} · {managedCompatibilityLabel[remoteDetail.compatibility]}</small></>:
        <p role={reply?'alert':'status'}>{remoteStatus}</p>}
      <button type="button" className="secondary" onClick={()=>changeList({cursor:listRequest.cursor})}>返回列表并重新读取</button>
    </section>}
    {pages>1&&<div className="resource-pagination"><button type="button" className="secondary" disabled={currentPage===0} onClick={()=>{setPage(currentPage-1);setSelected(undefined);}}>上一页</button><small>{currentPage+1} / {pages}</small><button type="button" className="secondary" disabled={currentPage+1>=pages} onClick={()=>{setPage(currentPage+1);setSelected(undefined);}}>下一页</button></div>}
    {detail&&<section className="card pad skill-detail" aria-label={`${detail.name}详情`}><h2>{detail.name}</h2><p>{detail.detail??detail.description}</p><small>{[catalogScopeLabel[detail.scope],detail.source,detail.version].filter(Boolean).join(' · ')}</small></section>}
  </section>;
}

type Registration = Omit<Resource,'id'>;
const formText=(data:FormData,key:string)=>String(data.get(key)??'').trim();
const errorMessage=(error:unknown)=>error instanceof Error?error.message:String(error);

/** One management catalog, using the session's existing authorized control API. */
export function ManagedResources({api,owner,initialKind,addOnEntry,onAddHandled,openAdmin,openHarness}:{api:ReturnType<typeof controlApi>;owner:boolean;initialKind:ResourceKind;addOnEntry:boolean;onAddHandled:()=>void;openAdmin:()=>void;openHarness:()=>void}) {
  const initial=managedKindFor(initialKind);
  const [rows,setRows]=useState<Resource[]>();
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState<ManagedKind|'ALL'>(initial);
  const [page,setPage]=useState(0);
  const [selected,setSelected]=useState<string>();
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [open,setOpen]=useState(false);
  const [kind,setKind]=useState<ManagedKind>(initial==='ALL'?'MCP':initial);
  const [pluginHost,setPluginHost]=useState<'HARNESS'|'DIFY'>('HARNESS');
  const [hostFilter,setHostFilter]=useState<'ALL'|'HARNESS'|'DIFY'|'UNKNOWN'>('ALL');
  const [codeIds,setCodeIds]=useState<string[]>([]);
  const [saving,setSaving]=useState(false);
  const [formError,setFormError]=useState('');
  const [uncertain,setUncertain]=useState<Registration|undefined>(()=>api.pendingRegistration());
  const dialog=useRef<HTMLDialogElement>(null),form=useRef<HTMLFormElement>(null);
  const alive=useRef(false), requestSeq=useRef(0), locked=useRef(false);
  async function refresh(){
    const seq=++requestSeq.current;setLoading(true);setError('');
    try{const result=await api.listResources();if(alive.current&&seq===requestSeq.current)setRows(result);}
    catch(e){if(alive.current&&seq===requestSeq.current){setRows(undefined);setError(errorMessage(e));}}
    finally{if(alive.current&&seq===requestSeq.current)setLoading(false);}
  }
  useEffect(()=>{alive.current=true;void refresh();return()=>{alive.current=false;requestSeq.current++;};},[api]);
  useEffect(()=>{if(addOnEntry){if(owner)setOpen(true);onAddHandled();}},[addOnEntry,owner,onAddHandled]);
  useEffect(()=>{const el=dialog.current;if(open&&!el?.open)el?.showModal();else if(!open&&el?.open)el.close();},[open]);
  const codes=rows?.filter(r=>r.kind==='CODE')??[];
  const nameOf=(id:string)=>rows?.find(r=>r.id===id)?.name??id;
  const visible=rows?.filter(item=>(filter==='ALL'||item.kind===filter)&&(filter!=='PLUGIN'||hostFilter==='ALL'||(item.plugin_host??'UNKNOWN')===hostFilter)&&`${item.name} ${resourceKinds[item.kind]} ${item.plugin_host??''} ${item.plugin_package_ref??''} ${item.description} ${item.id} ${item.code_path??''} ${item.workflow_ref??''} ${(item.related_code_ids??[]).map(nameOf).join(' ')} ${item.test_deployment_ref??''} ${item.production_deployment_ref??''}`.toLowerCase().includes(query.trim().toLowerCase()));
  const currentPage=Math.min(page,Math.max(0,Math.ceil((visible?.length??0)/20)-1));
  function createDialog(){if(!owner)return;if(!uncertain){setKind(filter==='ALL'?'MCP':filter);setCodeIds([]);form.current?.reset();setFormError('');}setOpen(true);}
  function closeDialog(){if(!locked.current)setOpen(false);}
  async function register(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(!owner||locked.current||(!rows&&!uncertain))return;
    let input=uncertain;
    if(!input){
      const data=new FormData(event.currentTarget);const common={kind,name:formText(data,'name'),description:formText(data,'description')};
      if(!common.name||!common.description){setFormError('请输入资源别名及描述。');return;}
      if(kind==='CODE')input={...common,code_path:formText(data,'code_path')};
      else if(kind==='WORKFLOW')input={...common,workflow_ref:formText(data,'workflow_ref')};
      else if(kind==='PLUGIN'){
        const scope=formText(data,'plugin_scope'),digest=formText(data,'plugin_digest');
        if(!/^[a-f0-9]{64}$/.test(digest)||!formText(data,'plugin_package_ref')||!formText(data,'plugin_compatibility')||!['PLATFORM',pluginHost==='HARNESS'?'SESSION':'WORKSPACE'].includes(scope)){setFormError('请填写正确的插件制品引用、SHA-256 摘要、兼容版本及安装范围。');return;}
        input={...common,plugin_host:pluginHost,plugin_scope:scope as Resource['plugin_scope'],plugin_package_ref:formText(data,'plugin_package_ref'),plugin_digest:`sha256:${digest}`,plugin_compatibility:formText(data,'plugin_compatibility')};
      }
      else if(kind==='SERVICE'){
        const test=formText(data,'test_deployment_ref'),prod=formText(data,'production_deployment_ref');
        if(!codeIds.length||codeIds.some(id=>!codes.some(c=>c.id===id))){setFormError('请选择有效的已登记代码资源。');return;}
        if(!test||!prod||test===prod){setFormError('测试和正式部署必须分别指定不同的目标引用。');return;}
        input={...common,related_code_ids:[...codeIds],test_deployment_ref:test,production_deployment_ref:prod};
      }else input=common;
      if((kind==='CODE'&&!input.code_path)||(kind==='WORKFLOW'&&!input.workflow_ref)){setFormError('请填写必需的资源引用。');return;}
    }
    locked.current=true;setSaving(true);setFormError('');setNotice('');
    try{const created=await api.register(input);if(alive.current){setUncertain(undefined);setCodeIds([]);form.current?.reset();setOpen(false);setFilter(created.kind);setHostFilter('ALL');setQuery(created.name);setPage(0);setSelected(created.id);setNotice(`已登记：${created.name}`);await refresh();}}
    catch(e){if(alive.current){setUncertain(e instanceof UnknownMutationError?api.pendingRegistration():undefined);setFormError(errorMessage(e));}}
    finally{locked.current=false;if(alive.current)setSaving(false);}
  }
  return <>
    <div className="actions page-tools managed-resource-tools"><input type="search" aria-label="搜索登记资源" placeholder="搜索别名、路径、关联及描述" value={query} onChange={e=>{setQuery(e.target.value);setPage(0);}}/><button className="secondary" disabled={loading} onClick={()=>void refresh()}><RefreshCw size={14}/>刷新</button><button className="secondary" onClick={openHarness}>智能对话</button>{owner&&<button className="primary" aria-haspopup="dialog" onClick={createDialog}><Plus size={16}/>新增资源</button>}</div>
    <div className="tabs" aria-label="资源分类"><button aria-pressed={filter==='ALL'} onClick={()=>{setFilter('ALL');setSelected(undefined);setPage(0);}}>全部</button>{Object.entries(resourceKinds).map(([key,label])=><button key={key} aria-pressed={filter===key} onClick={()=>{setFilter(key as ManagedKind);setSelected(undefined);setPage(0);}}>{label}</button>)}</div>
    {filter==='PLUGIN'&&<div className="tabs" aria-label="插件宿主">{([['ALL','全部插件'],['HARNESS','Harness'],['DIFY','Dify'],['UNKNOWN','未分类']] as const).map(([value,label])=><button key={value} aria-pressed={hostFilter===value} onClick={()=>{setHostFilter(value);setPage(0);setSelected(undefined);}}>{label}</button>)}</div>}
    {notice&&<p role="status">{notice}</p>}{error&&<p role="alert" className="error">目录读取失败：{error}</p>}
    {loading?<p role="status">正在同步资源…</p>:rows&&<><div className="spread"><small>{visible?.length??0} / {rows.length} 项资源</small><button className="subtle" onClick={openAdmin}>审批与发布 <ArrowRight size={14}/></button></div>
    {!visible?.length&&<div className="card pad">{rows.length?'没有匹配资源。':owner?'暂无登记资源，点击新增资源。':'暂无当前作用域内的登记资源。'}</div>}
    <div className="stack">{visible?.slice(currentPage*20,(currentPage+1)*20).map(item=><article className="card" key={item.id}><button type="button" className="row resource-row" aria-expanded={selected===item.id} onClick={()=>setSelected(selected===item.id?undefined:item.id)}><span className="rowtext"><strong>{item.name}</strong><small>{item.description}</small></span><span className="pill">{item.kind==='PLUGIN'?(item.plugin_host==='HARNESS'?'Harness 插件':item.plugin_host==='DIFY'?'Dify 插件':'插件 · 未分类'):resourceKinds[item.kind]}</span><small>已登记</small><ArrowRight size={15}/></button>
      {selected===item.id&&<div className="pad resource-detail-panel">{item.kind==='PLUGIN'&&<><dl className="diagnostics resource-details"><div><dt>宿主</dt><dd>{item.plugin_host??'未分类'}</dd></div><div><dt>安装范围</dt><dd>{item.plugin_scope==='SESSION'?'会话级':item.plugin_scope==='WORKSPACE'?'工作空间级':item.plugin_scope==='PLATFORM'?'平台级':'未配置'}</dd></div><div><dt>制品引用</dt><dd>{item.plugin_package_ref??'未配置'}</dd></div><div><dt>兼容版本</dt><dd>{item.plugin_compatibility??'未配置'}</dd></div><div><dt>摘要</dt><dd>{item.plugin_digest??'未配置'}</dd></div></dl><small>登记不代表已安装或可执行；受控加载链路尚未接入。</small></>}{item.kind==='CODE'&&<p className="admin-id"><b>代码路径：</b>{item.code_path??'未配置'}</p>}{item.kind==='WORKFLOW'&&<p className="admin-id"><b>流程引用：</b>{item.workflow_ref??'未配置'}</p>}{item.kind==='SERVICE'&&<dl className="diagnostics resource-details"><div><dt>关联代码</dt><dd>{item.related_code_ids?.map(nameOf).join('、')||'未配置'}</dd></div><div><dt>测试部署（候选）</dt><dd>{item.test_deployment_ref??'未配置'}</dd></div><div><dt>正式部署（候选）</dt><dd>{item.production_deployment_ref??'未配置'}</dd></div></dl>}<small className="admin-id">资源 ID：{item.id}</small></div>}
    </article>)}</div>{(visible?.length??0)>20&&<div className="resource-pagination"><button className="secondary" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>上一页</button><small>{currentPage+1} / {Math.ceil((visible?.length??0)/20)}</small><button className="secondary" disabled={(currentPage+1)*20>=(visible?.length??0)} onClick={()=>setPage(currentPage+1)}>下一页</button></div>}</>}
    {owner&&<dialog ref={dialog} className="connection-dialog resource-dialog" aria-labelledby="resource-dialog-title" onCancel={event=>{event.preventDefault();closeDialog();}} onClose={()=>setOpen(false)}>
      <header className="spread dialog-header"><h2 id="resource-dialog-title">新增资源</h2><button type="button" className="iconbutton" aria-label="关闭新增资源" disabled={saving} onClick={closeDialog}><X size={20}/></button></header>
      <form ref={form} onSubmit={register} className="resource-create-form">{!uncertain&&<fieldset className="form resource-fields" disabled={saving}>
        <label>资源类型<select value={kind} onChange={e=>{setKind(e.target.value as ManagedKind);setCodeIds([]);setFormError('');}}>{Object.entries(resourceKinds).map(([key,label])=><option value={key} key={key}>{label}</option>)}</select></label>
        <label>{kind==='CODE'?'代码别名':kind==='SERVICE'?'服务别名':kind==='WORKFLOW'?'工作流别名':'资源别名'}<input name="name" required maxLength={60}/></label>
        {kind==='PLUGIN'&&<><label>宿主平台<select value={pluginHost} onChange={e=>setPluginHost(e.target.value as typeof pluginHost)}><option value="HARNESS">Harness</option><option value="DIFY">Dify</option></select></label><label>安装范围<select key={pluginHost} name="plugin_scope"><option value="PLATFORM">平台级</option>{pluginHost==='HARNESS'?<option value="SESSION">会话级</option>:<option value="WORKSPACE">工作空间级</option>}</select></label><label className="wide">插件制品引用<input required name="plugin_package_ref" maxLength={330} placeholder="私有制品库或原生包版本引用"/></label><label className="wide">SHA-256 摘要<input required name="plugin_digest" pattern="[a-f0-9]{64}" maxLength={64} placeholder="64 位小写十六进制摘要"/></label><label className="wide">宿主兼容版本<input required name="plugin_compatibility" maxLength={180} placeholder="例如：0.3.0-rc.4"/></label><small className="wide">仅登记制品元数据，不下载、安装或启用插件。</small></>}
        {kind==='CODE'&&<label className="wide">代码路径（仓库地址或仓库/模块路径）<input name="code_path" required maxLength={330} placeholder="https://git.example.invalid/team/repo"/><small>只登记路径，不访问仓库；不要包含凭据。</small></label>}
        {kind==='WORKFLOW'&&<label className="wide">Dify 应用 / 流程引用<input name="workflow_ref" required maxLength={330} placeholder="应用或流程标识（不含凭据）"/></label>}
        <label className="wide">{kind==='CODE'?'代码描述（功能、入口及职责）':kind==='SERVICE'?'服务描述':'功能说明'}<textarea name="description" required rows={3} maxLength={400}/></label>
        {kind==='SERVICE'&&<><fieldset className="wide resource-association"><legend>关联代码（可多选）</legend>{!codes.length?<small>请先登记代码资源。</small>:codes.map(code=><label key={code.id} className="code-option"><input type="checkbox" checked={codeIds.includes(code.id)} disabled={!codeIds.includes(code.id)&&codeIds.length>=32} onChange={e=>setCodeIds(ids=>e.target.checked?[...ids,code.id]:ids.filter(id=>id!==code.id))}/><span><b>{code.name}</b><small>{code.code_path}</small></span></label>)}</fieldset><label>测试环境部署配置引用<input name="test_deployment_ref" required maxLength={330} placeholder="test/order-service"/></label><label>正式（生产）环境部署配置引用<input name="production_deployment_ref" required maxLength={330} placeholder="prod/order-service"/></label><small className="wide">两个环境独立配置，登记候选引用不触发部署；生产需独立审批。</small></>}
      </fieldset>}
      {formError&&<p role="alert" className="error">{formError}</p>}
      {uncertain&&<p role="status">「{uncertain.name}」（{resourceKinds[uncertain.kind]}）登记结果未确认；重试将使用原输入和幂等键。</p>}
      {!uncertain&&!rows&&<div className="actions" role="status">{loading?'正在同步目录…':<><span>目录读取失败，暂不能新增。</span><button type="button" className="secondary" onClick={()=>void refresh()}>重新读取</button></>}</div>}
      <div className="actions resource-dialog-actions"><button type="button" className="secondary" disabled={saving} onClick={closeDialog}>关闭</button><button type="submit" className="primary" disabled={saving||(!uncertain&&(!rows||loading||(kind==='SERVICE'&&!codeIds.length)))}>{saving?'提交中…':uncertain?'重试原请求':'确认新增'}</button></div></form>
    </dialog>}
  </>;
}

function CopyText({getText, label}:{getText:()=>string;label:string}) {
  const [state, setState] = useState('');
  return <button className="subtle" type="button" onClick={async()=>{
    try { await navigator.clipboard.writeText(getText()); setState('已复制'); }
    catch { setState('复制失败，请手动复制'); }
  }}>{state || label}</button>;
}

function ReplyCode({children}:ComponentPropsWithoutRef<'pre'>) {
  const ref = useRef<HTMLPreElement>(null);
  return <div className="chat-code"><CopyText label="复制代码" getText={()=>ref.current?.textContent ?? ''}/><pre ref={ref}>{children}</pre></div>;
}

const markdownComponents = {
  pre: ReplyCode,
  // Model-controlled content must not fetch images or navigate the desktop window.
  img: ({alt}:ComponentPropsWithoutRef<'img'>) => <span>［图片未加载{alt ? `：${alt}` : ''}］</span>,
  a: ({children}:ComponentPropsWithoutRef<'a'>) => <span className="chat-link-text">{children}</span>,
  table: ({children}:ComponentPropsWithoutRef<'table'>) => <div className="chat-table"><table>{children}</table></div>,
};

export function DesktopSettings({harness,chat,connectionLabel,onConnect}:{harness:ReturnType<typeof useHarness>;chat:ReturnType<typeof useHarnessChat>;connectionLabel:string;onConnect:()=>void}) {
  const d = harness.status?.diagnostics;
  return <>
    <section className="card pad stack"><div className="spread"><strong>控制面连接</strong><button className="secondary" onClick={onConnect}>管理连接</button></div><small>{connectionLabel}</small><small>当前仅支持本机测试环境；正式企业登录、环境切换和凭据托管尚未接入。</small></section>
    <section className="card pad stack"><h2>本机运行环境</h2>
      <p role="status">{harness.checking?'正在检查…':harness.error || harness.status?.detail || '尚未检查'}</p>
      <dl className="diagnostics"><div><dt>Node.js</dt><dd>{d?.nodeVersion ?? '未知'}</dd></div><div><dt>官方 SDK</dt><dd>{harness.status?.version ?? '未识别'}</dd></div>
        <div><dt>DeepSeek Harness 运行时</dt><dd>{d ? `${d.runtimeReady?'匹配':'未通过'} · ${d.runtimeVersion ?? '未识别'}（要求 ${d.expectedVersion}）` : '未知'}</dd></div>
        <div><dt>运行时路径</dt><dd>{d?.runtimePath ?? '未识别'}</dd></div><div><dt>模型凭据</dt><dd>{d ? d.keyPresent?'已检测到（未验证服务有效性）':'未检测到' : '未知'}</dd></div>
        <div><dt>对话能力</dt><dd>{d?.mode ?? '未知'}</dd></div></dl>
      <div className="actions"><button className="secondary" disabled={harness.checking} onClick={()=>void harness.probe()}><RefreshCw size={15}/>重新检测</button>
        {d&&<CopyText label="复制脱敏诊断" getText={()=>`Node ${d.nodeVersion}；SDK ${harness.status?.version ?? '未识别'}；dsh ${d.runtimeVersion ?? '未识别'}（要求 ${d.expectedVersion}）；凭据${d.keyPresent?'存在':'缺失'}；${d.mode}`}/>}</div>
      <p>如运行环境缺失或版本不匹配，请退出当前窗口并在项目目录运行 <code>npm run desktop</code>，启动器会检查并准备匹配的项目依赖。</p>
    </section>
    <section className="card pad stack"><h2>环境、账号与会话</h2><p>{harness.status?.chatResources?.enterpriseConnected?`本机控制面联调 · 员工 ${harness.status.chatResources.enterpriseEmployee}，非正式企业登录。`:'本地开发模式，未连接企业授权目录。'}</p><p>当前仅本地开发环境；正式企业 SSO 和多环境切换尚未接入。可通过 ENTERPRISE_CONTROL_URL 和 ENTERPRISE_CONTROL_TOKEN 启用本机员工联调。</p>
      <p>{chat.historyState==='local' ? '对话仅保存在当前系统用户的本机应用目录，不进行云同步。归档不会删除记录，请勿输入生产敏感数据。' : chat.historyState==='off' ? '当前模式不保存跨重启会话。' : chat.historyState==='blocked' ? '本机历史不可用，新对话已暂时禁用。' : '正在检查本机历史。'}</p>
      {chat.historyError&&<p className="error" role="alert">{chat.historyError}</p>}
    </section>
  </>;
}

type ChatResourceKey = 'skillIds'|'mcpIds';
type ChatResourceSelectionKey = ChatResourceKey|'plugin';

function ResizeDivider({axis,label,controls,value,getSize,onResize}:{axis:'x'|'y';label:string;controls:string;value:number;getSize:()=>number;onResize:(size:number)=>void}) {
  const drag=useRef<{pointer:number;start:number;size:number}>();
  const delta=(x:number,y:number)=>axis==='x'?x:-y;
  return <div className={`chat-divider chat-divider-${axis}`} role="separator" aria-orientation={axis==='x'?'vertical':'horizontal'} aria-label={label} aria-controls={controls} aria-valuemin={axis==='x'?120:46} aria-valuemax={axis==='x'?440:420} aria-valuenow={Math.round(value)} tabIndex={0} title={label}
    onPointerDown={e=>{if(e.button!==0)return;e.preventDefault();e.currentTarget.focus();drag.current={pointer:e.pointerId,start:delta(e.clientX,e.clientY),size:getSize()};e.currentTarget.setPointerCapture(e.pointerId);}}
    onPointerMove={e=>{const d=drag.current;if(d?.pointer===e.pointerId)onResize(d.size+delta(e.clientX,e.clientY)-d.start);}}
    onLostPointerCapture={()=>{drag.current=undefined;}}
    onKeyDown={e=>{const step=axis==='x'?(e.key==='ArrowLeft'?-16:e.key==='ArrowRight'?16:0):(e.key==='ArrowUp'?16:e.key==='ArrowDown'?-16:0);if(step){e.preventDefault();onResize(getSize()+step);}}}/>;
}

function ChatResourceSelection({kind,harness,chat,blocked,onBack,enterprise=false}:{kind:ChatResourceKey;harness:ReturnType<typeof useHarness>;chat:ReturnType<typeof useHarnessChat>;blocked:boolean;onBack:()=>void;enterprise?:boolean}) {
  const [query,setQuery]=useState('');
  const [selectedOnly,setSelectedOnly]=useState(false);
  const catalog=harness.status?.chatResources;
  const skill=kind==='skillIds';
  const name=skill?'Skill':'MCP';
  const ids=chat.selected[kind]??[];
  const groups=[
    {title:skill?'本地 Skill':'本机联调 MCP',items:skill?catalog?.localSkills??[]:catalog?.devMcps??[],enterprise:false},
    {title:skill?'企业授权 Skill':'企业授权 MCP',items:skill?catalog?.enterpriseSkills??[]:catalog?.enterpriseMcps??[],enterprise:true},
  ].filter(group=>!enterprise||group.enterprise);
  const keyword=query.trim().toLowerCase();
  const matches=(...values:(string|undefined)[])=>values.some(value=>value?.toLowerCase().includes(keyword));
  const toggle=(id:string,checked:boolean)=>{
    if(blocked||checked&&ids.length>=16||checked===ids.includes(id))return;
    chat.setResources(kind,checked?[...ids,id]:ids.filter(value=>value!==id));
  };
  return <section className="chat-resource-page" aria-label={`选择${name}`}>
    <header className="spread chat-resource-page-header">
      <small>为当前会话勾选{skill?'技能':'工具'}，选择即时生效，不影响其他会话。</small>
      <button type="button" className="secondary" onClick={onBack}>返回对话</button>
    </header>
    <div className="card pad chat-resource-filters">
      <input type="search" aria-label={`搜索${name}`} placeholder={`搜索 ${name} 名称、描述或来源`} value={query} onChange={e=>setQuery(e.target.value)}/>
      <button type="button" className="secondary" aria-pressed={selectedOnly} onClick={()=>setSelectedOnly(value=>!value)}>仅看已选</button>
      <button type="button" className="secondary" disabled={enterprise||harness.checking||!!chat.active} onClick={()=>void harness.probe()}><RefreshCw size={14}/>{harness.checking?'刷新中…':'刷新'}</button>
      <span className="pill">已选 {ids.length} / 16</span>
    </div>
    {blocked&&<div className="notice">当前会话暂不可修改资源。</div>}
    <small>{enterprise?'企业资源目录尚未连接，无法读取授权资源。':catalog?.enterpriseConnected?`控制面本机联调 · 员工 ${catalog.enterpriseEmployee}`:'企业授权目录未连接；企业资源不可选。'}</small>
    {!enterprise&&!skill&&<small>本机联调 MCP 开放所选服务的工具，不是企业授权工具；企业 MCP 仅开放批准的工具。</small>}
    {catalog?.warnings.map(warning=><small key={warning} className="error">{warning}</small>)}
    <div className="chat-resource-page-list">
      {groups.map(group=>{
        const items=group.items.filter(item=>(!selectedOnly||ids.includes(item.id))&&matches(item.id,item.label,item.description,item.source));
        const unavailable=ids.filter(id=>id.startsWith('enterprise:')===group.enterprise&&!group.items.some(item=>item.id===id)&&matches(id,'资源已变更或不可用'));
        return <fieldset key={group.title} className="card chat-resource-group" disabled={blocked}>
          <legend>{group.title}（{enterprise?'未读取':group.items.length}）</legend>
          {!items.length&&!unavailable.length&&<small className="chat-resource-empty">{enterprise?'目录数据尚未读取':keyword||selectedOnly?'没有匹配资源':'暂无可选资源'}</small>}
          {items.map(item=><label key={item.id} className="chat-resource-row"><input type="checkbox" checked={ids.includes(item.id)} disabled={!ids.includes(item.id)&&ids.length>=16} onChange={e=>toggle(item.id,e.target.checked)}/><span><strong>{item.label}</strong>{item.description&&<small>{item.description}</small>}{item.source&&<small>{item.source}</small>}</span></label>)}
          {unavailable.map(id=><label key={id} className="chat-resource-row"><input type="checkbox" checked onChange={()=>toggle(id,false)}/><span><strong>{id}</strong><small className="error">资源已变更或不可用，请取消勾选。</small></span></label>)}
        </fieldset>;
      })}
    </div>
    <footer className="chat-resource-page-footer"><small>所选资源将在下一轮对话中使用。</small><button type="button" className="primary" onClick={onBack}>完成并返回对话</button></footer>
  </section>;
}

export function HarnessWorkspace({harness, chat, openSettings, offlineTrial=false, enterprise=false, resourceSelection, openResourceSelection, closeResourceSelection}:{harness:ReturnType<typeof useHarness>;chat:ReturnType<typeof useHarnessChat>;openSettings:()=>void;offlineTrial?:boolean;enterprise?:boolean;resourceSelection?:ChatResourceSelectionKey;openResourceSelection:(key:ChatResourceSelectionKey)=>void;closeResourceSelection:()=>void}) {
  // 企业执行桥尚未接通，不能以本机运行时状态作为企业发送许可。
  const ready = !enterprise && harness.status?.configured === true && !harness.checking;
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previous = useRef('');
  const [atBottom, setAtBottom] = useState(true);
  const [search,setSearch] = useState('');
  const [archives,setArchives] = useState(false);
  const [sessionsHidden,setSessionsHidden] = useState(false);
  const layoutRef=useRef<HTMLDivElement>(null),sessionsRef=useRef<HTMLElement>(null),inputRef=useRef<HTMLTextAreaElement>(null);
  const [sessionWidth,setSessionWidth]=useState<number>();
  const [inputHeight,setInputHeight]=useState<number>();
  const resizeSessions=(width:number)=>setSessionWidth(Math.max(120,Math.min(440,(layoutRef.current?.clientWidth??980)*0.45,width)));
  const resizeInput=(height:number)=>setInputHeight(Math.max(46,Math.min(420,window.innerHeight*0.45,height)));
  const newChat=()=>{setArchives(false);setSearch('');chat.start();};
  const [editing,setEditing] = useState<string>();
  const [title,setTitle] = useState('');
  const visible = chat.conversations.filter(item => item.archived === archives && chatTitle(item).toLowerCase().includes(search.trim().toLowerCase())).sort((a,b)=>b.updatedAt-a.updatedAt);
  function scrollToLatest() {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
    follow.current = true;
    setAtBottom(true);
  }
  const useScrollEffect=typeof window==='undefined'?useEffect:useLayoutEffect;
  useScrollEffect(() => {
    if (resourceSelection) return;
    if (previous.current !== chat.selected.id || follow.current) scrollToLatest();
    previous.current = chat.selected.id;
  }, [chat.selected.id, chat.selected.turns, resourceSelection]);
  const tooLong = new TextEncoder().encode(chat.draft).length > 48_000;
  const models=enterprise?[]:harness.status?.chatModels ?? [{id:'',label:'默认模型'}];
  const modelAvailable=models.some(item=>item.id===chat.selected.modelId);
  const selectedModel=models.find(item=>item.id===chat.selected.modelId);
  const catalog=harness.status?.chatResources;
  const skillIds=chat.selected.skillIds ?? [], mcpIds=chat.selected.mcpIds ?? [];
  const allSkills=[...(catalog?.localSkills??[]),...(catalog?.enterpriseSkills??[])],allMcps=[...(catalog?.devMcps??[]),...(catalog?.enterpriseMcps??[])];
  const resourcesAvailable=skillIds.every(id=>allSkills.some(item=>item.id===id)) && mcpIds.every(id=>allMcps.some(item=>item.id===id));
  const blocked = chat.historyState==='loading' || chat.historyState==='blocked' || chat.selected.archived || historyInterrupted(chat.selected);
  const canSend = !offlineTrial && ready && !blocked && modelAvailable && resourcesAvailable && !chat.active && !harness.running && !!chat.draft.trim() && !tooLong;
  const disabledReason = enterprise?'企业模型目录及对话执行服务尚未连接，可以编辑草稿，暂不能发送。':offlineTrial?'离线试用：可体验布局和输入，不会发送消息或调用模型。':chat.historyState==='loading'?'正在加载本机会话…':chat.historyState==='blocked'?'无法读取本机历史，请查看运行诊断。':chat.selected.archived?'归档会话只读，恢复后方可发送。':historyInterrupted(chat.selected)?'上次生成中断，无法确认上下文，请新建对话。':harness.checking?'正在检查 Harness 运行环境…':tooLong?'消息超过 48 KB':!ready?(harness.error||harness.status?.detail||'尚未检测到本机 SDK，请重新检测。'):!modelAvailable?'当前模型已不可选，请重新选择或新建对话。':!resourcesAvailable?'部分资源已变更或不可用，请刷新或取消勾选。':harness.running?'另一项 SDK 任务正在运行，请稍候。':!chat.draft.trim()?'':'Enter 发送 · Shift + Enter 换行';
  return <>
    {resourceSelection==='plugin'?<section className="chat-resource-page" aria-label="选择插件"><div className="spread"><small>会话级 Harness 插件</small><button className="secondary" onClick={closeResourceSelection}>返回对话</button></div><div className="card pad stack"><strong>插件授权目录与运行服务尚未连接</strong><small>接入后仅显示已发布、已授权且兼容当前运行时的会话级插件。Dify 插件在流程编排中使用。</small></div></section>:resourceSelection&&<ChatResourceSelection key={resourceSelection} kind={resourceSelection} harness={harness} chat={chat} enterprise={enterprise} blocked={blocked||!!chat.active} onBack={closeResourceSelection}/>}
    <div ref={layoutRef} className={`chat-layout${sessionsHidden?' sessions-hidden':''}`} style={sessionWidth?{'--chat-session-width':`${sessionWidth}px`} as import('react').CSSProperties:undefined} hidden={!!resourceSelection}>
      <aside ref={sessionsRef} id="chat-session-list" className="card pad chat-sessions" hidden={sessionsHidden}>
        <div className="spread session-header"><strong>会话</strong><button className="iconbutton" type="button" aria-label="隐藏会话列表" title="隐藏会话列表" onClick={()=>setSessionsHidden(true)}><PanelLeftClose size={17}/></button></div>
        <button className="primary" disabled={chat.historyState==='loading'||chat.historyState==='blocked'} onClick={newChat}><Plus size={15}/>新建对话</button>
        <input type="search" aria-label="搜索对话标题" placeholder="搜索对话标题" value={search} onChange={e=>setSearch(e.target.value)}/>
        <div className="tabs" aria-label="会话范围"><button aria-pressed={!archives} onClick={()=>setArchives(false)}>最近</button><button aria-pressed={archives} onClick={()=>setArchives(true)}>归档</button></div>
        <nav aria-label="对话列表" className="stack">{visible.map(item=><button className="secondary chat-session" key={item.id} title={chatTitle(item)} aria-current={item.id===chat.selected.id?'true':undefined} onClick={()=>chat.select(item.id)}>{chatTitle(item)}{chat.active?.chatId===item.id?' · 生成中':''}</button>)}</nav>
        {!visible.length&&<small>{search.trim()?'没有匹配的对话标题。':archives?'暂无归档。':'暂无对话。'}</small>}
        <div className="chat-runtime"><small role="status" title={harness.error||harness.status?.detail}>{enterprise?'对话服务未连接':harness.checking?'检测中…':ready?'运行环境就绪':'运行环境未就绪'}</small><button className="subtle" onClick={openSettings}>运行诊断</button></div>
      </aside>
      {!sessionsHidden&&<ResizeDivider axis="x" label="拖动调整会话列表宽度" controls="chat-session-list" value={sessionWidth??185} getSize={()=>sessionsRef.current?.getBoundingClientRect().width??185} onResize={resizeSessions}/>}
      <section className="card chat-panel" aria-label="智能对话">
        <div className="chat-toolbar spread"><div className="chat-title-group">{sessionsHidden&&<><button type="button" className="iconbutton" aria-controls="chat-session-list" aria-expanded={false} aria-label="展开会话列表" title="展开会话列表" onClick={()=>setSessionsHidden(false)}><PanelLeftOpen size={18}/></button><button type="button" className="iconbutton" title="新建对话" aria-label="新建对话" disabled={chat.historyState==='loading'||chat.historyState==='blocked'} onClick={newChat}><Plus size={18}/></button></>}<strong title={chatTitle(chat.selected)}>{chatTitle(chat.selected)}</strong><small className="chat-project-context" title="当前为独立会话，项目关联尚未接入">未关联项目</small></div><div className="actions">
          {chat.selected.turns.length>0&&<><button type="button" className="subtle" onClick={()=>{setTitle(chatTitle(chat.selected));setEditing(chat.selected.id);}}>重命名</button>
          <button type="button" className="subtle" disabled={chat.active?.chatId===chat.selected.id} onClick={()=>{setArchives(!chat.selected.archived);setSearch('');chat.toggleArchive();}}>{chat.selected.archived?'取消归档':'归档'}</button></>}
        </div></div>
        {editing===chat.selected.id&&<form className="chat-toolbar actions" onSubmit={e=>{e.preventDefault();if(title.trim()) {chat.rename(title);setEditing(undefined);}}}>
          <input autoFocus aria-label="对话名称" maxLength={80} value={title} onChange={e=>setTitle(e.target.value)} onKeyDown={e=>{if(e.key==='Escape')setEditing(undefined);}}/>
          <button className="secondary" disabled={!title.trim()}>保存名称</button><button type="button" className="subtle" onClick={()=>setEditing(undefined)}>取消</button>
        </form>}
        <div ref={log} className="chat-log" role="log" aria-label="消息记录" aria-live="off" onScroll={e=>{
          const el=e.currentTarget;
          const near=el.scrollHeight-el.scrollTop-el.clientHeight<32;
          follow.current=near;setAtBottom(near);
        }}>
          {!chat.selected.turns.length&&<div className="chat-empty"><Sparkles size={22}/><h2>想聊点什么？</h2><p>可以先描述问题，再根据回答继续追问。</p></div>}
          {chat.selected.turns.map(turn=><div className="chat-turn" key={turn.id}>
            <div className="chat-user" aria-label="我的消息"><div>{turn.prompt}</div></div>
            <div className="chat-assistant"><b>智能助手{turn.model?` · ${turn.model}`:''}</b>
              {turn.answer&&<div className="chat-markdown"><Markdown remarkPlugins={[remarkGfm]} components={markdownComponents} skipHtml>{turn.answer}</Markdown></div>}
              {turn.status==='running'&&(turn.answer?<span className="chat-stream-cursor" aria-hidden="true"/>:<p>正在生成…</p>)}
              {turn.status==='stopped'&&<small className="chat-turn-note">已停止生成。</small>}
              {turn.status==='interrupted'&&<small className="chat-turn-note">上次生成中断，已保留最近一次保存的内容。</small>}
              {turn.status==='error'&&<small role="alert" className="error chat-turn-note">{turn.error}</small>}
              {turn.status!=='running'&&turn.answer&&<CopyText label="复制回复" getText={()=>turn.answer ?? ''}/>}
            </div>
          </div>)}
        </div>
        {!atBottom&&<div className="chat-jump"><button className="secondary" type="button" onClick={scrollToLatest}>回到最新消息</button></div>}
        {chat.historyError&&<p className="error chat-toolbar" role="alert">{chat.historyError}</p>}
        <ResizeDivider axis="y" label="拖动调整消息输入区高度" controls="chat-message-input" value={inputHeight??58} getSize={()=>inputRef.current?.getBoundingClientRect().height??58} onResize={resizeInput}/>
        <form className="chat-compose" onSubmit={e=>{e.preventDefault(); if(canSend) void chat.send(selectedModel?.model ?? chat.selected.modelId);}}>
          <textarea ref={inputRef} id="chat-message-input" style={inputHeight?{height:inputHeight}:undefined} rows={2} disabled={blocked} aria-label="对话消息" placeholder={enterprise?'输入消息草稿…':offlineTrial?'在此体验输入，不会发送…':ready?'输入消息…':'配置运行环境后即可发送'} value={chat.draft} onChange={e=>chat.setDraft(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault(); if(canSend) void chat.send(selectedModel?.model ?? chat.selected.modelId);}}}/>
          <div className="chat-compose-toolbar">
          <div className="chat-options" role="group" aria-label="本轮对话配置">
            <label>模型 <select value={chat.selected.modelId} disabled={!ready||blocked||!!chat.active} onChange={e=>chat.setModel(e.target.value)}>
              {enterprise?<option value="">等待模型目录</option>:!modelAvailable&&<option value={chat.selected.modelId}>{chat.selected.modelId}（不可选）</option>}
              {models.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
            </select></label>
            <label>提示词模板 <select value={chat.selected.skillId} disabled={blocked||!!chat.active} onChange={e=>{const skill=textSkills.find(item=>item.id===e.target.value); if(skill) chat.setSkill(skill.id);}}>
              {textSkills.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
            </select></label>
            <button type="button" className="secondary" onClick={()=>openResourceSelection('skillIds')} disabled={blocked||!!chat.active}><Layers3 size={14}/>Skill ({skillIds.length})</button>
            <button type="button" className="secondary" onClick={()=>openResourceSelection('mcpIds')} disabled={blocked||!!chat.active}><Cable size={14}/>MCP ({mcpIds.length})</button>
            <button type="button" className="secondary" onClick={()=>openResourceSelection('plugin')} title="查看会话级插件接入状态"><Plug size={14}/>插件</button>
            <span className="pill">{skillIds.length||mcpIds.length?'按本轮选择组装工具':'仅文本 · 无工具'}</span>
          </div>
          {chat.active?(chat.active.chatId===chat.selected.id?<button type="button" className="secondary" onClick={()=>void chat.stop()} disabled={chat.stopping}>{chat.stopping?'正在停止…':'停止生成'}</button>:<button type="button" className="secondary" onClick={()=>{setArchives(false);setSearch('');chat.select(chat.active!.chatId);}}>查看正在生成的会话</button>):<button type="submit" className="primary" disabled={!canSend} title={disabledReason}>发送</button>}
          </div>
          {(chat.active||disabledReason)&&<small role="status">{!chat.active?disabledReason:chat.active.chatId===chat.selected.id?'Harness 正在处理当前消息。':'另一会话正在生成，当前仅支持一路生成。'}</small>}
          {chat.stopError&&<small className="error" role="alert">{chat.stopError}</small>}
        </form>
      </section>
    </div>
  </>;
}
