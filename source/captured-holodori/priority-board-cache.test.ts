import {expect,it} from 'vitest';
import {createPriorityBoardCache} from './priority-board-cache';
import {collectPrioritySeeds,priorityUnitSeeds} from './priority-unit-seeds';

const connector={extent:[[1,0]],level2Bloom:3,levels:[{permil:300},{permil:500}]};
const data={connects:{a:connector,x:connector,y:connector,z:{...connector,extent:[[0,1]]}}};
const entry=(bloom:number)=>({owned:true,level:80,bloom});
const trial=(id='x',bloom=0)=>({
  account:{owned:{a:entry(2),[id]:entry(bloom)},dreamRank:31,ranks:{a:40},boards:{a:{cards:{},nodes:[]}}},
  boardOpt:{branches:['blue'],materials:{blue:500},maxResets:2},
  options:{powerUpOverride:100},
});
const order=['a','b','c','d','e'];
const row={order,leaderChar:'f',outfitId:'outfit'};
const result=(id:string)=>({plan:{saves:{a:{cards:{s:id},nodes:['s']}},changes:[{owner:'a',connects:[{socket:'s',cardId:id}]}]}});
const request=(id:string,changes={})=>({payload:{team:order,outfitId:'outfit',leaderChar:'f',
  boardOpt:{litePlan:false},seedBoards:{a:{nodes:['s'],cards:{s:id}}},...changes}});
const absent=()=>{throw Error('Unexpected cache miss')};
const report=()=>{};
const plannerData={...data,costumes:{
  standard:{characterId:'f',isDefault:true},
  holiday:{characterId:'f',cardId:'x'},
  special:{characterId:'f',cardId:'g'},
}};
const anySong=(id='x',bloom=0,ownedCostumeIds:string[]=[])=>{
  const base=trial(id,bloom);
  return {...base,account:{...base.account,ownedCostumeIds},
    options:{...base.options,scoringMode:'generic',leaderMode:'auto',goal:'best'},
    boardOpt:{...base.boardOpt,objective:'score'}};
};
const planJob=(query:ReturnType<typeof anySong>,fixed=false)=>({
  operation:'_hd_plan',
  payload:{...query,team:order,leaderChar:'f',outfitId:fixed?'standard':null,
    options:{...query.options,leaderMode:fixed?'fixed':'auto'},
    ...(fixed?{extras:{accountOwned:query.account.owned}}:{})},
});

it('reuses CPU automatic plans only when the leader has exactly the same outfit choices',async()=>{
  const make=createPriorityBoardCache(plannerData);
  const first=anySong();
  const original=make(first,null,[false]);
  await original.job(planJob(first),async()=>result('x'));
  const next=anySong('x',1);
  const hit=await make(next,null,[false]).job(planJob(next),absent);
  expect(hit).toEqual(result('x'));
  hit.plan.saves.a.nodes.push('mutated');
  expect(await original.job(planJob(first),absent)).toEqual(result('x'));
  for(const query of [anySong('x',1,['special']),anySong('x',3)]){
    expect(await make(query,null,[false]).job(planJob(query),async()=>result('y'))).toEqual(result('y'));
  }
  const x=anySong('x'),y=anySong('y');
  // Interchangeable Connect geometry alone cannot unlock the same outfit.
  await make(x,{id:'x',isNew:true},[false]).job(planJob(x),async()=>result('x'));
  expect(await make(y,{id:'y',isNew:true},[false]).job(planJob(y),async()=>result('z'))).toEqual(result('z'));
});

it('reuses fixed GPU Board jobs across preview roster changes while preserving all job constraints',async()=>{
  const make=createPriorityBoardCache(plannerData);
  const first=anySong(),second=anySong('x',1);
  const memo=make(first,null,[true]),next=make(second,null,[true]);
  await memo.jobs([planJob(first,true)],async()=>[result('x')],report);
  const request=planJob(second,true);
  expect(await next.jobs([request],absent,report)).toEqual([result('x')]);
  expect(request.payload.extras?.accountOwned).toBe(second.account.owned);
  for(const diff of [{team:[...order].reverse()},{outfitId:'holiday'},
    {options:{...request.payload.options,powerUpOverride:150}},
    {boardOpt:{...request.payload.boardOpt,maxResets:0}},
    {extras:{...request.payload.extras,other:'keep'}},
    {donorLayouts:[{owner:'f'}]},{seedBoards:second.account.boards}]){
    const changed={...request,payload:{...request.payload,...diff}};
    expect(await next.jobs([changed],async()=>[result('miss')],report)).toEqual([result('miss')]);
  }
});

