import {expect,it,vi} from 'vitest';
import {searchTeams} from './cpu-board-kernels';
import {shortlistGpuTeams} from './gpu-search-kernels';
import {createSongScreenCache,createUnitScreenCache} from './gpu-unit-screen';

const cards=Array.from({length:16},(_,i)=>({
  id:'c'+i,characterId:'m'+(i===15?7:i),attribute:i%3,groupingIds:[i%2],
}));
const costumes=Object.fromEntries(cards.slice(0,14).map((card,i)=>['outfit'+i,{
  characterId:card.characterId,isDefault:true,
  effects:[{type:i%2?'TECHNIQUE_UP_PERMIL_UP':'PERFORMANCE_UP_PERMIL_UP',permil:150}],
  triggers:i%3?[{type:'DECK_CARD_ATTRIBUTE',attr:i%3,count:2}]:[],
}]));
const data={cards,costumes};
const stats=new Map(cards.map((card,i)=>[card.id,{performance:100-i,technique:60,sense:40}]));
const swappable={
  searchTeams,
  searchSwaps:(_:unknown,orders:number[][])=>({teams:orders.map(order=>({order})),examined:orders.length}),
};
const owned=Object.fromEntries(cards.map(card=>[card.id,{owned:true,bloom:0}]));
const payload={account:{owned},options:{scoringMode:'generic',focusCardIds:[]}};

it.each([16,1024,1025])('replays unchanged GPU pools across roster changes with %i catalog cards',async count=>{
  const search=vi.fn(searchTeams);
  const kernels={...swappable,teamSweeps:{maxRows:48000},searchTeams:search};
  // Use the high bits in packed orders, then cross into the large-catalog path.
  const filler=Array.from({length:count-cards.length},(_,i)=>({...cards[0],id:'unused'+i}));
  const subset={cards:[...filler,...cards],costumes:{basic:{characterId:'other',effects:[],isDefault:true}}};
  const settings={width:6,limit:4,rounds:1};
  const trial=async(extra:boolean,power:number)=>{
    const context={stats:new Map(stats).set('c0',{performance:power,technique:60,sense:40})};
    const request={...payload,account:{owned:{...owned,c0:{owned:extra,bloom:0}}}};
    // The new card can win the substitution walk even when its base stats
    // do not make it into any of the pools.
    const score=(lineup:typeof cards,outfitId:string,leaderChar:string)=>({
      order:lineup.map(card=>card.id),outfitId,leaderChar,score:0,
      value:lineup.reduce((n,card,i)=>n+(card.id==='c0'?10000:stats.get(card.id)!.performance)*(i+1),0),
    });
    const expected=await shortlistGpuTeams(swappable,subset,request,context,score,settings);
    search.mockClear();
    const result=await shortlistGpuTeams(kernels,subset,request,context,score,settings);
    expect(result.teams).toEqual(expected.teams);
    expect(result.examined).toEqual(expected.examined);
    expect(result.teams[0].order.includes('c0')).toBe(extra);
    return search.mock.calls.length;
  };
  const complete=await trial(false,0);
  expect(complete).toBeGreaterThan(1);
  expect(await trial(true,0)).toBe(0);
  const changed=await trial(true,90);
  expect(changed).toBeGreaterThan(0);
  expect(changed).toBeLessThan(complete);
  expect(await trial(false,0)).toBe(0);
});

it.each(['generic','chart'])('reuses %s pools while rescoring every retained order across Card Priority trials',async scoringMode=>{
  const group={characterId:'other',isDefault:true,effects:[{type:'PERFORMANCE_UP_PERMIL_UP',permil:470}],
    triggers:[{type:'DECK_CARD_CHARACTER_GROUPING',grouping:1,count:2}]};
  const roster={cards:cards.map((card,i)=>i===2?{...card,active:{bloomUnlock:2,levels:[
    {cooldown:30,duration:6,scoreUp:1,prob:1},{cooldown:30,duration:6,scoreUp:80,prob:1}]}}:card),
    costumes:{group,base:costumes.outfit1}};
  const run=vi.fn(searchTeams);
  const kernels={...swappable,teamSweeps:{maxRows:48000},searchTeams:run};
  async function trial({extra=true,bloom=0,bonus=10,merged=false,focus=[],challenge=false}:
    {extra?:boolean,bloom?:number,bonus?:number,merged?:boolean,focus?:string[],challenge?:boolean}){
    const request={account:{owned:{...owned,c0:{owned:extra,bloom:0},c2:{owned:true,bloom}}},
      boardOpt:{branches:['green']},options:{scoringMode,focusCardIds:focus,lbCharts:merged?[{}]:undefined,
        challengeStage:challenge?{bonusCharacterIds:['m1','m4','m6'],bonusPermil:5}:undefined}};
    const context={stats:new Map(stats).set('c0',{performance:0,technique:0,sense:0})};
    const score=(lineup:typeof cards,outfitId:string,leaderChar:string)=>({
      order:lineup.map(card=>card.id),outfitId,leaderChar,
      value:lineup.reduce((n,c,i)=>n+c.attribute+(c.id==='c2'?bonus:0)+c.groupingIds.length,0),
      tieScore:lineup.reduce((n,c,i)=>n+(i+1)*c.attribute,0),otherScore:outfitId.length,
    });
    const settings={width:7,limit:6,rounds:1,boardScores:[score]};
    const expected=await shortlistGpuTeams(swappable,roster,request,context,score,settings);
    run.mockClear();
    const replay=await shortlistGpuTeams(kernels,roster,request,context,score,settings);
    expect(replay.teams).toEqual(expected.teams);
    expect(replay.examined).toBe(expected.examined);
    return run.mock.calls.length;
  }
  expect(await trial({extra:false})).toBeGreaterThan(0);
  expect(await trial({extra:false,bonus:1000})).toBe(0);
  await trial({});
  expect(await trial({bloom:2})).toBeGreaterThan(0);
  await trial({bloom:2,merged:true});
  await trial({bloom:2,challenge:true,focus:['c1']});
  expect(await trial({extra:false})).toBe(0);
});

