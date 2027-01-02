import {expect,it} from 'vitest';
import data from '../hololive/scoring-reviewed/compact/solver-data.json';
import {collectBoardFinalists,prepareReferenceSearch} from './reference-team-solver';
import {compareObjectives,compareSongResults} from './optimizer-score-order';
import {createGpuObjectiveScorer} from './gpu-trade-scoring';
import {searchReviewedMobile} from './reviewed-mobile-search';
import {createReferenceScoreContext,evaluateReferenceTeam,referenceChartBatch,referenceChartMatcher,withReferenceChart} from './reference-rating-math';
import {searchReferenceRating} from './reference-holomem-rating';
import {evaluateUnitScore,finalizeUnitScoreOrders,unitScoreContext} from './unit-score-search';
import {averageChartRows,mobileChartEvaluator} from './mobile-chart-average';
import sparksFixture from '../../evidence/team-optimizer/reference/score-synthetic-search.json';

const ids=['card-00028-5-uniq-0121-00','card-00015-5-uniq-0120-00','card-04003-5-uniq-0122-00',
  'card-04013-5-uniq-0123-00','card-00002-5-uniq-0001-00'];
const team=ids.map(id=>data.cards.find(card=>card.id===id)!);
const leader=team[0].characterId;
const outfitId=Object.entries(data.costumes).find(([,outfit])=>outfit.characterId===leader&&outfit.isDefault)![0];
const nodes=data.boards[leader].filter(node=>node.x===0&&node.y>0&&node.y<=14).map(node=>node.id);
const funded={[leader]:{nodes,cards:{}}};
const baselineRow={order:ids,outfitId,leaderChar:leader};
const input={objective:'holomemLb',chartKey:'m0049_expert',resultLimit:1,dreamRank:30,memoryCount:0,leaderCharacterId:leader,
  cards:team.map(card=>({cardId:card.id,level:50,potentialUpgradeCount:0})),members:team.map(card=>({characterId:card.characterId,level:30})),
  options:{leaderMode:'fixed',outfitId,leaderChar:leader,pc:false},ratingSongCount:3,ratingTeamsPerSong:1};
function* allOrders<T>(slots:T[]):Generator<T[]>{
  if(slots.length===0){yield [];return;}
  for(const [index,item] of slots.entries())
    for(const tail of allOrders([...slots.slice(0,index),...slots.slice(index+1)]))yield [item,...tail];
}
function ratingChart(id:string){
  const song=data.songs.find(song=>song.id===id)!;
  const chart=song.difficulties.find(chart=>chart.type==='expert')!;
  return {song,chart,charts:[chart],coefficient:chart.coefficient,referenceScore:0,songBonus:0};
}

it('replays single-owner Board trials exactly without modifying the baseline or sharing PC timing',()=>{
  const {account,options}=prepareReferenceSearch(data,input);
  const boardOwners=Object.keys(data.boards);
  const local={...data,boardOwners,boardOwnerIndices:new Map(boardOwners.map((id,i)=>[id,i])),
    boardEffects:(_owner,_save,_roster,_rank,read)=>[read('always'),read('leader'),read('song')]};
  const chart={...options,scoringMode:'chart',songId:'m0049',difficulty:'expert',pc:false};
  const base=createReferenceScoreContext(local,account.owned,{},account.ranks,chart,input.dreamRank);
  const trial=createReferenceScoreContext(local,account.owned,funded,account.ranks,chart,input.dreamRank,base,leader);
  const full=createReferenceScoreContext(data,account.owned,funded,account.ranks,chart,input.dreamRank);
  const pc=createReferenceScoreContext(data,account.owned,funded,account.ranks,{...chart,pc:true},input.dreamRank);
  const score=ctx=>evaluateReferenceTeam(ctx,team,outfitId,leader);
  expect(trial.scenarios).toBe(full.scenarios);
  expect(trial.scenarios).not.toBe(pc.scenarios);
  expect(score(trial)).toEqual(score(full));
  expect([...trial.board]).toEqual([...full.board]);
  expect(trial.allSongEffects).toEqual(full.allSongEffects);
  expect([...base.board]).toEqual([...createReferenceScoreContext(data,account.owned,{},account.ranks,chart,input.dreamRank).board]);
});