it('preserves invalid-plan retries and skips unverified automatic and neighbor jobs',async()=>{
  const query=anySong(),memo=createPriorityBoardCache(plannerData)(query,null,[false]);
  const job=planJob(query);
  await expect(memo.job(job,async()=>{throw Error('disconnected')})).rejects.toThrow('disconnected');
  expect(await memo.job(job,()=>({plan:null}))).toEqual({plan:null});
  expect(await memo.job(job,()=>result('x'))).toEqual(result('x'));
  for(const request of [{...job,operation:'_hd_neighbors'},
    {...job,payload:{...job.payload,account:structuredClone(query.account)}},
    ...[{pc:true},{goal:'next'},{powerUpOverride:undefined},{scoringMode:'chart'}].map(change=>({
      ...job,payload:{...job.payload,options:{...job.payload.options,...change}},
    }))]){
    expect(await memo.job(request,()=>result('a'))).toEqual(result('a'));
    expect(await memo.job(request,()=>result('b'))).toEqual(result('b'));
  }
});

it('transfers a complete large layout in a small snapshot without losing optional fields',async()=>{
  const make=createPriorityBoardCache(plannerData,480,undefined,65536);
  const query=anySong(),job=planJob(query);
  const large={plan:{...result('x').plan,after:{x:undefined,score:123}}};
  large.plan.saves.a.nodes=Array.from({length:400},(_,i)=>'B-'+i);
  const memo=make(query,null,[false]);
  await memo.job(job,()=>large);
  const worker=createPriorityBoardCache(plannerData,480,structuredClone(make.snapshot()),65536);
  expect(await worker(query,null,[false]).job(job,absent)).toStrictEqual(large);
});
it('retains the actual connector in both saved layouts and edits and isolates cache mutations',async()=>{
  const make=createPriorityBoardCache(data);
  const a=make(trial(),{id:'x',isNew:true});
  const b=make(trial('y'),{id:'y',isNew:true});
  const original=await a.jobs([request('x')],async()=>[result('x')],report);
  original[0].plan.saves.a.nodes.push('oops');
  const hit=await b.jobs([request('y')],absent,report);
  expect(hit).toEqual([result('y')]);
  hit[0].plan.changes[0].connects[0].cardId='bad';
  expect(await a.jobs([request('x')],absent,report)).toEqual([result('x')]);
  const c=make(trial('z'),{id:'z',isNew:true});
  expect(await c.jobs([request('z')],async()=>[result('z')],report)).toEqual([result('z')]);
});

it('shares off-team Blooms only up to the next Connect tier and honors all search constraints',async()=>{
  const make=createPriorityBoardCache(data);
  const before=trial();
  const a=make(before,null);
  a.direct(row,()=>result('x'));
  expect(make(trial('x',2),null).direct(row,absent)).toEqual(result('x'));
  const changed=trial();changed.account.owned.a=entry(3);
  for(const next of [trial('x',3),changed,
    {...before,options:{powerUpOverride:110}},
    {...before,boardOpt:{...before.boardOpt,maxResets:0}},
    {...before,boardOpt:{...before.boardOpt,materials:{blue:0}}},
    {...before,boardOpt:{...before.boardOpt,protection:{a:'locked'}}},
    {...before,account:{...before.account,boards:{a:{nodes:['s'],cards:{s:'x'}}}}},
    {...before,account:{...before.account,ranks:{a:41}}},
  ])expect(make(next,null).direct(row,()=>result('test'))).toEqual(result('test'));
  expect(a.direct({...row,outfitId:'second'},()=>result('test'))).toEqual(result('test'));
  expect(await a.finish(row,()=>result('finish'))).toEqual(result('finish'));
  expect(await a.finish(row,absent)).toEqual(result('finish'));
});

