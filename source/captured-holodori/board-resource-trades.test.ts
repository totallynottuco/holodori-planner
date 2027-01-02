import {expect,it} from 'vitest';
import {compareFinalBoards} from './board-finalists';
import {refineResources,greenValue} from './board-resource-trades';
import {referenceBoardNodeValues} from './reference-rating-math';
import {referenceEventPoints} from './reference-team-solver';

const root={id:'S',x:0,y:0,pts:0,socket:true,items:[],kind:null,lock:null,hide:null};
const green={...root,id:'G',x:1,pts:1,socket:false,branch:'green',kind:'paramGroup',targetGrouping:'gen',
  targetType:'CHARACTER_GROUPING',value:75,items:[{id:'cube',qty:80}]};
const empty={nodes:[],cards:{}};
const owned={nodes:['G'],cards:{}};
const member=(id:string)=>({characterId:id,groupingIds:['gen']});
const planFor=(boards:any)=>({saves:boards,ranks:Object.fromEntries(Object.keys(boards).map(id=>[id,1])),
  resetCount:0,changes:[],bought:{},refunded:{}});
const common={options:{sortBy:'max'},boardOpt:{materials:{},branches:['green'],maxResets:1}};

function capped(options={},budget=1){
  const data={boards:{a:[root,{...green,value:900}],b:[root,green],
    c:[root,{...green,kind:'param',targetType:'ALL',value:5}]},connects:{},
    boardPointLadder:[0,budget],boardLimits:{paramGroup:900}};
  const boards={a:owned,b:owned,c:empty};
  const payload={...common,account:{boards,dreamRank:40},boardOpt:{...common.boardOpt,protection:{a:'locked'},...options}};
  const evaluate=(plan:any)=>{
    const all=Object.keys(boards).flatMap(id=>referenceBoardNodeValues(id,data,plan.saves,{},40));
    const amount=(kind:string)=>all.reduce((n,e)=>e.node.kind===kind?n+e.value:n,0);
    const score=Math.min(amount('paramGroup'),900)+amount('param');
    return {plan,leaderChar:'a',score,maxScore:score};
  };
  const row=evaluate(planFor(boards));
  return refineResources(data,payload,row,[member('a')],{},[],evaluate,(a,b)=>compareFinalBoards(a,b,payload));
}

it('prices the marginal gain per card at the shared generation cap, including overlapping groups',()=>{
  expect(greenValue([975,875],900,{flat:0,group:[50,50]},{flat:0,group:[-75,0]})).toBe(75);
  const winner=capped();
  expect(winner.score).toBe(905);
  expect(winner.plan.saves).toEqual({a:owned,b:empty,c:owned});
  expect(winner.plan.resetCount).toBe(1);
  expect(winner.plan.refunded).toEqual({cube:80});
  expect(winner.plan.bought).toEqual({cube:80});
  expect(owned.nodes).toEqual(['G']);
});

it('cannot fund a capped trade from a protected Board, disabled color or unavailable refund',()=>{
  for(const options of [{maxResets:0},{noRefund:true},{branches:['blue']},{protection:{a:'locked',b:'noResets'}},
    {protection:{a:'locked',c:'locked'}}])expect(capped(options).score).toBe(900);
  expect(capped({materials:{cube:80}},0).score).toBe(900);
  const free=capped({materials:{cube:80},maxResets:0});
  expect(free.plan.resetCount).toBe(0);
  expect(free.score).toBe(905);
});