it('checks Watame before starting Flare’s fourth-slot Special on SPARKS Expert',()=>{
  const {seed,capture}=sparksFixture;
  const {order,outfitId,leaderChar}=capture.result.flatMap(row=>row.results??[])[0];
  const cards=order.map(id=>data.cards.find(card=>card.id===id)!);
  const owned=Object.fromEntries(cards.map(card=>[card.id,{
    owned:true,level:Math.min(seed.cardCollection[card.id].level,card.maxLevel),bloom:1,
  }]));
  const song=data.songs.find(song=>song.id===seed.optSong)!;
  const chart=song.difficulties.find(chart=>chart.type===seed.optDiff)!;
  const base=createReferenceScoreContext(data,owned,{},seed.ownedHolomems,
    {pc:false,scoringMode:'chart',songId:song.id,difficulty:chart.type,memories:seed.memoryCount},seed.dreamRank);
  let checked=false;
  evaluateReferenceTeam(withReferenceChart(base,song,chart),cards,outfitId,leaderChar,false,null,windows=>{
    expect(windows.special.find(sp=>sp.slot===3)).toMatchObject({s:60,sar:0.4});
    const chance=(slot,time)=>windows.active.find(attempt=>attempt.slot===slot&&attempt.s===time)?.p;
    expect(chance(4,60)).toBe(Math.fround(460/1000));
    expect(chance(0,51)).toBe(Math.fround(499/1000));
    expect(chance(3,52)).toBe(Math.fround(742/1000));
    checked=true;
  });
  expect(checked).toBe(true);
});

it('reorders a funded Holomem Rating finalist and recalculates the same order before and after the Board plan',async()=>{
  const payload=prepareReferenceSearch(data,input);
  payload.boardOpt={branches:['red']};
  const plan={saves:funded,ranks:payload.account.ranks,before:baselineRow,after:baselineRow};
  const candidate=ratingChart('m0049');
  const result=await searchReferenceRating(data,payload,input,{candidateCharts:[candidate],
    solve:async()=>[baselineRow],plan:async()=>[plan]});
  const row=result.ratingGroups[0].results[0];
  const context=boards=>createReferenceScoreContext(data,payload.account.owned,boards,payload.account.ranks,payload.options,30);
  const after=context(funded),before=context({});
  const exhaustive=[...allOrders(team)].map(order=>evaluateReferenceTeam(after,order,outfitId,leader));
  expect(row.score).toBe(Math.max(...exhaustive.map(r=>r.score)));
  expect(row.plan.after.order).toEqual(row.order);
  expect(row.plan.before.order).toEqual(row.order);
  expect(row.plan.before.score).toBe(evaluateReferenceTeam(before,row.order.map(id=>data.cards.find(card=>card.id===id)),outfitId,leader).score);
  expect(row.rating).toBe(Math.ceil(row.score/5000));
  expect(row.effectWarnings?.length).toBeGreaterThan(0);
});

it('chooses one merged order for the top three Rating songs after an acquisition',async()=>{
  const next={...input,ratingMerge:true,cards:input.cards.slice(1),options:{...input.options,goal:'next',sortBy:'max'},nextEntry:{level:50,bloom:4}};
  const payload=prepareReferenceSearch(data,next);
  const choices=['m0049','m0141','m0001','m0002'].map(ratingChart);
  const pulls=[{id:ids[0],new:true,copies:1,level:50,bloom:4}];
  const result=await searchReferenceRating(data,payload,next,{candidateCharts:choices,solve:async()=>[{...baselineRow,pulls,candidateId:ids[0]}]});
  const owned={...payload.account.owned,[ids[0]]:{owned:true,level:50,bloom:4}};
  const base=createReferenceScoreContext(data,owned,{},payload.account.ranks,payload.options,30);
  const contexts=choices.map(({song,chart})=>withReferenceChart(base,song,chart));
  const score=order=>{
    const top=contexts.map(c=>evaluateReferenceTeam(c,order,outfitId,leader)).sort((a,b)=>b.maxScore-a.maxScore||b.score-a.score).slice(0,3);
    return {rating:top.reduce((sum,x)=>sum+Math.ceil(x.maxScore/5000),0),
      tie:top.reduce((n,x)=>n+Math.round(x.maxScore),0),other:top.reduce((n,x)=>n+Math.round(x.score),0),values:top.map(x=>x.maxScore)};
  };
  const best=[...allOrders(team)].map(score).sort((a,b)=>b.rating-a.rating||b.tie-a.tie||b.other-a.other)[0];
  const row=result.results[0];
  expect(score(row.order.map(id=>team.find(card=>card.id===id)))).toEqual(best);
  expect(result.ratingTotal).toBe(best.rating);
  expect(row.ratingSongs.map(chart=>chart.score)).toEqual(best.values.slice(0,3));
  expect(row.pulls).toEqual(pulls);
  expect(payload.account.owned[ids[0]]).toBeUndefined();
});

