import {expect,it,vi} from 'vitest';
import data from '../hololive/scoring-reviewed/compact/solver-data.json';
import {createCpuBoardPlanner,createGpuTeamOptimizer,scoreGpuBatches} from './gpu-team-optimizer';
import {searchGpuNextUpgrades} from './gpu-next-upgrades';

it.each(['CPU','GPU'])('keeps distinct Next upgrades through both %s cuts when one card wins many lineups',async backend=>{
  // Five possible replacements per acquisition. The strongest candidate
  // arrives in batch two. Three in batch one have 15 strong lineups and
  // would fill a 12-team cut before the fifth-best reward, a Bloom.
  const cards=Array.from({length:27},(_,i)=>({
    id:'c'+i,characterId:'m'+i,maxLevel:80,maxBloom:Number(i===4),
    power:i<5?10:i<=7?100-i:i===26?110:1,
  }));
  const owned=Object.fromEntries(cards.slice(0,5).map(c=>[c.id,{owned:true,level:80,bloom:0}]));
  const stats=new Map(cards.map(c=>[c.id,{performance:c.power,technique:0,sense:0}]));
  const scorer=({account}:{account:{owned:typeof owned}})=>{
    const score=(lineup:typeof cards,outfitId:string,leaderChar:string)=>{
      const value=lineup.reduce((sum,c)=>sum+c.power+account.owned[c.id].bloom*10,0);
      return {order:lineup.map(c=>c.id),outfitId,leaderChar,value,score:value};
    };
    return {context:{stats},score,gpuTrial:score};
  };
  const rank=backend==='CPU'?null:(_:unknown,count:number,create:(i:number)=>unknown)=>
    scoreGpuBatches(count,create,async(batch:unknown[])=>batch);
  const result=await searchGpuNextUpgrades({
    data:{cards,costumes:{basic:{characterId:'other',isDefault:true}}},
    payload:{options:{sortBy:'avg',topN:5},account:{owned,ranks:{},boards:{}},extras:{nextCount:1}},
    scorer,rank,
  });
  expect(result.baseline).toBe(50);
  expect(result.results.map((row:{pulls:{id:string}[]})=>row.pulls[0].id)).toEqual(['c26','c5','c6','c7','c4']);
  expect(result.results[4].pulls).toEqual([{id:'c4',level:80,bloom:1,copies:1,new:false}]);
  expect(result.results[4].value).toBe(60);
});

it('streams Next upgrades scenarios without changing the best cards or their scores',async()=>{
  const cards=Array.from({length:18},(_,i)=>({id:'c'+i,characterId:'m'+i,maxLevel:80,maxBloom:0,power:i+1}));
  const owned=Object.fromEntries(cards.slice(0,5).map(c=>[c.id,{owned:true,level:80,bloom:0}]));
  const stats=new Map(cards.map(c=>[c.id,{performance:c.power,technique:0,sense:0}]));
  const score=(lineup:typeof cards,outfitId:string,leaderChar:string)=>{
    const value=lineup.reduce((sum,c)=>sum+c.power,0);
    return {order:lineup.map(c=>c.id),outfitId,leaderChar,value,score:value};
  };
  let pending=0,peak=0;
  const scorer=()=>({context:{stats},score,gpuTrial:(lineup:typeof cards,outfitId:string,leaderChar:string)=>{
    peak=Math.max(peak,++pending);
    return {...score(lineup,outfitId,leaderChar),windows:new Array(24)};
  }});
  const setup={
    data:{cards,costumes:{basic:{characterId:'other',isDefault:true}}},
    payload:{options:{sortBy:'avg',topN:5},account:{owned,ranks:{},boards:{}},extras:{nextCount:1}},scorer,
  };
  const expected=await searchGpuNextUpgrades(setup);
  const result=await searchGpuNextUpgrades({...setup,
    rank:(_:unknown,count:number,create:(i:number)=>unknown)=>scoreGpuBatches(count,create,async(batch:unknown[])=>{
      pending-=batch.length;
      return batch;
    }),
  });
  expect(peak).toBe(64);
  expect(pending).toBe(0);
  expect(result).toEqual(expected);
  expect(result.baseline).toBe(15);
  expect(result.results[0].candidateId).toBe('c17');
  expect(result.results[0].value).toBe(32);
});

