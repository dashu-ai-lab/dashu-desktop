import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { controlApi, type ConfirmedTaskInput, type TaskRecoveryStore, type TaskSnapshot } from '../src/data/controlApi';

const origin = process.env.J1_DESKTOP_WIRE_ORIGIN;
const native = process.env.J1_DESKTOP_NATIVE_BIN;
const parent = process.env.J1_FIXTURE_PARENT;
const key = process.env.J1_FIXTURE_KEY;
const binding = { tenant:'tenant', environment:'test', employee:'employee', profile:'desktop-j1-wire' };

// 该适配器只供隔离夹具使用。每次调用启动独立原生测试进程，读写临时 macOS 钥匙串。
function keychainStore(binary:string, directory:string):TaskRecoveryStore {
  function call(command:object):unknown {
    const output = execFileSync(binary, ['--exact', 'task_recovery::tests::continuation_wire_keychain_child', '--nocapture'], {
      input:JSON.stringify(command), encoding:'utf8', timeout:2500,
      env:{ ...process.env, J1_WIRE_KEYCHAIN_DIR:directory },
    });
    const prefix = 'J1_KEYCHAIN_RESULT=';
    const lines = output.split(/\r?\n/).filter(row=>row.startsWith(prefix));
    if(lines.length!==1)throw new Error('原生测试存储未返回唯一结果。');
    return JSON.parse(lines[0].slice(prefix.length));
  }
  const inScope=(b:typeof binding)=>Object.entries(binding).every(([k,v])=>b[k as keyof typeof binding]===v);
  return {
    reserve:async row=>inScope(row.binding)&&call({op:'reserve',raw:JSON.stringify(row)})===true,
    read:async b=>{
      if(!inScope(b))return undefined;
      const raw=call({op:'read'});
      if(raw===null)return undefined;
      if(typeof raw!=='string')throw new Error('原生测试存储未返回原记录。');
      return JSON.parse(raw);
    },
    remove:async (b,id)=>{
      if(!inScope(b))throw new Error('原生测试存储的会话范围不一致。');
      call({op:'remove',key:id});
    },
  };
}

function fixtureRef(id:string) {
  const version_id='v1';
  const digest='sha256:'+createHash('sha256').update(JSON.stringify([id,version_id])).digest('hex');
  return {id,version_id,digest};
}

it.skipIf(origin===undefined)('recovers one committed 13 across real TLS and fresh native Keychain processes',async()=>{
  if(!origin||!/^https:\/\/127\.0\.0\.1:[0-9]+$/.test(origin)||!native||!isAbsolute(native)||!parent||!key) {
    throw new Error('仅支持由任务中心创建的回环 TLS 和临时钥匙串夹具。');
  }
  const directory=mkdtempSync(join(tmpdir(),'dashu-j1-wire-'));
  const store=keychainStore(native,directory);
  const transport=globalThis.fetch;
  const visits:{path:string;method:string}[]=[];
  vi.stubGlobal('fetch',(path:string,init:RequestInit)=>{
    if(!path.startsWith('/api/v2/')||path.includes('://'))throw new Error('夹具只允许回环控制面。');
    visits.push({path,method:String(init.method)});
    return transport(origin+path,init);
  });
  const uuid=vi.spyOn(globalThis.crypto,'randomUUID').mockReturnValue(key as ReturnType<Crypto['randomUUID']>);
  function client(options={...binding}, enabled=true) {
    return controlApi('employee','v2',{signal:new AbortController().signal,pendingCommands:new Set()}, {
      binding:options, store, replayWindowMs:60_000, continuationPilot:enabled?{replayWindowMs:30_000}:undefined,
    });
  }
  try {
    const first=client();
    const before=await first.task(parent) as TaskSnapshot;
    expect(before.id).toBe(parent);
    expect(before.artifact_refs.length).toBeGreaterThan(0);
    const parentEvents=await first.taskEvents(parent,{after_sequence:0},20);
    expect(parentEvents.items.length).toBeGreaterThan(0);
    const draft:ConfirmedTaskInput={kind:'OPEN_TASK',instruction:'联验续改原成果',execution_mode:'LOCAL',
      material_refs:[fixtureRef('material')],runtime_config_ref:fixtureRef('base'),runtime_resources:[]};
    const prepare=await first.previewConfirmedContinuation(draft,{parent_task_id:parent,artifact_refs:before.artifact_refs});
    await expect(prepare.confirm()).rejects.toThrow('结果未确认');
    expect(await store.read(binding)).toMatchObject({version:3,kind:'TASK_CONTINUATION',parentTaskID:parent});
    const count=visits.length;
    await expect(client(binding,false).inspectTaskRecovery()).resolves.toMatchObject({state:'BLOCKED'});
    await expect(client({...binding,employee:'different'}).inspectTaskRecovery()).resolves.toMatchObject({state:'EMPTY'});
    expect(visits.length).toBe(count);

    const next=client();
    const pending=await next.inspectTaskRecovery();
    if(pending.state!=='READY')throw new Error('新客户端未加载原续改。');
    const accepted=await pending.resume();
    expect(accepted?.status).toBe('QUEUED');
    expect(accepted?.task_id).not.toBe(parent);
    if(!accepted)throw new Error('未恢复已提交的回执。');
    const snapshot=await next.lookupConfirmedContinuation({parentTaskID:parent,
      operationID:accepted.operation_id,taskID:accepted.task_id});
    expect(snapshot).toMatchObject({id:accepted.task_id,operation_id:accepted.operation_id,status:'QUEUED'});
    expect(await next.task(parent)).toEqual(before);
    const afterEvents=await next.taskEvents(parent,{after_sequence:0},20);
    expect(afterEvents.items).toEqual(parentEvents.items);
    expect(await store.read(binding)).toBeUndefined();
    expect(visits.filter(row=>row.method==='POST').map(row=>row.path)).toEqual([
      '/api/v2/task-drafts/preview',`/api/v2/tasks/${parent}/continuations`,`/api/v2/tasks/${parent}/continuations`,
    ]);
    expect(visits.slice(-4).map(row=>row.path)).toEqual([
      `/api/v2/task-operations/${accepted.operation_id}`,`/api/v2/tasks/${accepted.task_id}`,`/api/v2/tasks/${parent}`,
      `/api/v2/tasks/${parent}/events?after_sequence=0&limit=20`,
    ]);
  } finally {
    uuid.mockRestore();vi.unstubAllGlobals();
    rmSync(directory,{recursive:true,force:true});
  }
},18_000);