it('rechecks every eligible merged song and counts only its best difficulty on the funded order',async()=>{
  const request={...input,ratingMerge:true,ratingSongCount:2,options:{...input.options,sortBy:'max'}};
  const payload=prepareReferenceSearch(data,request);
  payload.boardOpt={branches:['blue']};
  const choices=data.songs.filter(song=>song.difficulties.filter(d=>d.seconds>0).length>1).slice(0,8).map(song=>{
    const charts=song.difficulties.filter(d=>d.seconds>0);
    return {song,charts,chart:charts[0],coefficient:1,referenceScore:0,songBonus:0};
  });
  const result=await searchReferenceRating(data,payload,request,{candidateCharts:choices,solve:async()=>[baselineRow],
    plan:async()=>[{saves:{},ranks:payload.account.ranks,before:baselineRow,after:baselineRow,resetCount:0}]});
  const row=result.results[0];
  expect(row.ratingSongs).toHaveLength(2);
  expect(row.scoringCharts).toHaveLength(8);
  const context=createReferenceScoreContext(data,payload.account.owned,{},payload.account.ranks,payload.options,30);
  const order=row.order.map(id=>team.find(card=>card.id===id));
  const best=choices.map(({song,charts})=>charts.map(chart=>{
    const score=evaluateReferenceTeam(withReferenceChart(context,song,chart),order,outfitId,leader);
    return {...score,songId:song.id,difficulty:chart.type};
  }).sort((a,b)=>compareSongResults(a,b,{ratingSearch:true,sortBy:'max'}))[0])
    .sort((a,b)=>compareSongResults(a,b,{ratingSearch:true,sortBy:'max'}));
  expect(row.scoringCharts).toEqual(best.map(({songId,difficulty})=>({songId,difficulty})));
  expect(result.ratingTotal).toBe(best.slice(0,3).reduce((sum,c)=>sum+Math.ceil(c.maxScore/5000),0));
});

it.each(['avg','max'])('uses the opposite score before resets on CPU and GPU when sorting by %s',async sortBy=>{
  const options={sortBy,ratingSearch:true};
  const byMax=sortBy==='max';
  const make=(primary,other,resetCount)=>({...baselineRow,score:byMax?other:primary,maxScore:byMax?primary:other,plan:{resetCount}});
  const strong=make(3609300,3396702,5),weak=make(3609300,3393971,0),cheap=make(3609300,3396702,0);
  expect([weak,strong,cheap].sort((a,b)=>compareSongResults(a,b,options))).toEqual([cheap,strong,weak]);
  for(const rows of [[weak,strong,cheap],[cheap,strong,weak]]){
    expect(collectBoardFinalists(rows.map(row=>({results:[row]})),options)[0]).toMatchObject(cheap);
  }
  expect(compareSongResults(make(3600000.1,10,5),make(3600000,100,0),options)).toBeLessThan(0);
  expect(compareSongResults(make(3609300.1,3396702,0),make(3609300.2,3396702,3),options)).toBeLessThan(0);
  const reviewed={...weak,reviewedScore:{average:cheap.score,maximum:cheap.maxScore}};
  expect(compareSongResults(reviewed,strong,options)).toBeLessThan(0);
  const rows=[weak,strong,cheap],scoreGpu=createGpuObjectiveScorer({},async(_windows,maximumOnly)=>{
    expect(maximumOnly).toBeFalsy();
    return rows.map(r=>[[r.score,r.maxScore]]);
  });
  const metrics=await scoreGpu(rows.map(()=>({windows:[]})),{sortBy});
  expect(rows.map((row,i)=>({...row,...metrics[i]})).sort(compareObjectives).map(r=>r.plan.resetCount)).toEqual([0,5,0]);
  expect(compareObjectives(metrics[1],metrics[0],5,0)).toBeLessThan(0);
});