it('streams chart schedules before all trials are created and preserves their original order',async()=>{
  const count=1600;
  let created=0,submitted=0,peak=0;
  const create=(id:number)=>{
    peak=Math.max(peak,++created-submitted);
    return {id,windows:new Array(12)};
  };
  const results=await scoreGpuBatches(count,create,async(batch:{id:number}[])=>{
    submitted+=batch.length;
    return batch.map(row=>row.id);
  });
  expect(peak).toBeLessThan(count);
  expect(results).toEqual(Array.from({length:count},(_,i)=>i));
  // An unsupported batch must not yield a misleading partial ranking.
  let batches=0;
  expect(await scoreGpuBatches(count,create,async(batch:{id:number}[])=>++batches===2?null:batch)).toBeNull();
});

// Hold enumeration fixed so a cache hit and a fresh pass see identical
// candidates. Hardware kernel parity is verified separately.
vi.mock('./gpu-search-kernels',async importOriginal=>{
  const kernels=await importOriginal<typeof import('./gpu-search-kernels')>();
  const {searchTeams}=await import('./cpu-board-kernels');
  return {...kernels,createGpuSearchKernels:async()=>({
    searchTeams,searchSwaps:(_:unknown,orders:number[][])=>({
      teams:orders.map(order=>({order})),examined:orders.length,
    }),
  })};
});

const cards=['Couch Potato Gamer','Floatie Float Time','Sowing Hope','Royal Peafowl Brew',
  'My Absolute Fav!','Shady Hammock Days','Polka’s Phantasm','Resplendent Princess Symphony','Luminary of Arts']
  .map(name=>data.cards.find(card=>card.name===name)!);
const songs=data.songs.filter(song=>song.difficulties.length>=4&&song.difficulties[2].seconds>0).slice(0,6);
const outfitId='cos-00006-uniq-0074-00',leaderChar=data.costumes[outfitId].characterId;
const roster=(bloom:number,extra:boolean)=>({
  boards:{},dreamRank:48,
  owned:Object.fromEntries(cards.filter((_,i)=>i!==7||extra).map(({id},i)=>
    [id,{owned:true,level:80,bloom:i===2?bloom:2}])),
  ranks:Object.fromEntries(Object.keys(data.boards).map(id=>[id,30])),
});
const options={cardPool:'owned',powerUpOverride:390,memories:48,anyDiffMin:3,anyDiffMax:30,topN:5,
  focusCardIds:cards.slice(0,2).map(card=>card.id),leaderMode:'fixed',outfitId};

it('replays complete song rows after changing the roster, charts and scoring platform',async()=>{
  const cached=await createGpuTeamOptimizer(data,'score',undefined,true);
  for(let i=0;i<16;i++){
    const song=songs[i%3];
    const query={account:roster(i%5,i%2===0),reviewedFinals:true,options:{...options,
      songId:song.id,difficulty:song.difficulties[2].type,scoringMode:i%3===1?'generic':'chart',
      pc:i%9>6,sortBy:i%4===0?'max':'avg',ratingSearch:i%3===0,
      lbCharts:i%3===0?songs.slice(i%2).map(s=>({songId:s.id,difficulty:s.difficulties[2].type})):undefined,
    }};
    const fresh=await createGpuTeamOptimizer(data,'score');
    const expected=await fresh.solve(structuredClone(query));
    expect(expected.results.length).toBeGreaterThan(0);
    expect((await cached.solve(query)).results).toEqual(expected.results);
  }
});

it('keeps the same Any Song Board plans across changes to difficulty, purchases and branches',async()=>{
  const cached=await createCpuBoardPlanner(data,'score');
  for(let i=0;i<8;i++){
    const query={
      options:{...options,scoringMode:'generic',anyDiffMin:i%2===0?3:10,pc:false,sortBy:i%4===0?'max':'avg'},
      account:{...roster(i%5,true),dreamRank:i%3===0?18:48,
        boards:i%6===0?{[leaderChar]:{nodes:['R-001'],cards:{}}}:{}},
      leaderChar,outfitId,team:cards.slice(0,5).map(card=>card.id),
      boardOpt:{branches:i%3===0?['blue']:['yellow','green'],litePlan:true,maxResets:0,infiniteMaterials:false,materials:{}},
    };
    const fresh=await createCpuBoardPlanner(data,'score');
    const expected=await fresh.plan(structuredClone(query));
    expect(expected.plan).toBeTruthy();
    expect((await cached.plan(query)).plan).toEqual(expected.plan);
  }
});