it.each([false,true])('keeps a fork instead of resetting it to rebuy the same team bonuses (split %s)',split=>{
  const ids=['G','L','R','T'],fork={nodes:ids,cards:{}};
  const topology=[root,...ids.map((id,i)=>({...green,id,x:i===3?2:1,y:[0,1,-1,0][i],kind:'param',targetType:'ALL',value:5}))];
  const data={boards:{a:topology,b:topology,c:topology},connects:{},boardPointLadder:[0,4]};
  const boards={a:fork,b:empty,c:owned};
  const payload={...common,account:{boards,dreamRank:40},boardOpt:{...common.boardOpt,maxResets:4}};
  const b=split?{nodes:['G','L','T'],cards:{}}:fork,c=split?{nodes:['G','R'],cards:{}}:owned;
  const plan={...planFor({a:empty,b,c}),resetCount:4,bought:{cube:320},refunded:{cube:320},
    changes:[{owner:'a',buys:[],resets:ids,connects:[]},{owner:'b',buys:b.nodes,resets:[],connects:[]},
      ...(split?[{owner:'c',buys:['R'],resets:[],connects:[]}]:[])]};
  const run=(bonus:number)=>{
    const evaluate=(plan:any)=>{
      const {a,b,c}=plan.saves;
      const score=5*a.nodes.length+(5+bonus)*(b.nodes.length+c.nodes.length);
      return {plan,leaderChar:'a',score,maxScore:score};
    };
    return refineResources(data,payload,evaluate(plan),[member('a')],{},[],evaluate,
      (a,b)=>compareFinalBoards(a,b,payload));
  };
  expect(run(0).plan).toMatchObject({resetCount:0,bought:{cube:0},refunded:{cube:0},changes:[],saves:boards});
  expect(run(1).plan).toEqual(plan);
});

it('combines two small refunds when neither can fund the scoring path alone',()=>{
  const extra={...green,targetGrouping:'other'};
  const valuable={...green,items:[{id:'cube',qty:160},{id:'hexa',qty:50}]};
  const boards={a:owned,b:owned,c:empty};
  const data={boards:{a:[root,extra],b:[root,extra],c:[root,valuable]},connects:{},boardPointLadder:[0,1]};
  const run=(options={})=>{
    const payload={...common,account:{boards,dreamRank:40},boardOpt:{
      ...common.boardOpt,materials:{hexa:50},maxResets:2,...options}};
    const evaluate=(plan:any)=>{
      const score=plan.saves.c.nodes.length?75:0;
      return {plan,leaderChar:'c',score,maxScore:score};
    };
    return refineResources(data,payload,evaluate(planFor(boards)),[member('c')],{},[],
      evaluate,(a,b)=>compareFinalBoards(a,b,payload));
  };
  const result=run({});
  expect(result.score).toBe(75);
  expect(result.plan.resetCount).toBe(2);
  expect(result.plan.bought).toEqual({cube:160,hexa:50});
  expect(result.plan.refunded).toEqual({cube:160});
  for(const options of [{maxResets:1},{noRefund:true},{materials:{hexa:49}},
    {protection:{a:'locked'}},{protection:{b:'noResets'}}])expect(run(options).score).toBe(0);
  expect(run({materials:{cube:80,hexa:50}}).plan.resetCount).toBe(1);
});

it('restoring an existing node in no-refund mode costs no materials',()=>{
  const boards={a:owned},data={boards:{a:[root,green]},connects:{},boardPointLadder:[0,1]};
  const payload={...common,account:{boards,dreamRank:40},boardOpt:{...common.boardOpt,noRefund:true}};
  const evaluate=(plan:any)=>({plan,leaderChar:'a',score:100,maxScore:100});
  const row=evaluate({...planFor({a:empty}),resetCount:1,changes:[{owner:'a',resets:['G'],buys:[],connects:[]}]});
  const result=refineResources(data,payload,row,[member('a')],{},[],evaluate,(a,b)=>compareFinalBoards(a,b,payload));
  expect(result.plan.resetCount).toBe(0);
  expect(result.plan.saves).toEqual(boards);
});

it.each(['blue','red'])('reallocates unused %s resources to pay for a useful personal node',branch=>{
  const node={...green,branch,kind:'technique',targetType:branch==='blue'?'SKILL_TREE_CHARACTER':'ALL',
    charTrigger:branch==='red'?'SET_LIVE_LEADER':'ALWAYS'};
  const boards={a:owned,b:owned,c:empty};
  const donor=branch==='red'?{...node,songTrigger:'GROUP'}:node;
  const data={boards:{a:[root,donor],b:[root,node],c:[root,{...node,items:[{id:'cube',qty:160}]}]},
    connects:{},boardPointLadder:[0,1]};
  const run=(options={})=>{
    const payload={...common,account:{boards,dreamRank:40},boardOpt:{...common.boardOpt,branches:[branch],maxResets:2,...options}};
    const evaluate=(plan:any)=>{
      const score=plan.saves.c.nodes.length?75:0;
      return {plan,leaderChar:'c',score,maxScore:score};
    };
    return refineResources(data,payload,evaluate(planFor(boards)),[member('c')],{},[],evaluate,(a,b)=>compareFinalBoards(a,b,payload));
  };
  const best=run({});
  expect(best.score).toBe(75);
  expect(best.plan.resetCount).toBe(2);
  expect(best.plan.refunded).toEqual({cube:160});
  for(const options of [{maxResets:1},{noRefund:true},{protection:{a:'noResets'}},{protection:{b:'locked'}}])
    expect(run(options).score).toBe(0);
  expect(run({materials:{cube:160}}).plan.resetCount).toBe(0);
});

