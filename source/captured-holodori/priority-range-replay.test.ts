import {expect,it} from 'vitest';
import {createPriorityRangeReplay} from './priority-range-replay';

const cards=Array.from('abcde',id=>({id,characterId:id}));
const data={costumes:{}},resources={};
function context(){
  return {data,options:{scoringMode:'generic',sortBy:'avg',anyDiffMin:5,anyDiffTypes:['hard']},
    stats:new Map([['c',300]]),entry:new Map([['d',{bloom:2}]]),memory:3,powerUp:50,
    ranks:{a:20},globalBoard:{eff:100},boardLeader:new Map([['a',{}]]),
    allSongEffects:[{owner:'q',value:5}],board:new Map([['b',{param:200}]])};
}

it('reuses only the same order search with unchanged effective chart inputs',()=>{
  const replay=createPriorityRangeReplay();
  let calls=0;
  const run=(ctx=context(),pack=resources,order=cards,outfit='x',leader='a')=>
    replay(ctx,pack,order,outfit,leader,()=>({score:++calls,breakdown:{board:200}}));
  run().breakdown.board=-1;
  const offTeam=context();
  offTeam.entry.set('q',{bloom:3});
  offTeam.board.set('q',{param:5});
  expect(run(offTeam)).toEqual({score:1,breakdown:{board:200}});
  for(const change of [
    {memory:4},{powerUp:60},{ranks:{}},{globalBoard:{eff:120}},{boardLeader:new Map()},
    {board:new Map()},{stats:new Map()},{entry:new Map()},{allSongEffects:[]},
    {options:{...context().options,anyDiffMin:8}},{options:{...context().options,sortBy:'max'}},
  ]){
    const previous=calls;
    expect(run({...context(),...change}).score).toBe(previous+1);
  }
  expect(run().score).toBe(1);
  const before=calls;
  run(context(),resources,[...cards].reverse());
  run(context(),resources,cards,'y');
  run(context(),resources,cards,'x','b');
  run(context(),{});
  run({...context(),data:{...data}});
  expect(calls).toBe(before+5);
});

it('can bypass retention for large keys or a disabled cache',()=>{
  let calls=0;
  const replay=createPriorityRangeReplay(512);
  for(let i=0;i<2;i++)replay(context(),resources,cards,'x','a',()=>({score:++calls}));
  expect(calls).toBe(2);
});
