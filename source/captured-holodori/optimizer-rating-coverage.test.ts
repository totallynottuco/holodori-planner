import {expect,it} from 'vitest';
import data from '../hololive/scoring-reviewed/compact/solver-data.json';
import {prepareReferenceSearch} from './reference-team-solver';
import {referenceRatingCandidates,searchReferenceRating} from './reference-holomem-rating';
import {createReferenceScoreContext,evaluateReferenceTeam,withReferenceChart} from './reference-rating-math';
import {finalistOrders} from './finalist-orders';
import {createCpuBoardPlanner} from './gpu-team-optimizer';

// Shallow Shadow. The scout prefers Hard, but Expert on the final order
// crosses a rating threshold by less than the extra-search margin.
const ids=['card-00028-5-uniq-0121-00','card-00015-5-uniq-0120-00','card-04003-5-uniq-0122-00',
  'card-04013-5-uniq-0123-00','card-00002-5-uniq-0001-00'];
const team=ids.map(id=>data.cards.find(card=>card.id===id)!);
const leader='chr-00027';
const outfitId=Object.entries(data.costumes).find(([,outfit])=>outfit.characterId===leader&&outfit.isDefault)![0];
const row={order:ids,outfitId,leaderChar:leader};
const nodes=data.boards[leader].filter(node=>node.x===0&&node.y>0&&node.y<=14).map(node=>node.id);
const input={objective:'holomemLb',chartKey:'m0365_hard',resultLimit:1,dreamRank:30,memoryCount:0,leaderCharacterId:leader,
  cards:team.map(card=>({cardId:card.id,level:52,potentialUpgradeCount:0})),
  members:[leader,...team.map(card=>card.characterId)].map(characterId=>({characterId,level:30})),
  options:{leaderMode:'fixed',outfitId,leaderChar:leader,pc:false,sortBy:'max'},
  ratingSongIds:['m0365'],ratingNow:1800000000000,ratingSongCount:1,ratingTeamsPerSong:1};

it('screens CPU rating upgrades with the selected cards, training, exchange budget and Bloom rule',async()=>{
  const planner=await createCpuBoardPlanner(data,'holomemLb');
  const point='gacha_point-common-001',id=ids[4];
  const run=async(owned:boolean,allowBloom:boolean,balance:number)=>{
    const payload=prepareReferenceSearch(data,{...input,
      cards:input.cards.slice(0,owned?5:4),nextDeck:ids.slice(0,4),
      options:{...input.options,goal:'next'},nextEntry:{level:51,bloom:2},
      nextCount:1,nextBlooms:allowBloom,nextAcquisition:{mode:'affordable',at:input.ratingNow,
        balances:{[point]:balance},catalog:{pools:[{point,banner:'Test',offers:[
          {id:'test',card:id,price:200,limit:1,startTime:null,endTime:null},
        ]}]}},
    });
    const {results}=await planner.solve({...payload,ratingScout:true});
    return results;
  };
  const [acquire]=await run(false,false,200);
  expect(acquire.order.slice().sort()).toEqual(ids.slice().sort());
  expect(acquire.pulls).toEqual([{id,new:true,level:51,bloom:2,copies:1}]);
  expect(await run(false,false,199)).toEqual([]);
  const [bloom]=await run(true,true,200);
  expect(bloom.pulls).toEqual([{id,new:false,level:52,bloom:1,copies:1}]);
  expect(await run(true,false,200)).toEqual([]);
});

it.each(['avg','max'])('screens every Mobile Rating rotation with the winning song bonus for %s',async sortBy=>{
  const request={...input,options:{...input.options,sortBy},ratingSongCount:5,ratingAllSongs:true};
  const payload=prepareReferenceSearch(data,request);
  const score=(seed,keys)=>keys.map(key=>{
    const slot=seed.order.indexOf(ids[0]);
    return {chartKey:key,average:610000+slot+(key.endsWith('_hard')?2000:0),
      maximum:720000+slot+(key.endsWith('_expert')?2000:0)};
  });
  const probes:number[]=[];
  async function run(batch:boolean,unlocked:string[]){
    payload.account.boards={[leader]:{nodes:unlocked,cards:{}}};
    const candidates=referenceRatingCandidates(data,request,leader);
    const search=async(_query,_progress,keys)=>[{...row,reviewedScore:score(row,keys)[0]}];
    const orders=(seed,keys)=>{
      probes.push(keys.length);
      return order=>score({...seed,order},keys);
    };
    const result=await searchReferenceRating(data,payload,request,{candidateCharts:candidates,
      prepareMobile:async()=>({score,search,orders:batch?orders:undefined})});
    const {owned,ranks,boards}=payload.account;
    const base=createReferenceScoreContext(data,owned,boards,ranks,payload.options,30);
    for(const candidate of candidates){
      const view=withReferenceChart(base,candidate.song,candidate.chart);
      const expected=evaluateReferenceTeam(view,team,outfitId,leader).breakdown.songBonus;
      expect(candidate.songBonus).toBe(expected);
      expect(candidate.referenceScore).toBe((sortBy==='max'?722000:612000)+4);
    }
    return {result,candidates};
  }
  for(const board of [['Y-001','Y-002','Y-003'],[]]){
    const plain=await run(false,board);
    const batched=await run(true,board);
    expect(batched).toEqual(plain);
    expect(batched.candidates.some(c=>c.songBonus>0)).toBe(board.length>0);
  }
  expect(probes.length).toBeGreaterThan(0);
  expect(Math.max(...probes)).toBeLessThanOrEqual(16);
});

