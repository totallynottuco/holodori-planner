import {expect,it} from 'vitest';
import {boardResetCuts} from './unit-score-board-search';
import {fund} from './board-refinement-budget';

const root={id:'S',x:0,y:0,pts:0,socket:true,items:[]};
const node=(id:string,x:number,y=0)=>({id,x,y,pts:1,branch:'blue',
  items:[{id:'cube',qty:10},{id:'hexa',qty:2}]});
const nodes=[root,node('A',1),node('B',2),node('C',-1)];
const board=(...nodes:string[])=>({nodes,cards:{}});

it('shares read-only cuts across Connect changes, detects edited purchases and limits retained paths',()=>{
  const save=board('A','B','C');
  const initial=boardResetCuts(nodes,save,10);
  expect(initial.get('A')).toEqual(['A','B']);
  expect(boardResetCuts(nodes,{nodes:[...save.nodes],cards:{S:'card'}},10)).toBe(initial);
  save.nodes.reverse();
  expect(boardResetCuts(nodes,save,10).get('A')).toEqual(['B','A']);
  save.nodes.reverse();
  expect(boardResetCuts(nodes,save,10)).toBe(initial);
  save.nodes[1]='missing';
  expect(boardResetCuts(nodes,save,10)).toBeNull();
  save.nodes.pop();
  save.nodes[1]='C';
  expect(boardResetCuts(nodes,save,10).get('A')).toEqual(['A']);
  boardResetCuts(nodes,board('C'),10);
  const rebuilt=boardResetCuts(nodes,board('A','B','C'),10);
  expect(rebuilt).not.toBe(initial);
  expect(rebuilt).toEqual(initial);
});

it('does not share cut results across topology, rank or a newly reachable free bridge',()=>{
  const diamond=[root,node('A',1),node('B',1,1),{...root,id:'bridge',y:1,lock:10}];
  const save=board('A','B');
  expect(boardResetCuts(diamond,save,9).get('A')).toEqual(['A','B']);
  expect(boardResetCuts(diamond,save,10).get('A')).toEqual(['A']);
  expect(boardResetCuts(nodes,save,10).get('A')).toEqual(['A','B']);
  expect(boardResetCuts(diamond,save,9).get('A')).toEqual(['A','B']);
});

const update=(original:ReturnType<typeof board>,next:ReturnType<typeof board>,budget=3)=>({
  info:{original,nodes,byId:new Map(nodes.map(n=>[n.id,n])),budget,dreamRank:10},board:next,
});
const opt={branches:['blue'],materials:{cube:0,hexa:0},maxResets:1};
const original={receiver:board(),donor:board('C'),untouched:board('A')};
const plan={saves:original,changes:[],resetCount:0,bought:{},refunded:{}};
const pair=new Map([
  ['receiver',update(original.receiver,board('A'))],
  ['donor',update(original.donor,board())],
]);
it('prices the recipient and donor together and rechecks inventory for each call',()=>{
  const funded=fund(plan,pair,opt);
  expect(funded).toMatchObject({resetCount:1,bought:{cube:10,hexa:2},refunded:{cube:10,hexa:2},
    changes:[{owner:'receiver',buys:['A']},{owner:'donor',resets:['C']}]});
  expect(funded.saves.untouched).toBe(original.untouched);
  for(const opts of [{maxResets:0},{noRefund:true},{noRefund:true,materials:{cube:10,hexa:1}},
    {protection:{donor:'noResets'}},{protection:{receiver:'locked'}},{branches:['green']}]){
    expect(fund(plan,pair,{...opt,...opts})).toBeUndefined();
  }
  const reverse=new Map([...pair].reverse());
  const noRefund=fund(plan,reverse,{...opt,noRefund:true,infiniteMaterials:true});
  expect(noRefund.refunded).toEqual({});
  expect(noRefund.changes.map((c:any)=>c.owner)).toEqual(['donor','receiver']);
  const cancel=new Map([
    ['donor',update(original.donor,original.donor)],
    ['receiver',update(original.receiver,original.receiver)],
  ]);
  expect(fund(funded,cancel,{...opt,maxResets:0})).toMatchObject({
    saves:original,changes:[],resetCount:0,bought:{cube:0,hexa:0},refunded:{cube:0,hexa:0},
  });
  expect(plan).toEqual({saves:original,changes:[],resetCount:0,bought:{},refunded:{}});
  expect(funded.resetCount).toBe(1);
});

it('leaves the full saves untouched until all proposed changes are feasible',()=>{
  const uncopyable={...plan,get saves():never{throw Error('invalid trial materialized the roster');}};
  expect(fund(uncopyable,pair,{...opt,noRefund:true})).toBeUndefined();
  expect(fund(uncopyable,pair,{...opt,maxResets:0})).toBeUndefined();
  for(const invalid of [board('A','A'),board('B'),board('A','B'),{...board('A'),cards:{A:'card'}}]){
    const updates=new Map([...pair,['bad',update(board(),invalid,1)] as const]);
    expect(fund(uncopyable,updates,{...opt,infiniteMaterials:true})).toBeUndefined();
  }
});

it('preserves Connect changes and rejects removing a pinned card',()=>{
  const assigned={...board(),cards:{S:'card'}};
  const updates=new Map([['a',update(assigned,board())]]);
  expect(fund(plan,updates,opt).changes[0].connects).toEqual([{socket:'S',cardId:null}]);
  expect(fund(plan,updates,{...opt,preserveConnects:true})).toBeUndefined();
});