it('reuses a transferred baseline only for unchanged Board problems',async()=>{
  const make=createPriorityBoardCache(data);
  const original=make(trial(),null);
  await original.jobs([request('x')],async()=>[result('x')],report);
  const snapshot=make.snapshot();
  make(trial('x',3),null).direct(row,()=>result('test'));
  const lane=createPriorityBoardCache(data,192,structuredClone(snapshot));
  const hit=await lane(trial('x',1),null).jobs([request('x')],absent,report);
  expect(hit).toEqual([result('x')]);
  hit[0].plan.saves.a.cards.s='bad';
  expect(await original.jobs([request('x')],absent,report)).toEqual([result('x')]);
  for(const input of [trial('x',3),{...trial(),boardOpt:{...trial().boardOpt,maxResets:0}}]){
    const miss=await lane(input,null).jobs([request('x')],async()=>[result('new')],report);
    expect(miss).toEqual([result('new')]);
  }
});

it('keeps lite, full, seeded and donor plans separate and returns results in request order',async()=>{
  const a=createPriorityBoardCache(data)(trial(),null);
  const full=request('x');
  await a.jobs([full],async()=>[result('x')],report);
  const others=[request('x',{boardOpt:{litePlan:true}}),request('x',{team:[...order].reverse()}),
    request('x',{donorLayouts:[{b:{nodes:['s'],cards:{}}}]}),request('x',{qualityRefine:true}),request('y')];
  const pending=async(missing:unknown[])=>{
    expect(missing).toEqual(others);
    return others.map((_,i)=>result(String(i)));
  };
  const answers=await a.jobs([others[0],full,...others.slice(1)],pending,report);
  expect(answers).toEqual(['0','x','1','2','3','4'].map(result));
});

it('isolates chart, difficulty, event, chart merge, refund and reset constraints within a trial',async()=>{
  const make=createPriorityBoardCache(data);
  const payload=trial();
  const memo=make(payload,null,['mobile']);
  const initial=request('x',{options:{songId:'A',difficulty:'HARD'}});
  await memo.jobs([initial],async()=>[result('x')],report);
  const jobs=[
    request('x',{options:{songId:'B',difficulty:'HARD'}}),
    request('x',{options:{songId:'A',difficulty:'EXPERT'}}),
    request('x',{options:{songId:'A',difficulty:'HARD',lbCharts:[1,2]}}),
    request('x',{options:{songId:'A',difficulty:'HARD',eventPoints:true}}),
    request('x',{...initial.payload,boardOpt:{litePlan:false,maxResets:0}}),
    request('x',{...initial.payload,boardOpt:{litePlan:false,noRefund:true}}),
    request('x',{...initial.payload,account:trial().account}),
  ];
  const answers=await memo.jobs([initial,...jobs],async(missing:unknown[])=>{
    expect(missing).toEqual(jobs);
    return missing.map(()=>result('y'));
  },report);
  expect(answers).toEqual([result('x'),...jobs.map(()=>result('y'))]);
  expect(await make(payload,null,['fallback']).jobs([initial],async()=>[result('z')],report)).toEqual([result('z')]);
});

it('reuses identical Any Song replays and isolates affected lineups, Connect tiers and final trades',async()=>{
  const make=createPriorityBoardCache(data);
  const before=trial();
  const initial=make(before,null);
  const answer={...row,score:200};
  await initial.range('orders',before,row,()=>answer);
  const forecast=trial('x',1);
  const second=make(forecast,null);
  expect(await second.range('orders',forecast,row,absent)).toEqual(answer);
  const changed=()=>({...answer,score:300});
  expect(await second.range('trades',forecast,row,changed)).toEqual(changed());
  expect(await second.range('orders',before,row,changed)).toEqual(changed());
  for(const scenario of [trial('x',3),trial()]){
    if(scenario.account.owned.x.bloom===0)scenario.account.owned.a.bloom++;
    expect(await make(scenario,null).range('orders',scenario,row,changed)).toEqual(changed());
  }
});