it('compares distinct Boards for the same verified Mobile lineup before discarding duplicates',async()=>{
  const paid={saves:{},resetCount:4}, free={saves:{},resetCount:0};
  async function winner(freeAverage){
    const result=await searchReviewedMobile([{results:[{...baselineRow,plan:paid},{...baselineRow,plan:free}]}],{
      options:{sortBy:'max',topN:1,ratingSearch:true,focusCardIds:[]},roster:[],memberOf:id=>id,
      score:row=>({average:row.plan===paid?3000000:freeAverage,maximum:3609300}),
      buildRow:row=>({order:row.order}),progress:()=>{},
    });
    return result.rows[0].plan.resetCount;
  }
  expect(await winner(3000000)).toBe(0);
  expect(await winner(2999999)).toBe(4);
});

it.each([false,true])('returns the reset-free alternative on an exact Rating tie (merged %s)',async ratingMerge=>{
  const request={...input,ratingMerge};
  const payload=prepareReferenceSearch(data,request);
  payload.boardOpt={branches:['blue']};
  const expensive={saves:{},ranks:payload.account.ranks,before:baselineRow,after:baselineRow,resetCount:3};
  let checked=0;
  const result=await searchReferenceRating(data,payload,request,{candidateCharts:[ratingChart('m0049')],
    solve:async()=>[baselineRow],plan:async()=>[expensive],resetFreePlans:async(_query,rows)=>{
      expect(rows[0].plan.resetCount).toBe(3);
      checked++;
      return rows.map(row=>({...row,plan:{...expensive,resetCount:0}}));
    }});
  expect(checked).toBe(1);
  const row=(ratingMerge?result.results:result.ratingGroups[0].results)[0];
  expect(row.plan.resetCount).toBe(0);
  expect(result.ratingResets).toBe(0);
});

it('checks Unit Score orders with the projected Bloom, Board and outfit fixed',()=>{
  const next={...input,options:{...input.options,goal:'next'}};
  const payload=prepareReferenceSearch(data,next);
  const pulls=[{id:ids[0],new:false,copies:4,level:50,bloom:4}];
  const plan={saves:funded,ranks:payload.account.ranks,before:baselineRow,after:baselineRow};
  const [best]=finalizeUnitScoreOrders(data,payload,[{...baselineRow,pulls,plan}]);
  const owned={...payload.account.owned,[ids[0]]:{owned:true,level:50,bloom:4}};
  const trained={...payload,account:{...payload.account,owned}};
  const after=unitScoreContext(data,trained,funded);
  const before=unitScoreContext(data,trained,{});
  expect(best.displayUnitScore).toBe(Math.max(...[...allOrders(team)].map(order=>evaluateUnitScore(after,order,outfitId,leader).displayUnitScore)));
  const order=best.order.map(id=>team.find(card=>card.id===id));
  expect(best.plan.before.displayUnitScore).toBe(evaluateUnitScore(before,order,outfitId,leader).displayUnitScore);
  expect(best.plan.after.displayUnitScore).toBe(best.displayUnitScore);
  expect(best.pulls).toEqual(pulls);
  expect(best.effectWarnings?.length).toBeGreaterThan(0);
  expect(payload.account.owned[ids[0]].bloom).toBe(0);
});