it('funds a personal path from a nested cut without crediting a child twice',()=>{
  const node={...green,branch:'blue',kind:'technique',targetType:'SKILL_TREE_CHARACTER'};
  const donor={nodes:['G','H'],cards:{}};
  const data={boards:{a:[root,{...node,items:[{id:'cube',qty:40}]},{...node,id:'H',x:2}],
    b:[root,{...node,items:[{id:'cube',qty:120}]}]},connects:{},boardPointLadder:[0,2]};
  const run=(qty:number)=>{
    data.boards.b[1].items[0].qty=qty;
    const boards={a:donor,b:empty};
    const payload={...common,account:{boards,dreamRank:40},boardOpt:{...common.boardOpt,branches:['blue'],maxResets:3}};
    const evaluate=(plan:any)=>{
      expect(plan.refunded.cube??0).toBeLessThanOrEqual(120);
      const score=plan.saves.b.nodes.length?75:0;
      return {plan,leaderChar:'b',score,maxScore:score};
    };
    return refineResources(data,payload,evaluate(planFor(boards)),[member('b')],{},[],
      evaluate,(a,b)=>compareFinalBoards(a,b,payload));
  };
  expect(run(120).plan).toMatchObject({resetCount:2,refunded:{cube:120},saves:{a:empty,b:owned}});
  expect(run(121).score).toBe(0);
  expect(run(80).plan.resetCount).toBe(1);
});

it('redirects a planned unlock even with no refunds and zero resets',()=>{
  const node={...green,branch:'blue',kind:'technique',targetType:'SKILL_TREE_CHARACTER'};
  const data={boards:{a:[root,node],b:[root,node]},connects:{},boardPointLadder:[0,1]};
  const payload={...common,account:{boards:{a:empty,b:empty},dreamRank:40},boardOpt:{
    ...common.boardOpt,branches:['blue'],maxResets:0,noRefund:true,materials:{cube:80}}};
  const evaluate=(plan:any)=>{
    const score=plan.saves.b.nodes.length?75:0;
    return {plan,leaderChar:'b',score,maxScore:score};
  };
  const row=evaluate({...planFor({a:owned,b:empty}),bought:{cube:80},
    changes:[{owner:'a',buys:['G'],resets:[],connects:[]}]});
  const result=refineResources(data,payload,row,[member('b')],{},[],evaluate,(a,b)=>compareFinalBoards(a,b,payload));
  expect(result.plan).toMatchObject({resetCount:0,refunded:{},bought:{cube:80},saves:{a:empty,b:owned}});
  expect(row.plan.saves).toEqual({a:owned,b:empty});
});

it.each(['blue','green'])('reinvests an already capped generation node in a %s path on the same full Board',branch=>{
  const replacement={...green,id:'T',x:-1,branch,targetType:'ALL',kind:'technique',value:10};
  const data={boards:{a:[root,{...green,value:900}],b:[root,green,replacement]},connects:{},
    boardPointLadder:[0,1],boardLimits:{paramGroup:900}};
  const boards={a:owned,b:owned};
  const payload={...common,account:{boards,dreamRank:40},boardOpt:{...common.boardOpt,
    branches:['blue','green'],protection:{a:'locked'},materials:{cube:80}}};
  const evaluate=(plan:any)=>{
    const score=plan.saves.b.nodes.includes('T')?910:900;
    return {plan,leaderChar:'a',score,maxScore:score};
  };
  const best=refineResources(data,payload,evaluate(planFor(boards)),[member('b')],{},[],
    evaluate,(a,b)=>compareFinalBoards(a,b,payload));
  expect(best.plan.saves.b.nodes).toEqual(['T']);
  expect(best.plan.changes).toMatchObject([{owner:'b',buys:['T'],resets:['G'],ptsSpent:1,ptsBudget:1}]);
});