it.each([false,true])('preserves exact order, ties and outfit diversity with leader exclusion %s',async leaderNoOverlap=>{
  const kernels={...swappable,teamSweeps:{maxRows:48000}};
  const memo=createUnitScreenCache();
  const query={...payload,options:{...payload.options,leaderNoOverlap,focusCardIds:['c2']}};
  const settings={width:7,limit:8,rounds:2};
  for(const bonus of [0,8,0]){
    const context={data,stats,options:{scoringMode:'unit'},entry:new Map(Object.entries(owned)),
      board:new Map([['m7',{activeChance:bonus}]]),boardLeader:new Map(),ranks:{}};
    const value=(_:unknown,lineup:typeof cards,outfitId:string)=>
      lineup.reduce((n,c,i)=>n+c.attribute*(i+1)+(c.characterId==='m7'?bonus:0),100)+outfitId.length;
    const score=(lineup:typeof cards,outfitId:string,leaderChar:string)=>({
      order:lineup.map(c=>c.id),outfitId,leaderChar,value:value(context,lineup,outfitId),score:0,
    });
    const expected=await shortlistGpuTeams(swappable,data,query,context,score,settings);
    const result=await shortlistGpuTeams(kernels,data,query,context,score,{...settings,unitValue:memo(context,value)});
    expect(result.teams).toEqual(expected.teams);
    expect(result.examined).toBe(expected.examined);
    expect(result.teams.length).toBeGreaterThan(1);
  }
});

it('isolates every song, chart range, leaderboard, event and Board input used by a cached formation',()=>{
  const memo=createSongScreenCache(200);
  const outfit='outfit6',leader=costumes[outfit].characterId;
  const lineup=cards.slice(0,5);
  const options={scoringMode:'chart',songId:'song',difficulty:'hard',lbCharts:[{songId:'song',difficulty:'hard'}],sortBy:'avg'};
  const base={data,stats,entry:new Map(Object.entries(owned)),options,globalBoard:{freq:0},
    board:new Map(),boardLeader:new Map(),ranks:{[leader]:1},memory:3,powerUp:50,
    allSongEffects:[{owner:leader,kind:'songBonus',value:10}]};
  let calls=0;
  const score=()=>({score:++calls,value:calls+1,tieScore:calls+2,otherScore:calls+3});
  const trial=(changes={},request={})=>memo({...base,...changes},score,request)(lineup,outfit,leader);
  const expected=trial();
  expect(trial({options:structuredClone(options)})).toEqual(expected);
  expect(trial({entry:new Map(base.entry).set('c9',{owned:true,bloom:2})})).toEqual(expected);
  expect(calls).toBe(1);
  expected.value=-1;
  expect(trial().value).toBe(2);
  for(const changes of [
    {songId:'other'},{difficulty:'expert'},{lbCharts:[]},{lbCharts:[{songId:'other',difficulty:'hard'}]},
    {sortBy:'max'},{ratingSearch:true},{scoringMode:'generic'},{pc:true},
    {anyDiffMin:3},{anyDiffMax:6},{anyDiffTypes:['expert']},
    {eventPoints:true},{eventBonus:true},{challengeStage:{bonusPermil:5}},
  ])expect(trial({options:{...options,...changes}}).score).toBeGreaterThan(1);
  for(const changes of [
    {allSongEffects:[]},{memory:4},{globalBoard:{freq:25}},
    {board:new Map([['m1',{activeChance:150}]])},{boardLeader:new Map([[leader,{paramAll:2}]])},
    {stats:new Map(stats).set('c1',{performance:20,technique:10,sense:5})},
    {entry:new Map(base.entry).set('c2',{owned:true,bloom:2})},
  ])expect(trial(changes).score).toBeGreaterThan(1);
  expect(trial({}, {targetCharts:[0]}).score).toBeGreaterThan(1);
  expect(trial().score).toBe(1);
  expect(trial({powerUp:51}).score).toBeGreaterThan(1);
});