it('averages actual chart timelines and applies a singer-specific Board effect only to eligible songs',()=>{
  const payload=prepareReferenceSearch(data,input);
  const solo=data.songs.find(song=>song.singerType==='SOLO'&&song.characterIds.includes(leader))!;
  const other=data.songs.find(song=>song.singerType==='SOLO'&&!song.characterIds.includes(leader))!;
  const charts=[solo,other].flatMap(song=>song.difficulties.map(chart=>({song,chart})));
  const context=createReferenceScoreContext(data,payload.account.owned,{[leader]:{nodes:['Y-001'],cards:{}}},
    payload.account.ranks,{...payload.options,scoringMode:'generic',songId:null},30);
  const evaluate=mobileChartEvaluator(context,charts);
  const orders=[team,[...team].reverse()];
  const all=evaluate.orders(orders,outfitId,leader);
  for(const order of orders){
    expect(all[orders.indexOf(order)]).toEqual(evaluate(order,outfitId,leader));
    const rows=charts.map(({song,chart})=>evaluateReferenceTeam(withReferenceChart(context,song,chart),order,outfitId,leader));
    expect(rows.map(row=>row.breakdown.songBonus)).toEqual(charts.map(({song})=>song===solo?5:0));
    const mean=key=>rows.reduce((sum,row)=>sum+row[key],0)/rows.length;
    const range=evaluate(order,outfitId,leader);
    for(const key of ['score','maxScore','activeUptime','scoreUpPermil'])expect(range[key]).toBe(mean(key));
    expect(range.chartCount).toBe(charts.length);
    expect(range.breakdown.songBonus).toBe(2.5);
  }
});

it('replays conditional Board layouts in a batch exactly as each chart scores independently',()=>{
  const payload=prepareReferenceSearch(data,input);
  const solo=data.songs.find(song=>song.singerType==='SOLO'&&song.characterIds.includes(leader))!;
  const other=data.songs.find(song=>song.singerType==='SOLO'&&!song.characterIds.includes(leader))!;
  const charts=[solo,other].flatMap(song=>song.difficulties.slice(0,2).map(chart=>({song,chart})));
  const match=referenceChartMatcher(data,charts);
  const trigger={type:'MUSIC_CHARACTER',characterIds:[leader]};
  const bonus={trigger,owner:leader,kind:'songBonus',value:37.5,mobileSongPercent:3.75};
  const support={...bonus,kind:'activeEffect',targetType:'ALL',charTrigger:'SET_LIVE_LEADER',value:120};
  for(const pc of [false,true]){
    const base=createReferenceScoreContext(data,payload.account.owned,funded,payload.account.ranks,{...payload.options,pc},30);
    for(const additions of [[bonus,support],[bonus,{...support,value:220}],[support]]){
      const layout={...base,allSongEffects:[...base.allSongEffects,...additions]};
      const batch=referenceChartBatch(match(layout));
      const boardBatch=match.batch(layout);
      // Share chart membership while changing a layout-specific limit.
      // Alternate the two batches to catch leaked context or cached bonuses.
      const capped={...layout,data:{...data,boardLimits:{...data.boardLimits,songBonus:0}}};
      const cappedBatch=match.batch(capped);
      for(const activeLeader of [leader,team[1].characterId]){
        const expected=charts.map(({song,chart})=>
          evaluateReferenceTeam(withReferenceChart(layout,song,chart),team,outfitId,activeLeader));
        expect(batch([0,1,2,3],team,outfitId,activeLeader,undefined)).toEqual(expected);
        expect(boardBatch([0,1,2,3],team,outfitId,activeLeader,undefined)).toEqual(expected);
        expect(cappedBatch([0,1,2,3],team,outfitId,activeLeader,undefined)).toEqual(charts.map(({song,chart})=>
          evaluateReferenceTeam(withReferenceChart(capped,song,chart),team,outfitId,activeLeader)));
        expect(boardBatch([0,1,2,3],team,outfitId,activeLeader,undefined)).toEqual(expected);
        const weights=[.1,.2,.3,.4];
        const aggregate=boardBatch([0,1,2,3],team,outfitId,activeLeader,undefined,true,weights);
        expect(aggregate).toEqual({...averageChartRows(expected,weights),
          songBonuses:expected.map(chart=>chart.breakdown.songBonus)});
        const windows:unknown[]=[],independent:unknown[]=[];
        boardBatch([1,3],team,outfitId,activeLeader,(skills:unknown,base:number)=>windows.push({skills,base}));
        batch([1,3],team,outfitId,activeLeader,(skills:unknown,base:number)=>independent.push({skills,base}));
        expect(windows).toEqual(independent);
      }
    }
  }
});