it('compares competing frequency cuts against the same chart, independent of member order',()=>{
  const blue={...green,branch:'blue',kind:'activeFreq',targetType:'SKILL_TREE_CHARACTER'};
  const data={boards:{a:[root,blue],b:[root,blue]},connects:{},boardPointLadder:[0,1]};
  for(const boards of [{a:owned,b:owned},{b:owned,a:owned}]){
    const payload={...common,account:{boards,dreamRank:40},boardOpt:{...common.boardOpt,branches:['blue']}};
    const evaluate=(plan:any)=>{
      const score=plan.saves.b.nodes.length?(plan.saves.a.nodes.length?100:105):120;
      return {plan,leaderChar:'a',score,maxScore:score};
    };
    const best=refineResources(data,payload,evaluate(planFor(boards)),[member('a'),member('b')],{},[],
      evaluate,(a,b)=>compareFinalBoards(a,b,payload));
    expect(best.score).toBe(120);
    expect(best.plan.resetCount).toBe(1);
    expect(best.plan.saves).toEqual({a:owned,b:empty});
  }
});

it('undoes unnecessary intermediate Connect swaps without duplicating a card or sacrificing the winning slot',()=>{
  const slot=(card:string)=>({nodes:[],cards:{S:card}});
  const boards={a:slot('A'),b:slot('B'),c:slot('C')};
  const saves={a:slot('C'),b:slot('A'),c:slot('B')};
  const roster={A:{owned:true},B:{owned:true},C:{owned:true}};
  const data={boards:{a:[root],b:[root],c:[root]},connects:{},boardPointLadder:[0,5]};
  const payload={...common,account:{boards,dreamRank:40}};
  const evaluate=(plan:any)=>{
    const score=plan.saves.a.cards.S==='C'?100:50;
    expect(new Set(Object.values(plan.saves).map((s:any)=>s.cards.S)).size).toBe(3);
    return {plan,leaderChar:'a',score,maxScore:score};
  };
  const changes=Object.entries(saves).map(([owner,board])=>({owner,buys:[],resets:[],connects:[{socket:'S',cardId:board.cards.S}]}));
  const best=refineResources(data,payload,evaluate({...planFor(saves),changes}),[member('a')],roster,[],
    evaluate,(a,b)=>compareFinalBoards(a,b,payload));
  expect(best.plan.saves).toEqual({a:slot('C'),b:slot('B'),c:slot('A')});
  expect(best.plan.changes).toHaveLength(2);
  expect(best.score).toBe(100);
});

it('ranks finalists on their selected target before using effort to break ties',()=>{
  const a={score:91,maxScore:110,displayUnitScore:50,ratingSongs:[{rating:21,score:100000}]};
  const b={score:90,maxScore:111,displayUnitScore:48,ratingSongs:[{rating:22,score:106000}]};
  expect(compareFinalBoards(a,b,common)).toBeGreaterThan(0);
  expect(compareFinalBoards(a,b,{...common,options:{sortBy:'avg'}})).toBeLessThan(0);
  expect(compareFinalBoards(a,b,{...common,boardOpt:{objective:'unitScore'}})).toBeLessThan(0);
  expect(compareFinalBoards(a,b,common,true)).toBeGreaterThan(0);
});

it('uses paid Event Points and avoids extra resets for a fractional improvement that pays nothing',()=>{
  const payload={...common,options:{sortBy:'max',eventPoints:true}};
  const a={score:310.2,maxScore:350.3,epPermil:100,plan:{...planFor({}),resetCount:1}};
  const b={score:310.1,maxScore:350.2,epPermil:100};
  const payout=(row:any)=>referenceEventPoints(row,125,3,false);
  expect(compareFinalBoards(a,b,payload,false,payout)).toBeGreaterThan(0);
  expect(compareFinalBoards({...a,reviewedScore:{eventPoints:payout(a)}},
    {...b,reviewedScore:{eventPoints:payout(b)}},payload)).toBeGreaterThan(0);
  expect(compareFinalBoards({...a,score:311.1},b,payload,false,payout)).toBeLessThan(0);
});