it('bounds retained range results and seeds without discarding the result of a cache miss',async()=>{
  const make=createPriorityBoardCache(data,480,undefined,65536);
  const query=trial(),memo=make(query,null);
  const seed=(i:number)=>({...row,outfitId:'outfit'+i});
  const answer=(i:number)=>({score:i,details:'x'.repeat(3000)});
  for(let i=0;i<24;i++){
    expect(await memo.range('orders',query,seed(i),()=>answer(i))).toEqual(answer(i));
  }
  const snapshot=structuredClone(make.snapshot());
  expect(snapshot.saved.size).toBeGreaterThan(0);
  expect(snapshot.saved.size).toBeLessThanOrEqual(2);
  const worker=createPriorityBoardCache(data,480,snapshot,65536)(query,null);
  expect(await worker.range('orders',query,seed(23),absent)).toEqual(answer(23));
  expect(await memo.range('orders',query,seed(0),()=>answer(25))).toEqual(answer(25));
  // A hit still works after a large, uncacheable trade result.
  const large={...row,description:'y'.repeat(65536)};
  expect(await memo.range('trades',query,row,()=>large)).toBe(large);
  expect(await memo.range('trades',query,row,()=>answer(2))).toEqual(answer(2));
  expect(await memo.range('orders',query,seed(23),absent)).toEqual(answer(23));
});

it('keeps oversized donor requests in the search without retaining their keys',async()=>{
  const make=createPriorityBoardCache(data,480,undefined,32768);
  const memo=make(trial(),null);
  const heavy=request('x',{donorLayouts:['z'.repeat(32768)]});
  const small=request('x'),miss=request('y');
  await memo.jobs([small],async()=>[result('old')],report);
  const rows=await memo.jobs([small,heavy,miss],async(jobs:unknown[])=>{
    expect(jobs).toEqual([heavy,miss]);
    return [result('heavy'),result('new')];
  },report);
  expect(rows).toEqual(['old','heavy','new'].map(result));
  expect(await memo.jobs([small,heavy,miss],async(jobs:unknown[])=>{
    expect(jobs).toEqual([heavy]);
    return [result('repeat')];
  },report)).toEqual(['old','repeat','new'].map(result));
});

it('never reuses an evicted scenario ID even if a pending trial finishes late',async()=>{
  const make=createPriorityBoardCache(data,480,undefined,32768);
  const pending=make(trial(),null);
  for(let n=1;n<=64;n++){
    const next=trial();
    next.account.ranks.a+=n;
    expect(make(next,null).direct(row,()=>result(String(n)))).toEqual(result(String(n)));
  }
  await pending.finish(row,()=>result('old'));
  expect(await make(trial(),null).finish(row,()=>result('new'))).toEqual(result('new'));
  const oversized={...trial(),options:{powerUpOverride:100,extra:'x'.repeat(4096)}};
  expect(make(oversized,null).direct(row,()=>result('large'))).toEqual(result('large'));
  expect(make(oversized,null).direct(row,()=>result('new'))).toEqual(result('new'));
  const snapshot=make.snapshot();
  const live=new Set(snapshot.scenarios.values());
  for(const item of snapshot.saved.values())expect(live.has(item.index)).toBe(true);
});

it('shares only valid seeds, respecting locks, duplicate Holomems and newly unlocked outfits',()=>{
  const data={cards:[...order,'g','h'].map(id=>({id,characterId:id==='g'?'a':id})),
    costumes:{alt:{cardId:'h',characterId:'h'}}};
  const query={account:{owned:{h:entry(0)}},options:{focusCardIds:['a']}};
  const seeds=[row];
  const copies=priorityUnitSeeds(data,query,seeds,{id:'h',isNew:true});
  expect(copies).toHaveLength(10);
  expect(copies.every((p:typeof row)=>p.order[0]==='a')).toBe(true);
  expect(copies.filter((p:typeof row)=>p.outfitId==='alt')).toHaveLength(5);
  expect(priorityUnitSeeds(data,query,seeds,{id:'g',isNew:false})).toEqual([row]);
  expect(seeds).toEqual([row]);
});

it('keeps lower-ranked orders and outfits across shards without carrying over their scores',()=>{
  const swapped={...row,order:[...order].reverse()},alternate={...row,outfitId:'new'};
  const seeds=collectPrioritySeeds([{results:[{...row,score:2000},swapped]},{results:[{...row,score:1000},alternate]}]);
  expect(seeds).toEqual([row,swapped,alternate].map(({order,outfitId})=>({order,outfitId})));
});