it('keeps a verified difficulty gain smaller than the margin for a second search',async()=>{
  const payload=prepareReferenceSearch(data,input);
  const candidates=referenceRatingCandidates(data,input,leader);
  const hard=candidates[0].charts.find(c=>c.type==='hard');
  candidates[0].chart=hard;
  const plan={saves:{},resetCount:0,after:row,before:row};
  const score=(trial,keys)=>keys.map(chartKey=>({
    chartKey,maximum:chartKey.endsWith('_hard')?729999:chartKey.endsWith('_expert')&&trial.plan?730001:729998,average:700000,
  }));
  let solves=0;
  const result=await searchReferenceRating(data,payload,input,{candidateCharts:candidates,
    prepareMobile:async()=>({score,search:async(_query,_progress,keys)=>{
      solves++;
      return [{...row,plan,reviewedScore:score({...row,plan},keys)[0]}];
    }}),
  });
  expect(solves).toBe(1);
  expect(result.ratingTotal).toBe(147);
  expect(result.ratingGroups[0].difficulty).toBe('expert');
  expect(result.ratingGroups[0].results[0].reviewedScore.chartKey).toBe('m0365_expert');
  expect(result.ratingGroups[0].results[0].plan.before.reviewedScore.maximum).toBe(729998);
  expect(result.ratingGroups[0].results[0].plan.after.reviewedScore.maximum).toBe(730001);
});

it.each([
  {ratingMerge:false,reusePlans:false},
  {ratingMerge:false,reusePlans:true},
  {ratingMerge:true,reusePlans:false},
])('rechecks close Rating difficulties without more solves (merged $ratingMerge, reuse $reusePlans)',async ({ratingMerge,reusePlans})=>{
  const request={...input,ratingMerge};
  const payload=prepareReferenceSearch(data,request);
  const saves=ratingMerge?{}:{[leader]:{nodes,cards:{}}};
  if(!ratingMerge)payload.boardOpt={branches:['red']};
  const candidates=referenceRatingCandidates(data,request,leader);
  expect(candidates).toHaveLength(1);
  const {song,charts}=candidates[0];
  const {owned,ranks}=payload.account;
  const base=createReferenceScoreContext(data,owned,saves,ranks,payload.options,30);
  const maximum=(type:string)=>{
    const context=withReferenceChart(base,song,charts.find(chart=>chart.type===type));
    return Math.max(...[...finalistOrders(team)].map(order=>evaluateReferenceTeam(context,order,outfitId,leader).maxScore));
  };
  const hard=maximum('hard'),expert=maximum('expert');
  expect(expert).toBeGreaterThan(hard);
  expect(expert).toBeLessThan(hard*1.002);
  expect(Math.ceil(expert/5000)).toBe(Math.ceil(hard/5000)+1);
  let plans=0,solves=0;
  const result=await searchReferenceRating(data,payload,request,{candidateCharts:candidates,reusePlans,
    solve:async()=>{solves++;return [row];},
    plan:async()=>{plans++;return [{saves,ranks,before:row,after:row,outfitId,orderExhaustive:reusePlans,resetCount:0}];},
    finishBoards:async jobs=>jobs.map(job=>job.rows)});
  expect(solves).toBe(ratingMerge?2:1);
  expect(plans).toBe(ratingMerge?0:1);
  expect(result.ratingTotal).toBe(Math.ceil(expert/5000));
  expect(result.ratingContributors[0].difficulty).toBe('expert');
  const winner=ratingMerge?result.results[0]:result.ratingGroups[0].results[0];
  expect(winner.maxScore).toBe(expert);
  if(!ratingMerge){
    expect(winner.plan.saves).toBe(saves);
    expect(winner.plan.after.maxScore).toBe(expert);
    expect(winner.plan.before.order).toEqual(winner.order);
  }
});
