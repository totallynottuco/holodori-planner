import {applyPriorityCard,priorityLanes,searchCardPriority} from './card-priority.js';
import {createPriorityRangeReplay} from './priority-range-replay.js';
import {createPriorityBoardCache} from './priority-board-cache.js';
import {createUnitScreenCache} from './gpu-unit-screen.js';
import {collectPrioritySeeds,priorityUnitSeeds} from './priority-unit-seeds.js';
import {buildOptimizerWorkspace} from './optimizer-workspace-data';
import {cardFitIndex} from './optimizer-card-fit';
import {collectBoardFinalists,hasBoardBonusTargets,loadReferenceData,measuredMemoryEffect,mergeReferenceResults,prepareReferenceSearch,referenceEventPointBase,referenceEventPoints,runReferenceJob,unresolvedBoardEntries} from './reference-team-solver';
import {optimizeReferenceBoards} from './reference-board-search';
import {finishRatingRow,forecastRating,referenceRatingCandidates,searchReferenceRating,shortlistRatingLeaders} from './reference-holomem-rating';
import {createReferenceScoreContext,evaluateReferenceTeam,referenceMobileEffectWarnings,referencePowerUpBonus,referenceRangeCharts,referenceTeamScoreBonus,referenceUnitScore,referenceUnitSkillInputs,updateReferenceCardEntry,withReferenceChart} from './reference-rating-math';
import {activationRateTable} from './activation-rate-table';
import {compareUnitScore,evaluateUnitScore,finalizeUnitScoreOrders,resultFormationReader,searchUnitScore,unitScoreContext} from './unit-score-search';
import {boardPointsAtRank,boardReachability,improveUnitScoreBoards} from './unit-score-board-search';
import {optimizerPack,verifyOptimizerPack} from './optimizer-catalog-data';
import {applyEventSongBonus,automaticChapter,normalizeOptimizerEvents,overlayGameOptimizerEvents,referenceEventCardBonuses,referenceEventSongBonus} from './optimizer-events';
import {MobileCoverageError,missingSteamCoverage,searchReviewedMobile} from './reviewed-mobile-search';
import {mapRangeJobs,rangeHelperCount} from './reviewed-range-jobs';
import {compareBoardPlans,compareSongResults,compareObjectives,compareEffort,boardCostSummary} from './optimizer-score-order';
import {finalistOrders,finalistSetups} from './finalist-orders';
import {createFinalistContext,finalistRoster,mobileTeam,nextCardEntry,nextPulls} from './finalist-context';
import {mobileChartEvaluator,mobileRangeChartPreview} from './mobile-chart-average';
import {loadChallengeStages} from './challenge-stages';
import {challengeBonusPermil,challengeUnitBonus} from './challenge-score';
import {challengeChartChoices,searchChallengeSong} from './challenge-search';
import {mergeOptimizerReference,overlayGameOptimizerCards} from './game-optimizer-cards';
import {hasGpuBoardBonusTargets} from './gpu-board-bonus-targets';
import {decodeChartGeometry,decodeChartLanes} from './optimizer-chart-hit-events.js';
import {boardPlanningBaseline,hasBoardProtection} from './board-protection';
import {finalLineupBoardPlan} from './final-lineup-board-plan';
import {compareFinalBoards,refineBoardRows} from './board-finalists';
import {projectedActiveBoards,chartNeighbors,distinctChartNeighbors,priorityChallengers} from './board-screening';
import {searchReporter,searchStage} from './optimizer-progress';
import {consolidateResetBoards} from './reset-board-consolidation';
import {orderByBoardCost} from './board-spending';
import {retainReferenceConnects} from './board-connect-retention';
import {eligibleTeamOutfits,isTeamCardEligible,teamRarityFilter} from './team-card-pool';
import {searchLeaderTeams} from './leader-team-search';
import {sendJob} from './optimizer-job-port';
import {upgradeControl} from './upgrade-control';

let source=null;
let shardPort,shardCatalog,shardReview;
let lastReview=null;
let lastPreview=null;
// Keep at most two complete scenarios (screening and final). Reconstruct
// the one-copy change only when its result is actually opened.
const priorityPreviews=new Map();
function previewFor(team){
  const base=priorityPreviews.get(team.priorityId)??lastPreview;
  if(!team.priorityCard||!priorityPreviews.has(team.priorityId))return base;
  const payload=structuredClone(base.payload);
  const input={...base.input,priorityCard:team.priorityCard};
  applyPriorityCard(base.data,payload,input);
  return {...base,payload,input};
}
let previewSession=null;
let lastReferenceRating=null;
const gpuSearches=new WeakMap();
const cpuBoardPlanners=new WeakMap();
const priorityRanges=new WeakMap();
let priorityReplay;
function cpuPlanner(data,objective){
  let planners=cpuBoardPlanners.get(data);
  if(!planners){planners=new Map();cpuBoardPlanners.set(data,planners);}
  if(!planners.has(objective))planners.set(objective,import('./gpu-team-optimizer').then(module=>module.createCpuBoardPlanner(data,objective,priorityShard)));
  return planners.get(objective);
}
function extendedCards(data,account,options,locked=new Set(options.focusCardIds),lockedOwners=new Set(
  data.cards.filter(card=>locked.has(card.id)).map(card=>card.characterId))){
  return data.cards.filter(card=>isTeamCardEligible(card,options)&&
    (locked.has(card.id)||locked.size<5&&!lockedOwners.has(card.characterId))&&
    (options.goal==='next'||options.cardPool==='allMaxed'||account.owned[card.id]?.owned)&&
    (card.active.levels.some(level=>level.upScoreUp>0&&!level.scoreUp)||card.special.levels.some(level=>level.upScoreUp>0)||
      card.passive.levels.some(level=>level.additionalEffects?.length||level.stat==='activeChance')));
}
async function runCpuJob(data,operation,payload,onProgress){
  const {account,boardOpt,options}=payload;
  // This operation only proposes substitutions. Unsupported skills used to
  // send it to the Board planner, which can't handle a neighbor request.
  // The actual plans still use the full skill-aware scoring path below.
  if(operation==='_hd_neighbors')return runReferenceJob(data,operation,payload,onProgress);
  const mobileRangePlan=boardOpt&&options.scoringMode==='generic'&&!options.pc&&boardOpt.objective!=='unitScore';
  const protectedBoards=hasBoardProtection(boardOpt);
  const objective=boardOpt?.objective??payload.extras?.objective;
  // These plans always use the skill-aware planner. Don't scan the whole
  // roster for extended skills for each of the same trial's Board jobs.
  if(operation==='_hd_plan'&&(boardOpt?.objective==='unitScore'||mobileRangePlan||protectedBoards))
    return (await cpuPlanner(data,objective)).plan(payload);
  const filtered=operation==='_hd_solve'&&options.goal==='next'&&
    (payload.extras.nextAcquisition||teamRarityFilter(options)||options.boardConnectEntries);
  const locked=new Set(options.goal==='next'?payload.extras?.nextDeck:options.focusCardIds);
  const lockedOwners=new Set(data.cards.filter(card=>locked.has(card.id)).map(card=>card.characterId));
  const expanded=extendedCards(data,account,options,locked,lockedOwners);
  if(!expanded.length&&!filtered&&!protectedBoards&&!mobileRangePlan){
    const response=await runReferenceJob(data,operation,payload,onProgress);
    return retainReferenceConnects(data,payload,response);
  }
  const planner=await cpuPlanner(data,objective);
  if(operation==='_hd_plan')return planner.plan(payload);
  // The native search proposes lineups. Give each card with an extended skill
  // a focused search, then score the resulting orders with all of its branches.
  async function lineupJob(query,progress){
    const focus=query.options.focusCardIds??[];
    const topN=Math.max(24,query.options.topN);
    const options={...query.options,topN};
    const baseline={...query,boardOpt:null,limits:{...query.limits,jointBoards:false},
      account:{...query.account,boards:boardPlanningBaseline(query.account.boards,query.boardOpt)}};
    const searches=[options];
    const members=new Set(data.cards.filter(card=>focus.includes(card.id)).map(card=>card.characterId));
    const poolSize=options.cardPool==='allMaxed'?data.cards.length:Object.values(query.account.owned).filter(entry=>entry.owned).length;
    if(focus.length<5&&poolSize>5)for(const card of expanded){
      if(members.has(card.characterId)||!(query.account.owned[card.id]?.owned||options.cardPool==='allMaxed'))continue;
      searches.push({...options,goal:'holomem',focusCardIds:[...focus,card.id]});
    }
    const candidates=new Map();
    for(const [i,options] of searches.entries()){
      const response=await runReferenceJob(data,'_hd_solve',{...baseline,options},(phase,fraction)=>
        progress?.(phase,(i+fraction)/searches.length));
      for(const row of response.results??[])candidates.set(JSON.stringify([row.outfitId,row.leaderChar,row.order]),row);
    }
    const rows=[...candidates.values()];
    if(!expanded.length)return {results:rows};
    const ranked=await planner.rankResults(baseline,rows);
    // Preserve the native lineup response shape for score searches.
    return {results:ranked.map(({value,...row})=>row)};
  }
  if(operation==='_hd_solve'&&options.goal!=='next')return lineupJob(payload,onProgress);
  if(operation==='_hd_solve'){
    const next=options.powerUpOverride==null?{...payload,options:{...options,
      powerUpOverride:referencePowerUpBonus(account.owned,data,options.cardPool)}}:payload;
    const result=await planner.solveNext(next,async query=>(await lineupJob(query,
      (phase,fraction)=>onProgress?.(phase,fraction*.12))).results??[],onProgress);
    if(filtered||mobileRangePlan||protectedBoards)return result;
    // Preserve the native upgrade and roster assumptions for ordinary lineups.
    // Its proposal score is incomplete for cards with an extended skill.
    const native=retainReferenceConnects(data,payload,await runReferenceJob(data,operation,payload,onProgress));
    const affected=new Set(expanded.map(card=>card.id));
    const usesExtended=row=>row.order.some(id=>affected.has(id));
    const ordinary=native.results.filter(row=>!usesExtended(row));
    const extended=result.results.filter(usesExtended).map(({value,...row})=>row);
    if(!extended.length&&ordinary.length===native.results.length)return native;
    return {...native,...mergeReferenceResults([{results:ordinary},{results:extended}],{...options,topN:Math.max(options.topN,native.results.length)}),
      baseline:expanded.some(card=>account.owned[card.id]?.owned)?result.baseline:native.baseline};
  }
  throw Error('Unsupported protected Board search operation.');
}
let shardGpuSearch,shardGpuData,shardPriority,priorityShard=false;
const sourceKey=selected=>[selected?.id,selected?.mobile?.id,selected?.gameCatalog?.id];
function referenceRatingKey(payload,input,candidates){
  return JSON.stringify([sourceKey(source),payload,input.leaderCharacterId,candidates.map(({song})=>song.id),
    input.ratingMaxDifficulty,input.ratingMerge,input.ratingSongCount,input.ratingTeamsPerSong]);
}
const pack=()=>optimizerPack(source).catch(()=>null);
let gameDataKey,gameDataRequest,nextGameSongRelease=Infinity;
const websiteData=new WeakMap();
const pcData=new WeakMap();
function withPcCharts(data){
  if(!pcData.has(data)){
    const songs=data.songs.flatMap(song=>{
      if(!song.difficulties.some(chart=>chart.gameOnly||chart.fallbackChart||chart.pcCoefficient!=null))return [song];
      const difficulties=song.difficulties.filter(chart=>!chart.gameOnly||chart.pcCurve).map(chart=>{
        if(chart.fallbackChart&&!chart.pcCurve)chart=chart.fallbackChart;
        return {...chart,coefficient:chart.pcCoefficient??chart.coefficient,...(chart.pcCurve?{curve:chart.pcCurve}:{})};
      });
      return difficulties.length?[{...song,difficulties}]:[];
    });
    pcData.set(data,{...data,songs});
  }
  return pcData.get(data);
}
function withReferenceCharts(data){
  if(!websiteData.has(data)){
    const available=data.songs.flatMap(song=>{
      if(!song.difficulties.some(chart=>chart.gameOnly||chart.fallbackChart))return [song];
      const difficulties=song.difficulties.filter(chart=>!chart.gameOnly).map(chart=>chart.fallbackChart??chart);
      return difficulties.length?[{...song,difficulties}]:[];
    });
    websiteData.set(data,available.length===data.songs.length&&available.every((song,index)=>song===data.songs[index])?
      data:{...data,songs:available});
  }
  return websiteData.get(data);
}
const selectedChart=(data,options)=>data.songs.find(song=>song.id===options.songId)?.difficulties
  .find(chart=>chart.type===options.difficulty&&chart.seconds>0);
const gameChartCoverageError='Verified Mobile scoring is unavailable for this chart with the selected setup.';
function activeData(){
  const selected=source;
  const key=JSON.stringify(sourceKey(selected));
  const now=Date.now();
  if(gameDataKey!==key||now>=nextGameSongRelease){
    lastReferenceRating=null;
    gameDataKey=key;
    nextGameSongRelease=Infinity;
    selectionKey=undefined;
    gameDataRequest=(async()=>{
      const [cached,bundled]=await Promise.all([optimizerPack(selected).catch(()=>null),loadReferenceData()]);
      const base=mergeOptimizerReference(bundled,cached?.data);
      const [{loadOptimizerResources},{overlayGameOptimizerSongs,nextGameOptimizerSongRelease}]=await Promise.all([
        import('./team-optimizer-resources'),import('./game-optimizer-songs'),
      ]);
      const resources=await loadOptimizerResources(selected?.mobile);
      if(gameDataKey===key)nextGameSongRelease=nextGameOptimizerSongRelease(resources,now,base.songs);
      const data=overlayGameOptimizerCards(base,resources,selected?.gameCatalog);
      return overlayGameOptimizerSongs(data,resources,now);
    })().catch(error=>{if(gameDataKey===key)gameDataKey=undefined;throw error;});
  }
  return gameDataRequest;
}
let eventsRequest;
let songUnlocksRequest;
async function loadSongUnlocks() {
  const updated=await pack();
  songUnlocksRequest??=fetch('/assets/team-optimizer/song-unlocks.json').then(response=>{
    if(!response.ok)throw Error('Unable to load song unlock rules.');
    return response.json();
  }).catch(error=>{songUnlocksRequest=undefined;throw error;});
  return {...await songUnlocksRequest,...updated?.unlocks};
}
async function loadEvents() {
  const updated=await pack();
  eventsRequest??=fetch('/assets/team-optimizer/optimizer-events.json').then(response=>{
    if(!response.ok)throw Error('Unable to load optimizer events.');
    return response.json();
  }).then(value=>value.events);
  const bundled=await eventsRequest;
  const base=normalizeOptimizerEvents([...(updated?.events.events??[]),...bundled]);
  const {loadOptimizerResources}=await import('./team-optimizer-resources');
  return overlayGameOptimizerEvents(base,await loadOptimizerResources(source?.mobile));
}
let selectionKey,selectionData,searchCatalog;
async function dataFor({eventId,eventChapter,eventPoints,memoryEffect,websiteSongsOnly,pcGameCharts}) {
  if(shardCatalog)return websiteSongsOnly?withReferenceCharts(shardCatalog):pcGameCharts?withPcCharts(shardCatalog):shardCatalog;
  const active=searchCatalog??await activeData();
  const data=websiteSongsOnly?withReferenceCharts(active):pcGameCharts?withPcCharts(active):active;
  if(!eventId&&memoryEffect===undefined)return data;
  const key=JSON.stringify([sourceKey(source),eventId,eventChapter,eventPoints,memoryEffect,websiteSongsOnly,pcGameCharts]);
  if(selectionKey===key)return selectionData;
  const selected={...data};
  if(memoryEffect!==undefined)selected.memoryEffects=[[0,memoryEffect]];
  if(eventId){
    const event=(await loadEvents()).find(row=>row.id===eventId);
    if(!event)throw Error('This event is unavailable in the captured catalog.');
    if(event.metadataOnly)throw Error('This event’s scoring rules are not available yet.');
    const chapters=event.epBonus?.chapters??[];
    const chapter=eventChapter==null?automaticChapter(chapters,Date.now()):chapters.find(row=>row.number===eventChapter);
    if(eventPoints&&!chapter)throw Error('Event point rules are unavailable for this event.');
    selected.eventBonus={event_id:event.id,name:event.name,songs:event.songs};
    if(eventPoints)selected.epBonus={members:chapter.members,holomems:chapter.holomems,blooms:chapter.blooms};
  }
  selectionData=selected;
  selectionKey=key;
  return selected;
}
function notify(type,value) {
  if(type==='result')self.postMessage({type:'progress',fraction:1,phase:'Complete'});
  (shardPort??self).postMessage({type,...value});
}
function logicalShardCount() {
  const cores=Math.min(16,Math.max(1,(navigator.hardwareConcurrency||4)-1));
  const memory=navigator.deviceMemory;
  return memory===undefined?Math.min(8,cores):memory<=2?1:memory<=4?Math.min(2,cores):cores;
}
const priorityBoards=new WeakMap();
function priorityRangePlan({options,boardOpt}){
  return boardOpt?.objective==='score'&&options.scoringMode==='generic'&&!options.pc&&!options.lbCharts?.length;
}
function runJobs(jobs,selection,onProgress,ports,completionOrder=false) {
  const memo=priorityBoards.get(selection);
  if(memo&&!completionOrder&&jobs.length&&jobs.every(({operation,payload})=>
    operation==='_hd_plan'&&payload.boardOpt&&((payload.options.leaderMode==='fixed'&&payload.outfitId)||
      (!gpuSearches.has(selection)&&priorityRangePlan(payload)))))
    return memo.jobs(jobs,(pending,report)=>dispatchJobs(pending,selection,report,ports),onProgress);
  return dispatchJobs(jobs,selection,onProgress,ports,completionOrder);
}
async function dispatchJobs(jobs,selection,onProgress,ports,completionOrder=false) {
  const gpuSearch=gpuSearches.get(selection);
  if(gpuSearch){
    if(gpuSearch.shared){
      let done=0;
      return Promise.all(jobs.map(async({operation,payload})=>{
        const response=await (operation==='_hd_solve'?gpuSearch.solve(payload):gpuSearch.plan(payload));
        onProgress(++done,jobs.length,done/jobs.length);
        return response;
      }));
    }
    const results=new Array(jobs.length);
    const lanes=jobs.every(job=>job.operation==='_hd_plan')?ports.slice(0,Math.max(0,jobs.length-1)):[];
    let next=0,done=0;
    async function runLane(port){
      while(next<jobs.length){
        const index=next++;
        const job=jobs[index];
        if(job.operation==='_hd_solve')results[index]=await gpuSearch.solve(job.payload,(phase,fraction)=>onProgress(0,1,fraction,phase));
        else if(job.operation==='_hd_plan')
          results[index]=port?await sendJob(port,{type:'gpu-board-shard',selection,...job},()=>{}):await gpuSearch.plan(job.payload);
        else throw Error('This optimizer operation has no GPU implementation.');
        onProgress(++done,jobs.length,done/jobs.length);
      }
    }
    // Keep one more independent Board job in flight while this worker
    // waits for GPU readback. Each dispatch owns its buffers until unmap.
    // Keep the original job index for stable score and effort tiebreaks.
    const overlap=jobs.length>lanes.length+1&&jobs.every(job=>job.operation==='_hd_plan');
    const pending=[runLane(),...lanes.map(port=>runLane(port))];
    if(overlap)pending.push(runLane());
    await Promise.all(pending);
    return results;
  }
  const count=jobs.length,responses=new Array(count),fractions=new Array(count).fill(0);
  const completedResponses=[];
  let next=0,completed=0;
  const data=ports.length?null:await dataFor(selection);
  await Promise.all((ports.length?ports:[null]).map(async port=>{
      while(next<count){
        const index=next++;
        const progress=(fraction,phase)=>{
          fractions[index]=Math.max(fractions[index],Math.min(1,fraction||0));
          onProgress(completed,count,fractions.reduce((sum,value)=>sum+value,0)/count,phase);
        };
        const job=jobs[index];
        responses[index]=port?await sendJob(port,{type:'shard',selection,...job},progress):
          await runCpuJob(data,job.operation,job.payload,(phase,fraction)=>progress(fraction,phase));
        if(completionOrder)completedResponses.push(responses[index]);
        completed++;
        fractions[index]=1;
        onProgress(completed,count,fractions.reduce((sum,value)=>sum+value,0)/count);
      }
  }));
  return completionOrder?completedResponses:responses;
}

async function eachLeader(rows,concurrency,run){
  let next=0,failed=false;
  const lanes=Array.from({length:Math.min(concurrency,rows.length)},async()=>{
    try{
      while(!failed&&next<rows.length){
        const index=next++;
        await run(rows[index],index);
      }
    }catch(error){failed=true;throw error;}
  });
  // A coverage retry is safe only if no other lane hit a solver failure.
  const failures=(await Promise.allSettled(lanes)).filter(result=>result.status==='rejected');
  const failure=failures.find(result=>!(result.reason instanceof MobileCoverageError))??failures[0];
  if(failure)throw failure.reason;
}
function solveShards(payload,selection,onProgress,ports) {
  // Extended-skill upgrades are ranked together against one shared baseline.
  const single=payload.options.goal==='next'||payload.options.cardPool==='owned'&&Object.values(payload.account.owned).filter(entry=>entry.owned).length<=5;
  const count=gpuSearches.has(selection)||single?1:logicalShardCount();
  const jobs=Array.from({length:count},(_,shardIndex)=>({operation:'_hd_solve',payload:{
    ...payload,limits:{...payload.limits,shardIndex,shardCount:count},
  }}));
  return runJobs(jobs,selection,onProgress,ports,payload.limits.jointBoards);
}
// A reward worker owns the whole search for one hypothetical roster, from
// the first GPU sweep through the last funded Board and order checks.
function searchUnitTeams(jobData,payload,progress,selection,ports,priorityUnit,reward,data=jobData){
  const gpuSearch=gpuSearches.get(selection);
  return searchLeaderTeams(jobData,payload,progress,async(payload,progress)=>{
    const {options}=payload;
    const next=options.goal==='next';
    const focusCardIds=payload.extras.nextDeck??[];
    const current=next?{...payload,strictBoardScore:true,options:{...options,cardPool:'owned',
      goal:focusCardIds.length?'holomem':'best',focusCardIds}}:payload;
    if(next)progress(0,1,0,'Finding your current best Unit Score');
    const upgradeStart=gpuSearch ? .69 : .78;
    const base=searchStage(progress,0,next ? upgradeStart : 1);
    const searchEnd=current.boardOpt ? (gpuSearch ? .28 : .67) : .94;
    const boardEnd=gpuSearch ? .81 : .82;
    const candidates=await searchUnitScoreRows(jobData,current,selection,searchStage(base,0,searchEnd),ports,priorityUnit,reward);
    base(0,1,searchEnd,'Checking slot orders');
    const ordered=finalizeUnitScoreOrders(jobData,current,candidates.current);
    const planned=current.boardOpt?await planUnitScoreRows(jobData,current,ordered,selection,
      searchStage(base,searchEnd,boardEnd),ports):ordered;
    const improveUnits=async(query,rows,report)=>{
      const sorted=finalizeUnitScoreOrders(jobData,query,rows);
      const count=Math.max(5,options.topN);
      const ordered=orderByBoardCost(sorted,query,jobData,true);
      // The last trades can reverse a close first pass. Keep the normal
      // finalists and give up to four more nearby layouts the same test.
      const finalists=ordered.slice(0,count);
      if(gpuSearch&&query===current)for(const row of ordered.slice(count,count+4)){
        if(row.displayUnitScore>=ordered[0].displayUnitScore*.98)finalists.push(row);
      }
      const [refined]=await finishBoardGroups(jobData,selection,ports,[{query,rows:finalists}],'unit',report);
      return finalizeUnitScoreOrders(jobData,query,refined);
    };
    const extra=candidates.extra?.length;
    let ranked=current.boardOpt?await improveUnits(current,planned,
      searchStage(base,boardEnd,extra ? .89 : .98,'Checking Board trades')):ordered;
    function include(rows){
      const seen=new Set();
      ranked=ranked.concat(rows).sort((a,b)=>compareUnitScore(a,b,current.boardOpt,jobData)).filter(row=>{
        const key=gpuTeamKey(row);
        if(seen.has(key))return false;
        seen.add(key);
        return true;
      });
    }
    // A forecast must not take a slot in the normal full-plan or
    // refinement rounds. Fund the additional formations independently.
    if(candidates.extra?.length){
      const challengers=finalizeUnitScoreOrders(jobData,current,candidates.extra);
      const jobs=challengers.map(row=>fixedBoardJob(current,row,false));
      const responses=await runJobs(jobs,selection,searchStage(base,.89,.96,'Testing alternative teams'),ports);
      const funded=challengers.map((row,index)=>{
        const plan=responses[index]?.plan;
        return plan?.saves?{...row,...plan.after,plan}:row;
      });
      const improved=await improveUnits(current,funded,searchStage(base,.96,.99,'Checking final teams'));
      include(improved);
    }
    // Final trades and growth trials can change the winning layout after
    // the first GPU swap pass. Test neighboring teams on that actual winner,
    // then independently fund the most promising alternatives.
    if(gpuSearch&&current.boardOpt&&ranked[0]?.plan&&!hasBoardBonusTargets(current.boardOpt)&&
      (current.options.focusCardIds?.length??0)<5){
      const seeds=ranked.slice(0,3);
      const {neighbors}=await gpuSearch.rankFundedTeams(current,seeds,ranked.slice(0,10),true);
      const trials=neighbors.filter(({after})=>after.value>=ranked[0].displayUnitScore*.98).slice(0,3);
      if(trials.length){
        const jobs=trials.map(({after})=>fixedBoardJob(current,after,false));
        const plans=await runJobs(jobs,selection,()=>{},ports);
        const rows=trials.flatMap(({after,index},i)=>{
          const seed=seeds[index].plan,plan=plans[i].plan;
          const result=plan?.saves?[{...plan.after,plan}]:[];
          if(seed&&after.value>(plan?.after.value??0)){
            result.push({...after,plan:{...seed,scoreAnchor:undefined,after,leaderChar:after.leaderChar,outfitId:after.outfitId}});
          }
          return result;
        });
        if(rows.length)include(await improveUnits(current,rows,()=>{}));
      }
    }
    let result={results:ranked};
    if(next){
      progress(0,1,upgradeStart,'Finding Unit Score upgrades');
      const currentUnitTeams=ranked.slice(0,5).map(({order,outfitId,displayUnitScore})=>({order,outfitId,displayUnitScore}));
      const upgrades={...payload,currentUnitTeams,currentUnitPlan:ranked[0]?.plan};
      const planner=gpuSearch??await cpuPlanner(jobData,'unitScore');
      result=await planner.solveNext(upgrades,async()=>ranked,
        (label,part)=>progress(0,1,upgradeStart+(.95-upgradeStart)*part,label),
        (jobs,report)=>runJobs(jobs.map(payload=>({operation:'_hd_plan',payload})),selection,report,ports));
      result={...result,results:payload.boardOpt?await improveUnits(payload,result.results,searchStage(progress,.95,.99,'Checking final upgrades')):
        finalizeUnitScoreOrders(jobData,payload,result.results)};
    }
    const rows=result.results.map(team=>({...team,score:undefined,maxScore:undefined,unitScore:undefined}));
    return {results:teamsForUi(data,rows,payload,undefined,options.topN),baseline:result.baseline};
  });
}

async function searchUnitScoreRows(data,payload,selection,progress,ports,priority,reward) {
  const query={...payload,boardOpt:null,limits:{...payload.limits,jointBoards:false},
    account:{...payload.account,boards:boardPlanningBaseline(payload.account.boards,payload.boardOpt)},
    options:{...payload.options,topN:Math.max(24,payload.options.topN*2)}};
  const gpuSearch=gpuSearches.get(selection);
  // Quick mode may revisit the baseline after screening. Resetting or
  // protecting Boards can give that pass different starting inputs.
  const baselineKey=priority&&!reward&&!gpuSearch?JSON.stringify(query):null;
  const shared=priority&&priority.catalog===data&&(reward||baselineKey===priority.baselineKey)?priority.seeds:null;
  const initial=shared?0:gpuSearch ? .58 : .91;
  const checks=initial+(1-initial)/2;
  const responses=shared?[]:await solveShards(query,selection,searchStage(progress,0,initial,'Finding Unit Score teams'),ports);
  let proposals=[];
  if(!gpuSearch){
    if(shared)proposals=reward?priorityUnitSeeds(data,query,shared,reward):shared;
    else if(priority){
      proposals=collectPrioritySeeds(responses);
      if(!reward)Object.assign(priority,{catalog:data,baselineKey,seeds:proposals});
    }else proposals=mergeReferenceResults(responses,query.options).results;
  }
  const memo=priority?.scores;
  const current=gpuSearch?(await gpuSearch.rankResults(query,responses[0]?.results??[])).sort(compareUnitScore):
    searchUnitScore(data,payload,proposals,{memo,progress:searchStage(progress,initial,checks,'Checking lineups')});
  if(!current.length||!payload.boardOpt?.branches.includes('blue')||
    query.options.focusCardIds?.length===5&&query.options.leaderMode==='fixed')return {current};
  const context=unitScoreContext(data,query);
  const pool=data.cards.filter(card=>query.account.owned[card.id]?.owned&&isTeamCardEligible(card,query.options));
  const projected=projectedActiveBoards(data,payload,context,pool);
  if(!projected||!pool.some(c=>projected.board.get(c.characterId)!==context.board.get(c.characterId)))return {current};
  progress(0,1,checks,'Checking Board potential');
  const alternatives=gpuSearch?await gpuSearch.screenUnitGrowth(query,projected):
    searchUnitScore(data,payload,proposals,{memo,screeningContext:projected,progress:searchStage(progress,checks,1,'Checking Board potential')});
  const cards=new Map(pool.map(c=>[c.id,c])),known=new Set(current.map(gpuTeamKey));
  // A lineup that qualified on both today's Boards and the growth forecast
  // can still lose its full planning slot after the short purchase pass.
  // Carry the forecast rank into that pass without changing actual scores.
  if(gpuSearch){
    const growth=new Map(alternatives.map((row,i)=>[gpuTeamKey(row),i]));
    for(const row of current)row.growthRank=growth.get(gpuTeamKey(row));
  }
  const extra=[];
  for(const row of alternatives){
    const key=gpuTeamKey(row);
    if(known.has(key))continue;
    known.add(key);
    const candidate=evaluateUnitScore(context,row.order.map(id=>cards.get(id)),row.outfitId,row.leaderChar);
    extra.push({...candidate,value:candidate.displayUnitScore});
    if(extra.length===4)break;
  }
  return {current,extra};
}
const gpuTeamKey=row=>row.outfitId+'|'+row.order.slice().sort().join('|');

async function planGpuFrontier(payload,rows,selection,progress,ports,fullCount,liteOnly){
  const gpu=gpuSearches.get(selection),{options,boardOpt}=payload;
  const compareGpuPlans=(a,b)=>options.ratingSearch?compareBoardPlans(b,a,options,boardOpt):
    a&&b?compareObjectives(b.after,a.after,0,0)||compareEffort(b,a,boardOpt):Number(!!a)-Number(!!b);
  const jobs=(entries,lite)=>entries.map(({row,seed,donors,quality})=>({
    operation:'_hd_plan',payload:{...payload,options:{...options,leaderMode:'fixed'},
      team:row.order,leaderChar:row.leaderChar,outfitId:row.outfitId,
      boardOpt:{...boardOpt,litePlan:lite},...(seed&&{seedBoards:seed.saves,donorLayouts:donors,
        generalist:true,expandPaths:!seed.orderExhaustive,qualityRefine:quality})},
  }));
  const run=(entries,lite,report=progress)=>runJobs(jobs(entries,lite),selection,report,ports);
  const keep=hasGpuBoardBonusTargets(boardOpt.keep?.targets??{});
  const candidates=rows.map((row,index)=>({row,index}));
  if(liteOnly||keep)return (await run(candidates,liteOnly)).map(result=>result.plan??null);
  const lite=await run(candidates,true,searchStage(progress,0,.31));
  const plans=lite.map(result=>result.plan??null);
  const ranked=candidates.slice().sort((a,b)=>compareGpuPlans(plans[b.index],plans[a.index])||
    (b.row.potential??b.row.value)-(a.row.potential??a.row.value));
  const count=Math.min(ranked.length,fullCount??Math.max(6,options.topN));
  const deep=selection.objective!=='holomemLb'||options.lbCharts?.length;
  let finished=0;
  const funded=[],attempted=new Set(),attemptedSeeds=new WeakMap(),outfits=new Set();
  async function complete(entries){
    for(const {row,seed} of entries){
      const key=gpuTeamKey(row);
      if(!seed)attempted.add(key);
      else{
        if(!attemptedSeeds.has(seed))attemptedSeeds.set(seed,new Set());
        attemptedSeeds.get(seed).add(key);
      }
    }
    const expected=count+(deep?3:0);
    const scale=n=>.31+.69*Math.min(1,n/expected);
    const results=await run(entries,false,searchStage(progress,scale(finished),scale(finished+entries.length)));
    finished+=entries.length;
    for(const [i,{plan}] of results.entries()){
      if(!plan)continue;
      const {index}=entries[i];
      funded.push({...plan.after,index,plan});
      if(compareGpuPlans(plan,plans[index])>=0)plans[index]=plan;
    }
    funded.sort((a,b)=>compareGpuPlans(b.plan,a.plan));
  }
  const initial=ranked.slice(0,Math.min(count,Math.max(3,count-2)));
  for(const {row} of initial)outfits.add(row.outfitId);
  const distinct=ranked.find(({row,index})=>!outfits.has(row.outfitId)&&plans[index]&&
    plans[index].after.value>=(plans[initial[0]?.index]?.after.value??Infinity)*.96);
  if(distinct&&initial.length>2)initial[initial.length-1]=distinct;
  await complete(initial);
  if(!funded.length){
    await complete(ranked.filter(({row})=>!attempted.has(gpuTeamKey(row))).slice(0,count-initial.length));
    return plans;
  }
  // Every funded state can propose a different lineup or outfit. A new
  // finalist inherits the same shared-budget layout and can trade it again.
  let remaining=count-initial.length;
  if(remaining>1&&boardOpt.maxResets!==0){
    const eligible=ranked.filter(({index})=>lite[index]?.plan&&lite[index].plan.after.value>=funded[0].value*.94);
    const candidate=eligible.find(({row})=>!attempted.has(gpuTeamKey(row)))??eligible[0];
    if(candidate){
      const seed=lite[candidate.index].plan;
      await complete([{...candidate,row:seed.after,seed,donors:funded.slice(0,2).map(({plan})=>plan.saves)}]);
      remaining--;
    }
  }
  const indices=new Map(candidates.map(({row,index})=>[gpuTeamKey(row),index]));
  while(remaining>0){
    const unique=new Map();
    for(const row of funded){
      const key=gpuTeamKey(row);
      if(!unique.has(key))unique.set(key,row);
      if(unique.size===3)break;
    }
    const frontier=[...unique.values()];
    const {neighbors}=await gpu.rankFundedTeams(payload,frontier,ranked.slice(0,16).map(({row})=>row));
    const best=neighbors.find(({after,index})=>
      !attemptedSeeds.get(frontier[index].plan)?.has(gpuTeamKey(after))&&after.value>=frontier[index].value*.985);
    const nextKey=best&&gpuTeamKey(best.after);
    const next=ranked.find(({row})=>!attempted.has(gpuTeamKey(row))&&gpuTeamKey(row)!==nextKey);
    const wave=[];
    if(best){
      const {plan:seed,index}=frontier[best.index];
      wave.push({row:best.after,index:indices.get(nextKey)??index,seed,
        donors:frontier.filter(row=>row.plan!==seed).map(row=>row.plan.saves)});
    }
    if(next&&wave.length<remaining)wave.push(next);
    if(!wave.length)break;
    await complete(wave);
    remaining-=wave.length;
  }
  if(deep){
    const frontier=funded.slice(0,3);
    const {best,alternate,neighbors}=await gpu.rankFundedTeams(payload,frontier,ranked.slice(0,16).map(({row})=>row),true);
    const leader=frontier[0];
    const finalists=[{row:leader,index:leader.index,seed:leader.plan,quality:true}];
    const rival=[best,...neighbors].find(candidate=>candidate&&candidate.after.value>=leader.value*.97&&
      gpuTeamKey(candidate.after)!==gpuTeamKey(leader));
    for(const pick of [rival,alternate].filter(Boolean)){
      const {plan:seed,index}=frontier[pick.index];
      if(gpuTeamKey(pick.after)===gpuTeamKey(leader)&&seed===leader.plan)continue;
      finalists.push({row:pick.after,index:indices.get(gpuTeamKey(pick.after))??index,seed,quality:true});
    }
    const finalJobs=finalists.map(entry=>({...entry,
      donors:frontier.filter(row=>row.plan!==entry.seed).map(row=>row.plan.saves)}));
    // A borrowed layout can favor the original members. Give the leading
    // Unit Score swaps an independent start if they only saw donated Boards.
    if(selection.objective==='unitScore'){
      const fresh=new Set(attempted);
      const growth=candidates.filter(({row})=>row.growthRank<4).sort((a,b)=>a.row.growthRank-b.row.growthRank);
      for(const {row,index} of [...finalists.slice(0,2),...growth]){
        const key=gpuTeamKey(row);
        if(fresh.has(key))continue;
        fresh.add(key);
        finalJobs.push({row,index});
        if(fresh.size===attempted.size+3)break;
      }
    }
    await complete(finalJobs);
  }
  return plans;
}

async function planReferenceRows(payload,rows,selection,onProgress,ports,fullCount,liteOnly=false) {
  if(!rows.length)return [];
  const progress=(done,total,fraction)=>onProgress(done,total,fraction,'Planning Boards');
  if(gpuSearches.has(selection))
    return planGpuFrontier(payload,rows,selection,progress,ports,fullCount,liteOnly);
  const {options,account,boardOpt}=payload;
  const jobs=(indices,lite)=>indices.map(index=>fixedBoardJob(payload,rows[index],lite));
  const regularJobs=(indices,lite)=>hasBoardProtection(boardOpt)?jobs(indices,lite):indices.map(index=>({
    operation:'_hd_plan',payload:{account,options,team:rows[index].order,leaderChar:rows[index].leaderChar,
      outfitId:options.leaderMode==='fixed'?options.outfitId:null,boardOpt:{...boardOpt,litePlan:lite}},
  }));
  const indices=rows.map((_,index)=>index);
  if(!liteOnly&&hasBoardBonusTargets(boardOpt))
    return (await runJobs(regularJobs(indices,false),selection,progress,ports)).map(response=>response.plan??null);
  const lite=await runJobs(regularJobs(indices,true),selection,liteOnly?progress:searchStage(progress,0,.55),ports);
  const plans=lite.map(response=>response.plan??null);
  if(liteOnly)return plans;
  const refine=indices.filter(index=>plans[index]).sort((a,b)=>compareBoardPlans(plans[a],plans[b],options,boardOpt))
    .slice(0,fullCount??Math.max(12,options.topN));
  const full=await runJobs(regularJobs(refine,false),selection,searchStage(progress,.55,1),ports);
  refine.forEach((index,position)=>{
    if(full[position]?.plan&&compareBoardPlans(full[position].plan,plans[index],options,boardOpt)<=0)plans[index]=full[position].plan;
  });
  return plans;
}

const isPermil=value=>Number.isSafeInteger(value)&&value>=0;
const isRecord=value=>value&&typeof value==='object'&&!Array.isArray(value);

async function reviewedEventScoring(data,payload,input,cards,selection) {
  const {options,account}=payload;
  if(!options.eventBonus&&!options.eventPoints)return null;
  const rules=data.eventBonus?.songs;
  if(!isRecord(rules))throw new MobileCoverageError('Event song rules are unavailable.');
  const entries=Object.hasOwn(rules,options.songId)?rules[options.songId]:[];
  if(!Array.isArray(entries)||entries.some(rule=>!isRecord(rule)||!isPermil(rule.permil)||
    Object.keys(rule).some(key=>!['permil','cardId'].includes(key))||
    (Object.hasOwn(rule,'cardId')&&(typeof rule.cardId!=='string'||!rule.cardId))))
    throw new MobileCoverageError('This event song bonus is outside reviewed coverage.');
  const chapter=data.epBonus;
  let seconds;
  if(options.eventPoints){
    const selected=input.priorityEvent?.chapter??(await loadEvents()).find(row=>row.id===selection.eventId)
      ?.epBonus?.chapters.find(row=>row.number===selection.eventChapter);
    const chapterFields=['number','characterId','startTime','endTime','members','holomems','blooms'];
    const permils=values=>isRecord(values)&&Object.values(values).every(isPermil);
    if(!selected||Object.keys(selected).some(key=>!chapterFields.includes(key))||
      !chapter||!permils(chapter.members)||!permils(chapter.holomems)||!isRecord(chapter.blooms)||
      Object.values(chapter.blooms).some(values=>!Array.isArray(values)||!values.length||!values.every(isPermil)))
      throw new MobileCoverageError('This chapter bonus is outside reviewed coverage.');
    seconds=input.priorityEvent?.seconds??await eventSongSeconds(data,options);
    if(!Number.isFinite(seconds)||seconds<=0)throw new MobileCoverageError('The event song length is unavailable.');
  }
  return {
    score(row,modeled,upgradedEntries){
      const eventSongBonus=referenceEventSongBonus(entries,row.order);
      if(row.breakdown?.eventBonus!==eventSongBonus)throw new MobileCoverageError('The event song bonus could not be verified.');
      const score={...modeled,eventSongBonus};
      for(const key of ['low','high','average','maximum'])score[key]=applyEventSongBonus(score[key],eventSongBonus);
      if(!options.eventPoints)return score;
      const lineup=row.order.map(id=>cards.get(id));
      const eventCardBonuses=referenceEventCardBonuses(chapter,lineup,id=>(upgradedEntries?.[id]??account.owned[id])?.bloom);
      const epPermil=eventCardBonuses.reduce((total,bonus)=>total+bonus,0);
      if(row.epPermil!==epPermil)throw new MobileCoverageError('The event chapter bonus could not be verified.');
      const raw={epPermil,score:referenceEventPointBase(score.average,epPermil),maxScore:referenceEventPointBase(score.maximum,epPermil)};
      return {...score,eventPoints:{...referenceEventPoints(raw,seconds,input.liveBoost,input.holoPassport),epPermil,eventCardBonuses}};
    },
    rankScore:options.eventPoints?score=>options.sortBy==='max'?score.eventPoints.rawMaxScore:score.eventPoints.rawScore:undefined,
  };
}

async function reviewedEngine(data,payload,input,charts,missingMessage) {
  let engine;
  try {
    const {prepareReviewedOptimizer}=await import('./reviewed-optimizer');
    engine=await prepareReviewedOptimizer(payload,input.memoryBonusPermil,charts,source?.mobile,data.cards,
      source?.gameCatalog?.connectCards,data.connects);
  } catch(error) {
    throw new MobileCoverageError(error.message);
  }
  if(!engine)throw new MobileCoverageError(missingMessage);
  const range=priorityRanges.get(payload.account.owned);
  if(range){
    if(range.seed&&!engine.seedRange(range.seed))engine.mergeRangeScores(range.seed);
    range.snapshot=()=>engine.snapshotRange?.();
  }
  return engine;
}

function steamCoverageMessage(error){
  const message=error.message??String(error);
  const matches=[...message.matchAll(/static-modifier-composition:([^:; ]+):([A-Z_]+)/g)];
  if(matches.length){
    const comparison=error.activationComparison??error.cause?.activationComparison;
    const missing=matches.map(([,id,type])=>{
      const label=type.includes('PROBABILITY')?'activation rate':type.includes('COOL_TIME')?'cooldown reduction':'score support';
      const slot=comparison?.rows.findIndex(row=>row.id===id)??-1;
      return (slot>=0?'slot '+(slot+1):id)+' ('+label+')';
    });
    return 'Steam supplies one combined modifier per card. This setup lacks a confirmed value for '+[...new Set(missing)].join(', ')+'.';
  }
  return message.replaceAll('reviewed Mobile','reviewed Steam').replaceAll('Mobile score','Steam score');
}

function steamCoverageError(error){
  const detail=error.activationComparison??error.cause?.activationComparison;
  return Object.assign(Error(steamCoverageMessage(error)),{activationComparison:detail});
}

// A trial can make a previously fractional Connect bonus integral. Its
// original-roster replay still has to pass the same coverage checks.
function checkedReplay(replay,trial){
  try{return replay(trial);}
  catch(error){
    if(!missingSteamCoverage(error))throw error;
    throw new MobileCoverageError(error.message,{cause:error});
  }
}
function updateUpgradeBaseline(response,control,field){
  for(const team of response.results){
    const replay=checkedReplay(control,{team});
    if(Number.isFinite(replay?.[field]))response.baseline=Math.max(response.baseline,replay[field]);
  }
  if(field==='displayUnitScore')response.results=response.results.filter(row=>row.displayUnitScore>response.baseline);
}
const pcEstimateNotice='PC estimate used because verified scoring is incomplete for this setup.';

// Only describe the final lineup. A proposal from a previous pass says
// nothing about which bonuses are present in the displayed result.
function modifierNotes(...scores){
  const effects=new Set(scores.flatMap(score=>score?.estimatedModifiers??[]));
  const notes=effects.delete('Board song bonus')?['Singer bonus projected from Board effects. Server rounding may differ.']:[];
  if(effects.size)notes.push('Estimated by adding permanent bonuses for '+[...effects].join(', ')+'.');
  return notes;
}

function mobileCoverageMessage(error){
  const reasons=(error.message??String(error)).split('; ');
  const effects=new Set();
  const other=reasons.filter(reason=>{
    if(!reason.startsWith('static-modifier-composition:'))return true;
    effects.add(reason.includes('PROBABILITY')?'activation rate':reason.includes('COOL_TIME')?'cooldown':'score support');
    return false;
  }).map(reason=>reason==='server-board-song-bonus-composition'?
    'Mobile receives the lineup’s song-specific Board bonus from the server. Its exact value is unverified for this setup.':reason);
  if(effects.size)other.unshift('Mobile has no confirmed rule for the combined '+[...effects].join(' and ')+' bonuses in this setup.');
  return [...new Set(other.map(reason=>/^board:[\w:-]+(?: board:[\w:-]+)*$/.test(reason)
    ? 'Some Board effects use reference estimates.' : reason))].join(' ');
}

function fixedBoardJob({account,options,boardOpt},team,litePlan) {
  return {
    operation:'_hd_plan',payload:{account,options:{...options,leaderMode:'fixed',outfitId:team.outfitId,leaderChar:team.leaderChar},
      team:team.order,leaderChar:team.leaderChar,outfitId:team.outfitId,boardOpt:{...boardOpt,litePlan}},
  };
}

async function replanChartNeighbors(data,payload,rows,selection,ports,progress=()=>{}){
  const {options,boardOpt,account}=payload;
  if(!rows.length||!boardOpt?.branches?.length||options.goal==='next'||options.scoringMode!=='chart'||
    options.lbCharts?.length)return [];
  const trials=chartNeighbors(data,payload,rows[0],rows);
  if(!trials.length)return [];
  const gpu=gpuSearches.get(selection);
  let ranked;
  if(gpu){
    ranked=await gpu.rankResults(payload,trials);
  }else{
    const cards=new Map(data.cards.map(c=>[c.id,c]));
    const context=createReferenceScoreContext(data,account.owned,boardPlanningBaseline(account.boards,boardOpt),
      account.ranks,options,account.dreamRank);
    ranked=trials.map(row=>evaluateReferenceTeam(context,row.order.map(id=>cards.get(id)),row.outfitId,row.leaderChar));
  }
  const picks=distinctChartNeighbors(ranked,rows,options);
  if(!picks.length)return [];
  // Explicitly restrict the fixed job to the trial team. Otherwise one
  // unrelated newer skill in the roster changes the CPU planning algorithm.
  const plans=await runJobs(picks.map(row=>fixedBoardJob({...payload,options:{...options,focusCardIds:row.order}},
    row,false)),selection,progress,ports);
  return plans.flatMap(({plan},index)=>plan?.saves?[{...picks[index],...plan.after,plan}]:[]);
}

// Keep a real reset-free competitor for a paid Rating finalist. Only the five
// finalist cards and their outfit are replanned, with the same stock and pins.
async function resetFreeRatingPlans(data,payload,rows,selection,ports){
  const paid=rows.filter(row=>row.plan?.resetCount>0);
  if(!paid.length||payload.boardOpt?.ignoreExisting||hasBoardBonusTargets(payload.boardOpt))return [];
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const jobs=paid.map(row=>{
    const owned=finalistRoster(payload,row,cards);
    const account=owned===payload.account.owned?payload.account:{...payload.account,owned};
    return fixedBoardJob({...payload,account,boardOpt:{...payload.boardOpt,maxResets:0}},row,false);
  });
  const responses=await runJobs(jobs,selection,()=>{},ports);
  return paid.flatMap((row,index)=>{
    const current={...row,plan:undefined,boards:undefined};
    const plan=responses[index].plan;
    return plan?.resetCount===0?[current,{...row,...plan.after,plan}]:[current];
  });
}

function mobileBoardPlans(payload,selection,progress,ports,parallel=false) {
  return (teams,litePlan)=>{
    const end=litePlan?(parallel ? .31 : .36):(parallel ? .59 : .65);
    return runJobs(teams.map(team=>fixedBoardJob(payload,team,litePlan)),selection,
      searchStage(progress,litePlan ? .19 : .36,end,payload.options.pc?'Planning Boards for PC':'Planning Boards for Mobile'),ports);
  };
}

function mobileRoster(data,account,context,options) {
  return data.cards.filter(card=>account.owned[card.id]?.owned&&isTeamCardEligible(card,options))
    .map(card=>({id:card.id,power:Object.values(context.stats.get(card.id)).reduce((sum,value)=>sum+value,0)}))
    .sort((a,b)=>b.power-a.power).map(card=>card.id);
}

function nextScenarioKey(row) {
  return nextPulls(row).map(({id,new:acquired,copies,level,bloom})=>JSON.stringify([id,acquired,copies,level,bloom]))
    .sort().join('|');
}

function mobileSearchRows(data,payload,cards,baseAccount) {
  const {options}=payload;
  const next=options.goal==='next';
  const context=createReferenceScoreContext(data,baseAccount.owned,baseAccount.boards,baseAccount.ranks,options,baseAccount.dreamRank);
  // Consecutive slot permutations share the same roster and funded layout.
  let last;
  const evaluate=(row,plan,chartOptions=options)=>{
    const activePlan=plan??row.plan;
    const boards=activePlan?.saves??row.boards??baseAccount.boards;
    const ranks=activePlan?.ranks??baseAccount.ranks;
    let scores=context;
    if(next||boards!==baseAccount.boards||ranks!==baseAccount.ranks||chartOptions!==options){
      const upgrade=next?nextScenarioKey(row):null;
      if(!last||last.boards!==boards||last.ranks!==ranks||last.options!==chartOptions||last.upgrade!==upgrade){
        last={boards,ranks,options:chartOptions,upgrade,scores:createFinalistContext(data,payload,row,cards,chartOptions,boards,ranks)};
      }
      scores=last.scores;
    }
    return evaluateReferenceTeam(scores,row.order.map(id=>cards.get(id)),row.outfitId,row.leaderChar);
  };
  return {evaluate,roster:next?[]:mobileRoster(data,baseAccount,context,options),
    outfits:next?[]:eligibleTeamOutfits(data,{account:baseAccount,options}),scenarioKey:next?nextScenarioKey:undefined};
}

const rangeResources=async()=> (await import('./team-optimizer-resources')).loadOptimizerResources(source?.mobile);

async function requireChallengeStage(id,resources){
  const stage=(await loadChallengeStages(resources)).find(row=>row.id===id);
  if(!stage)throw Error('Choose an available Challenge Live stage.');
  return stage;
}

async function challengeSongJob(data,payload,songId,difficulties,useGpu,onProgress){
  const solver=useGpu?await (await import('./gpu-team-optimizer')).createGpuTeamOptimizer(data,'challengeLive'):
    await cpuPlanner(data,'challengeLive');
  try{
    return await searchChallengeSong(data,payload,songId,difficulties,await rangeResources(),solver,onProgress,useGpu);
  }finally{if(useGpu)solver.close();}
}

async function runChallengeSearch(data,payload,input,selection,ports,progress){
  if(payload.options.pc||!['best','holomem'].includes(payload.options.goal))throw Error('Challenge Live requires a Mobile lineup search.');
  const resources=await rangeResources(),stage=await requireChallengeStage(input.challengeStageId,resources);
  const choices=challengeChartChoices(data,stage,input.challengeDifficulties,resources);
  if(!choices.length)throw Error('Choose at least one playable Challenge Live difficulty.');
  const query={...payload,options:{...payload.options,challengeStage:stage,eventPoints:false,eventBonus:false}};
  const groups=stage.songIds.map(songId=>({songId,difficulties:choices.filter(row=>row.songId===songId).map(row=>row.difficulty)}))
    .filter(group=>group.difficulties.length);
  const responses=new Array(groups.length),completed=new Array(groups.length).fill(0);
  const useGpu=Boolean(input.useGpu);
  let next=0;
  const phase='Comparing Challenge Live songs';
  progress(0,choices.length,0,phase);
  async function lane(port){
    while(next<groups.length){
      const i=next++,job=groups[i];
      const update=fraction=>{
        completed[i]=fraction*job.difficulties.length;
        const done=completed.reduce((sum,n)=>sum+n,0);
        progress(Math.round(done),choices.length,done/choices.length,phase);
      };
      responses[i]=port?await sendJob(port,{type:'challenge-song',payload:query,selection,useGpu,...job},update):
        await challengeSongJob(data,query,job.songId,job.difficulties,useGpu,(done,total)=>update(done/total));
      update(1);
    }
  }
  notify('search-backend',{backend:useGpu?'gpu':'cpu'});
  // A CPU lane can occupy its thread continuously for an entire song. If
  // there are enough workers, leave the coordinator free to receive progress
  // from all songs rather than draining their messages only at the end.
  const coordinatorPlays=useGpu||ports.length<groups.length;
  const lanes=ports.slice(0,groups.length-Number(coordinatorPlays)).map(lane);
  if(coordinatorPlays)lanes.push(lane(null));
  await Promise.all(lanes);
  const ranked=responses.flat().sort((a,b)=>compareSongResults(a.rows[0],b.rows[0],query.options));
  const songs=new Map();
  const challengeCharts=ranked.map(({songId,difficulty,rows})=>{
    // Keep every requested lineup for each song's winning difficulty.
    const bestDifficulty=!songs.has(songId);
    const teams=withDisplayUnitScores(data,query,teamsForUi(data,bestDifficulty?rows:rows.slice(0,1),query,[{songId,difficulty}]));
    const team=teams[0];
    if(bestDifficulty)songs.set(songId,{songId,difficulty,score:team.score,maxScore:team.maxScore,results:teams});
    return {songId,difficulty,score:team.score,maxScore:team.maxScore,bonusPermil:team.challengeBonusPermil,team};
  });
  const challengeSongs=[...songs.values()];
  return {results:challengeSongs[0].results,challengeSongs,challengeCharts,challengeStageId:stage.id,scoringModel:'challenge-mobile',
    compute:{backend:useGpu?'gpu':'cpu'},evaluated:choices.length};
}

// The proposal engines need not agree on intermediate skill rounding. Replay
// every finalist with one timeline before ranking, previewing or saving it.
function finalizeReferenceSetup(data,payload,seed,resources,trialContext){
  const {options,account}=payload;
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  // PC range estimates use the same aggregate scenarios as saved PC lineups.
  const charts=!options.pc&&options.scoringMode==='generic'?referenceRangeCharts(data,options):null;
  const context=(!priorityReplay&&trialContext)||createFinalistContext(data,payload,seed,cards);
  const lineup=seed.order.map(id=>cards.get(id));
  const replay=()=>{
    const evaluate=mobileChartEvaluator(context,charts,resources);
    let best;
    if(evaluate.orders){
      for(const trial of evaluate.orders([...finalistOrders(lineup)],seed.outfitId,seed.leaderChar)){
        if(!best||compareSongResults(trial,best,options)<0)best=trial;
      }
      return best;
    }
    for(const order of finalistOrders(lineup)){
      const trial=evaluate(order,seed.outfitId,seed.leaderChar);
      if(!best||compareSongResults(trial,best,options)<0)best=trial;
    }
    return best;
  };
  const best=charts&&priorityReplay?priorityReplay(context,resources,lineup,seed.outfitId,seed.leaderChar,replay):replay();
  const row={...seed,...best};
  const ordered=best.order.map(id=>cards.get(id));
  row.effectWarnings=referenceMobileEffectWarnings(context,ordered,seed.outfitId,seed.leaderChar);
  if(seed.plan){
    const baseline=createFinalistContext(data,payload,seed,cards,options,boardPlanningBaseline(account.boards,payload.boardOpt),account.ranks);
    const before=mobileChartEvaluator(baseline,charts,resources)(ordered,seed.outfitId,seed.leaderChar);
    row.plan={...seed.plan,orderExhaustive:true,before:{...seed.plan.before,...before},after:{...seed.plan.after,...best}};
  }
  return row;
}

// These final trades are independent. Restore the input order before the
// stable sort so worker completion order never breaks a tie.
async function finishBoardTask(data,{query,row,kind}){
  if(kind==='range-plans'){
    const primary=new Map(),reserve=new Map();
    refineBoardRows(data,query,[row],{rangeTrials:{primary,reserve}});
    return {primary:[...primary.values()],reserve:[...reserve.values()]};
  }
  let verify,resources;
  if(kind==='rating'){
    const cards=new Map(data.cards.map(c=>[c.id,c]));
    verify=(trial,ctx)=>finishRatingRow(data,query,cards,trial,ctx);
  }else if(kind==='chart'||kind==='range'||kind==='range-cost'){
    resources=kind==='chart'?null:await rangeResources();
    verify=(trial,ctx)=>finalizeReferenceSetup(data,query,trial,resources,ctx);
  }
  return refineBoardRows(data,query,[row],{verify,costOnly:kind==='range-cost',rangeResources:resources})[0];
}
// A large range can need several full 120-order replays for just one team.
// Use spare workers for the reserve layouts too when they fit in one batch.
// Apply them only if the primary trials lose on the real chart range.
async function verifyRangePlans(selection,ports,{query,rows},plans,report){
  const winners=rows.slice();
  const trials=field=>plans.flatMap((choices,index)=>choices[field].map(seed=>({seed,index})));
  const primary=trials('primary'),reserve=trials('reserve');
  const run=async(jobs,offset,weight)=>{
    let next=0,done=0;
    async function lane(port){
      while(next<jobs.length){
        const job=jobs[next++];
        job.result=await sendJob(port,{type:'range-finalist',selection,payload:query,seed:job.seed},()=>{});
        report?.(++done,jobs.length,offset+weight*done/jobs.length);
      }
    }
    await Promise.all(ports.slice(0,jobs.length).map(lane));
  };
  function select(jobs){
    for(const {index,result} of jobs)
      if(compareFinalBoards(result,winners[index],query)<0)winners[index]=result;
  }
  const together=primary.length+reserve.length<=ports.length;
  await run(together?primary.concat(reserve):primary,.2,together ? .65 : .52);
  select(primary);
  const fallback=reserve.filter(({index})=>winners[index]===rows[index]);
  if(!together)await run(fallback,.72,.13);
  // Match the serial path. A successful timing-safe trade ends the
  // reserve check before the original layout's additions are needed.
  for(const {index,result} of fallback)
    if(winners[index]===rows[index]&&compareFinalBoards(result,rows[index],query)<0)winners[index]=result;
  return winners.sort((a,b)=>compareFinalBoards(a,b,query));
}

async function finishBoardGroups(data,selection,ports,groups,kind,report){
  // Finite plans need the verified winner before rechecking donor refunds.
  const split=kind==='range'&&groups.length===1&&groups[0].query.boardOpt?.infiniteMaterials&&
    ports.length>=2*groups[0].rows.length&&referenceRangeCharts(data,groups[0].query.options).length>64;
  if(split)kind='range-plans';
  const tasks=groups.flatMap(({query,rows},group)=>rows.map((row,index)=>({query,row,kind,group,index})));
  const output=groups.map(()=>[]);
  const shared=kind==='rating'&&gpuSearches.get(selection)?.finishRating;
  let next=0,done=0;
  async function lane(port){
    while(next<tasks.length){
      const task=tasks[next++];
      const finish=()=>port?sendJob(port,{type:'finish-board',selection,task},()=>{}):finishBoardTask(data,task);
      const memo=priorityBoards.get(selection);
      const row=shared?await shared(task.query,task.row):
        memo&&kind==='unit'?await memo.finish(task.row,finish):
        memo&&kind==='range'?await memo.range('trades',task.query,task.row,finish):await finish();
      output[task.group][task.index]=row;
      report?.(++done,tasks.length,split ? .2*done/tasks.length : undefined);
    }
  }
  // A shared GPU search has no dedicated shard ports. Send independent
  // finalist checks through its bounded pool so one leader's trades cannot
  // stall the device requests of every other leader.
  const pool=shared?Array(tasks.length).fill(null):ports.slice(0,tasks.length);
  // Keep the coordinator free to report live progress on larger CPU pools.
  if(pool.length<=2&&pool.length<tasks.length)pool.push(null);
  await Promise.all(pool.map(lane));
  if(split){
    const {query}=groups[0];
    const rows=await verifyRangePlans(selection,ports,groups[0],output[0],report);
    return finishBoardGroups(data,selection,ports,[{query,rows}],'range-cost',(n,total)=>report?.(n,total,.85+.15*n/total));
  }
  return output.map((rows,i)=>rows.sort((a,b)=>compareFinalBoards(a,b,groups[i].query)));
}

async function finalizeReferenceOrders(data,payload,ranked,progress,ports,selection,perNote){
  const {options}=payload;
  const finalists=finalistSetups(ranked.slice().sort((a,b)=>compareSongResults(a,b,options)),Math.max(6,options.topN),
    options.goal==='next'?nextScenarioKey:undefined);
  // A priority sweep can score all finalists on its existing CPU helpers.
  // Avoid loading another entire chart pack on the coordinator.
  const helpersOnly=perNote&&ports.length>=3&&priorityBoards.has(selection)&&!gpuSearches.has(selection);
  const results=new Array(finalists.length),resources=perNote&&!helpersOnly?await rangeResources():null;
  let next=0,done=0;
  async function run(port){
    while(next<finalists.length){
      const i=next++,seed=finalists[i];
      const replay=()=>port?sendJob(port,{type:'range-finalist',selection,payload,seed},()=>{}):
        finalizeReferenceSetup(data,payload,seed,resources);
      const memo=perNote&&priorityBoards.get(selection);
      results[i]=memo?await memo.range('orders',payload,seed,replay):await replay();
      progress(++done,finalists.length,done/finalists.length,options.pc?'Checking PC slot orders':'Checking all 120 Mobile slot orders');
      if(!port&&perNote&&ports.length&&next<finalists.length)await new Promise(resolve=>setTimeout(resolve,0));
    }
  }
  const lanes=(perNote?ports:[]).slice(0,Math.max(0,finalists.length-Number(!helpersOnly))).map(run);
  if(!helpersOnly)lanes.push(run(null));
  await Promise.all(lanes);
  return mergeReferenceResults([{results}],options).results;
}

function mobileFinalists(payload,selection,ports,cards,evaluate){
  const gpu=gpuSearches.get(selection);
  if(!gpu)return;
  return async rows=>{
    const next=payload.options.goal==='next';
    if(!rows.length)return [];
    const groups=await Promise.all((next?rows.map(row=>[row]):[rows]).map(async seeds=>{
      const entries=next?mobileTeam(seeds[0],payload,cards).entries:null;
      const query=entries?{...payload,options:{...payload.options,cardPool:'owned',focusCardIds:payload.extras.nextDeck},
        account:{...payload.account,owned:{...payload.account.owned,...Object.fromEntries(Object.entries(entries)
          .map(([id,value])=>[id,{...value,owned:true}]))}}}:payload;
      const {best,alternate,neighbors}=await gpu.rankFundedTeams(query,seeds,seeds,true,entries?Object.keys(entries):[]);
      const distinct=new Set();
      const picks=[best,...neighbors];
      if(alternate)picks.splice(4,0,alternate);
      const variants=picks.flatMap(proposal=>{
        if(!proposal)return [];
        const {after,index}=proposal,seed=seeds[index];
        const key=index+'|'+gpuTeamKey(after);
        if(distinct.has(key))return [];
        distinct.add(key);
        const row={...seed,...after};
        if(seed.plan)row.plan={...seed.plan,after,outfitId:after.outfitId,leaderChar:after.leaderChar,
          before:evaluate({...row,plan:undefined,boards:undefined})};
        return [row];
      }).slice(0,alternate?5:4);
      if(!query.boardOpt)return {variants,jobs:[]};
      const teams=[seeds[0],...variants.filter(row=>gpuTeamKey(row)!==gpuTeamKey(seeds[0])).slice(0,1)];
      const jobs=teams.map(row=>{
        const job=fixedBoardJob(query,row,false);
        if(row.plan)Object.assign(job.payload,{seedBoards:row.plan.saves,generalist:true,qualityRefine:true});
        return job;
      });
      return {variants,teams,jobs};
    }));
    // Share the entire helper pool across the distinct purchase scenarios.
    // Preserve the scenario and original ordering of every returned plan.
    const jobs=groups.flatMap(group=>group.jobs);
    const planned=jobs.length?await runJobs(jobs,selection,()=>{},ports):[];
    let index=0;
    return groups.flatMap(({variants,teams})=>[...variants,...(teams??[]).flatMap(team=>{
      const plan=planned[index++].plan;
      return plan?[{...team,...plan.after,plan}]:[];
    })]);
  };
}

async function prepareMobileRating(data,payload,input,charts,selection,ports) {
  const {boardOpt}=payload;
  const account={...payload.account,boards:boardPlanningBaseline(payload.account.boards,boardOpt)};
  if(unresolvedBoardEntries(data,account.boards))throw new MobileCoverageError('Some Board entries are unavailable.');
  const engine=await reviewedEngine(data,{...payload,account,options:{...payload.options,scoringMode:'chart'}},
    input,charts,'Some eligible Holomem Rating charts are outside the reviewed Mobile chart pack.');
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const covered=fn=>(...args)=>{
    try{return fn(...args);}
    catch(error){throw new MobileCoverageError(error.message,{cause:error});}
  };
  const score=covered((row,keys,averageOnly)=>engine.scoreCharts(mobileTeam(row,payload,cards),keys,averageOnly));
  const orders=covered((seed,keys)=>covered(engine.orderScorer(mobileTeam(seed,payload,cards),keys)));
  return {
    engine,score,orders,team:row=>mobileTeam(row,payload,cards),
    async search(query,progress,keys,{optimize,summarize,compareScores}){
      const {options}=query;
      const next=options.goal==='next';
      const issue=!next&&engine.startingBoardIssue(keys,options.leaderChar);
      if(issue)throw new MobileCoverageError(issue);
      const seed={...query,reviewedFinals:true,account:next?query.account:account,boardOpt:next?query.boardOpt:null,limits:{...query.limits,jointBoards:false},
        options:{...options,topN:Math.max(12,options.topN*2)}};
      const boundary=next ? .78 : optimize ? .32 : .57;
      const responses=await solveShards(seed,selection,searchStage(progress,0,boundary),ports);
      progress=searchStage(progress,boundary,1);
      const gpuSearch=gpuSearches.get(selection);
      if(gpuSearch)responses[0].results=await gpuSearch.rankResults(seed,responses[0].results??[]);
      const {evaluate,roster,outfits,scenarioKey}=mobileSearchRows(data,query,cards,account);
      const summarizeScores=scores=>summarize?summarize(scores):{...scores[0],chartKey:keys[0]};
      const result=await searchReviewedMobile(responses,{
        options,roster,outfits,chartCount:keys.length,memberOf:id=>cards.get(id)?.characterId,progress,scenarioKey,
        boardOpt:query.boardOpt,rankFinal:rows=>orderByBoardCost(rows,query,data,true),
        planRows:optimize&&!next?mobileBoardPlans(query,selection,progress,ports):null,
        replanNeighbors:rows=>replanChartNeighbors(data,query,rows,selection,ports),
        deepen:mobileFinalists({...query,boardOpt:optimize||next?query.boardOpt:null},selection,ports,cards,evaluate),
        keepBoardBonuses:hasBoardBonusTargets(query.boardOpt),compareScores,
        resetFreePlans:optimize?rows=>resetFreeRatingPlans(data,query,rows,selection,ports):undefined,
        score:row=>summarizeScores(score(row,keys)),
        scoreOrders:seed=>{
          const scoreOrder=orders(seed,keys);
          return row=>summarizeScores(scoreOrder(row.order));
        },
        buildRow:evaluate,
      });
      return (result?.rows??[]).map(row=>{
        if(summarize){
          const {chartKey}=row.reviewedScore;
          const split=chartKey.lastIndexOf('_');
          const strongest={...options,songId:chartKey.slice(0,split),difficulty:chartKey.slice(split+1)};
          const best=evaluate(row,row.plan,strongest);
          row={...row,...best,...(row.plan?{plan:{...row.plan,after:{...row.plan.after,...best}}}:{})};
        }
        return boardOpt?.ignoreExisting&&!row.boards?{...row,boards:account.boards}:row;
      });
    },
  };
}

function reviewedOrders(engine,payload,cards,event){
  return (seed,orders)=>{
    const team=mobileTeam(seed,payload,cards);
    const scores=engine.scoreOrders(team,orders);
    return row=>{
      const modeled=scores.get(row.order);
      return event?event.score(row,modeled,team.entries):modeled;
    };
  };
}

function reviewedSweep(run){
  try{return run();}
  catch(error){throw new MobileCoverageError(error.message,{cause:error});}
}

// Keep one engine per participating worker for the full sweep and the
// subsequent Board cost checks. Never ask a helper to select the model:
// if it cannot load this exact release, use the coordinator's verified one.
async function reviewedRangeTask({setup,orders,team,teams,query,row}){
  if(setup){
    shardReview=null;
    const resources=await rangeResources().catch(()=>null);
    if(!resources||resources.releaseId!==setup.releaseId)return null;
    const {payload,charts,memoryBonusPermil}=setup;
    const engine=await reviewedEngine(shardCatalog,payload,{memoryBonusPermil},charts,'Incomplete Mobile chart range.')
      .catch(error=>{if(error instanceof MobileCoverageError)return null;throw error;});
    if(!engine)return null;
    if(setup.seed)engine.seedRange(setup.seed);
    shardReview={engine,cards:new Map(shardCatalog.cards.map(card=>[card.id,card]))};
  }
  if(!shardReview)return null;
  const {engine,cards}=shardReview;
  if(orders){
    const scores=reviewedSweep(()=>engine.scoreOrders(team,orders));
    return orders.map(order=>scores.get(order));
  }
  if(teams)return reviewedSweep(()=>teams.map(team=>engine.score(team)));
  return engine.withRangeScores(()=>
    refineBoardRows(shardCatalog,query,[row],{verify:reviewBoardLayout(query,cards,engine)})[0]);
}

async function reviewedRangePool(ports,payload,memoryBonusPermil,charts,data,cards,engine){
  const setup={payload,charts,memoryBonusPermil,releaseId:(await rangeResources()).releaseId,
    seed:engine.snapshotRange(true)};
  const ready=new Set(),unavailable=new Set();
  // Never send the score breakdown, change ledger or full plan histories.
  // The two candidate orders for one funded layout share the same saves
  // and ranks in a single structured clone.
  function compact({order,leaderChar,outfitId,lineup,entries,powerUpOverride,boards,plan}){
    return {order,leaderChar,outfitId,lineup,entries,powerUpOverride,
      boards:plan?.saves?undefined:boards,plan:plan&&{saves:plan.saves,ranks:plan.ranks}};
  }
  async function remote(port,job){
    if(!port||unavailable.has(port))return null;
    const result=await sendJob(port,{type:'reviewed-range',setup:ready.has(port)?undefined:setup,...job},()=>{});
    if(result==null)unavailable.add(port);
    else ready.add(port);
    return result;
  }
  return {
    teams:query=>async(seeds,report)=>{
      const batches=[];
      for(const seed of seeds){
        const last=batches.at(-1);
        if(seed.plan?.saves&&last?.length===1&&last[0].plan===seed.plan)last.push(seed);
        else batches.push([seed]);
      }
      const totals=await mapRangeJobs(ports,batches,async(batch,port)=>{
        const teams=batch.map(seed=>mobileTeam(seed,query,cards));
        const cached=teams.map(team=>port&&reviewedSweep(()=>engine.getCachedScore(team)));
        const pending=teams.filter((_,i)=>!cached[i]);
        const fresh=pending.length&&await remote(port,{teams:pending.map(compact)});
        return teams.map((team,i)=>{
          if(cached[i])return cached[i];
          if(!fresh)return reviewedSweep(()=>engine.score(team));
          const score=fresh.shift();
          engine.rememberScore(team,score);
          return score;
        });
      },report);
      return totals.flat();
    },
    orders:query=>(seeds,report)=>mapRangeJobs(ports,seeds,async(seed,port)=>{
      const orders=Array.from(finalistOrders(seed.order)),team=mobileTeam(seed,query,cards);
      let scores=port&&reviewedSweep(()=>engine.getCachedOrders(team,orders));
      if(!scores){
        const totals=await remote(port,{orders,team:compact(team)});
        if(totals){
          scores=new Map(orders.map((order,i)=>[order,totals[i]]));
          engine.rememberOrders(team,orders,scores);
        }else scores=reviewedSweep(()=>engine.scoreOrders(team,orders));
      }
      return {orders,scores};
    },report),
    async boards(query,rows,report){
      const verify=reviewBoardLayout(query,cards,engine);
      const finished=await mapRangeJobs(ports,rows,async(row,port)=>{
        const result=await remote(port,{query,row});
        if(!result)return refineBoardRows(data,query,[row],{verify})[0];
        engine.mergeRangeScores(result.updates);
        return result.row;
      },report);
      return finished.sort((a,b)=>compareFinalBoards(a,b,query));
    },
  };
}

async function reviewedNextBaseline(data,payload,account,cards,engine,selection,progress,ports,chartCount,pool) {
  const focusCardIds=payload.extras.nextDeck??[];
  const options={...payload.options,goal:focusCardIds.length?'holomem':'best',focusCardIds};
  const query={...payload,options,strictBoardScore:true};
  const proposal={...query,reviewedFinals:true,account,boardOpt:null,limits:{...payload.limits,jointBoards:false},options:{...options,topN:Math.max(24,options.topN*2)}};
  const baselineProgress=(done,total,fraction)=>progress(done,total,fraction,'Scoring current team for Mobile');
  const responses=await solveShards(proposal,selection,baselineProgress,ports);
  const gpu=gpuSearches.get(selection);
  if(gpu)responses[0].results=await gpu.rankResults(proposal,responses[0].results??[]);
  const {evaluate,roster,outfits}=mobileSearchRows(data,query,cards,account);
  const result=await searchReviewedMobile(responses,{
    options,roster,outfits,chartCount,memberOf:id=>cards.get(id)?.characterId,progress:baselineProgress,
    boardOpt:query.boardOpt,rankFinal:rows=>orderByBoardCost(rows,query,data,true),
    score:row=>engine.score(mobileTeam(row,query,cards)),scoreOrders:reviewedOrders(engine,query,cards),buildRow:evaluate,
    scoreTeams:pool?.teams(query),scoreFinalists:pool?.orders(query),
    replanNeighbors:rows=>replanChartNeighbors(data,query,rows,selection,ports),
    planRows:payload.boardOpt?mobileBoardPlans(query,selection,baselineProgress,ports,!!pool):null,
    deepen:mobileFinalists(query,selection,ports,cards,evaluate),
    keepBoardBonuses:hasBoardBonusTargets(payload.boardOpt),
  });
  const refined=refineBoardRows(data,query,result?.rows??[],{
    verify:reviewBoardLayout(query,cards,engine),
  });
  const score=refined[0]?.reviewedScore;
  if(!score)throw new MobileCoverageError('The current team could not be scored with the reviewed Mobile model.');
  return options.sortBy==='max'?score.maximum:score.average;
}

function reviewedResultScores(row){
  const values=part=>part?.reviewedScore?{...part,...part.reviewedScore.eventPoints,
    score:part.reviewedScore.average,maxScore:part.reviewedScore.maximum}:part;
  const result=values(row);
  return row.plan?{...result,plan:{...row.plan,before:values(row.plan.before),after:values(row.plan.after)}}:result;
}

function reviewBoardLayout(payload,cards,engine,event){
  return (row,context)=>{
    const team=mobileTeam(row,payload,cards);
    let modeled;
    try{modeled=engine.score(team);}
    catch(error){throw new MobileCoverageError(error.message,{cause:error});}
    const reviewedScore=event?event.score(row,modeled,team.entries):modeled;
    const score=evaluateReferenceTeam(context,row.order.map(id=>cards.get(id)),row.outfitId,row.leaderChar);
    return {...row,...score,reviewedScore,plan:{...row.plan,after:{...row.plan.after,...score,reviewedScore}}};
  };
}

async function runReviewedMobile(data,payload,input,selection,progress,ports,available,keepControl=false) {
  const {options,boardOpt}=payload;
  const account={...payload.account,boards:boardPlanningBaseline(payload.account.boards,boardOpt)};
  if(unresolvedBoardEntries(data,account.boards))throw new MobileCoverageError('Some Board entries are unavailable.');
  const anySong=options.scoringMode==='generic';
  const song=anySong?null:data.songs.find(row=>row.id===options.songId);
  const selected=anySong?referenceRangeCharts(data,options):
    (song?.difficulties??[]).filter(chart=>chart.type===options.difficulty).map(chart=>({song,chart}));
  const charts=selected.map(({song,chart})=>({key:song.id+'_'+chart.type,level:chart.level,notes:chart.notes}));
  const engine=await reviewedEngine(data,{...payload,account},input,charts,anySong?'The full range is outside the reviewed Mobile chart coverage.':
    'This chart is outside the reviewed Mobile chart pack.');
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const event=await reviewedEventScoring(data,payload,input,cards,selection);
  const issue=options.goal!=='next'&&engine.startingBoardIssue(undefined,options.leaderChar);
  if(issue)throw new MobileCoverageError(issue);
  const helpers=ports.slice(0,rangeHelperCount(available,navigator.deviceMemory));
  const pool=anySong&&!event&&!options.pc&&charts.length>=64&&helpers.length?
    await reviewedRangePool(helpers,{account,options},input.memoryBonusPermil,charts,data,cards,engine):null;
  const result=await searchLeaderTeams(data,payload,progress,search);
  if(result){
    if(options.goal==='next'&&input.objective==='score'&&Number.isFinite(result.baseline)){
      updateUpgradeBaseline(result,upgradeControl(data,payload,input,{engine}),options.sortBy==='max'?'maxScore':'score');
    }
    if(!anySong)result.results=result.results.map((team,reviewIndex)=>({...team,reviewIndex}));
    if(!anySong||keepControl)
      lastReview={engine,event,rows:anySong?[]:result.results.map(team=>mobileTeam(team,payload,cards))};
  }
  return result;

  async function search(payload,progress){
    const {options}=payload;
    const next=options.goal==='next';
    const query={...payload,reviewedFinals:true,account:next?payload.account:account,boardOpt:next?boardOpt:null,limits:{...payload.limits,jointBoards:false},
      options:{...options,topN:Math.max(24,options.topN*2)}};
    const boundary=next ? .72 : boardOpt ? .28 : .57;
    const responses=await solveShards(query,selection,searchStage(progress,0,boundary,'Finding teams'),ports);
    const finish=progress;
    progress=searchStage(progress,boundary,next ? .8 : .89);
    const gpuSearch=gpuSearches.get(selection);
    if(gpuSearch)responses[0].results=await gpuSearch.rankResults(query,responses[0].results??[]);
    const {evaluate,roster,outfits,scenarioKey}=mobileSearchRows(data,payload,cards,account);
    const planRows=boardOpt&&!next?mobileBoardPlans(payload,selection,progress,ports,!!pool):null;
    const result=await searchReviewedMobile(responses,{
      options,roster,outfits,chartCount:charts.length,memberOf:id=>cards.get(id)?.characterId,progress,planRows,
      boardOpt,rankFinal:rows=>orderByBoardCost(rows,payload,data,true),
      rankScore:event?.rankScore,scenarioKey,
      scoreOrders:reviewedOrders(engine,payload,cards,event),
      scoreTeams:pool?.teams(payload),scoreFinalists:pool?.orders(payload),
      replanNeighbors:rows=>replanChartNeighbors(data,payload,rows,selection,ports),
      deepen:mobileFinalists(payload,selection,ports,cards,evaluate),
      keepBoardBonuses:hasBoardBonusTargets(boardOpt),
      score:row=>{
        const team=mobileTeam(row,payload,cards);
        const modeled=engine.score(team);
        return event?event.score(row,modeled,team.entries):modeled;
      },
      buildRow:evaluate,
    });
    if(!result&&!next)return null;
    let baseline;
    if(next&&input.objective==='score'&&responses.some(response=>Number.isFinite(response.baseline)&&response.baseline>0))
      baseline=await reviewedNextBaseline(data,payload,account,cards,engine,selection,searchStage(finish,.8,.9,'Checking current team'),ports,charts.length,pool);
    const finalists=result?.rows??[],checking=searchStage(finish,.9,1,'Checking final scores');
    checking(0,finalists.length||1);
    const refined=pool&&boardOpt&&finalists.length>1?await pool.boards(payload,finalists,checking):
      refineBoardRows(data,payload,finalists,{verify:reviewBoardLayout(payload,cards,engine,event)});
    const rows=refined.map(row=>({...reviewedResultScores(row),
      ...(boardOpt?.ignoreExisting&&!row.boards?{boards:account.boards}:{})}));
    const teams=teamsForUi(data,rows,payload);
    return {results:withDisplayUnitScores(data,payload,teams),baseline,reviewedCount:result?.scored??0,evaluated:responses.length};
  }
}

async function planUnitScoreRows(data,payload,rows,selection,onProgress,ports) {
  if(!payload.boardOpt||!rows.length)return rows;
  const compare=(a,b)=>compareUnitScore(a,b,payload.boardOpt,data);
  if(gpuSearches.has(selection)){
    const plans=await planReferenceRows(payload,rows,selection,onProgress,ports);
    return rows.map((row,index)=>plans[index]?{...row,...plans[index].after,plan:plans[index]}:row).sort(compare);
  }
  const {account,options,boardOpt}=payload;
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const makeJobs=(teams,litePlan)=>teams.map(team=>fixedBoardJob(payload,team,litePlan));
  const progress=(done,total,fraction)=>onProgress(done,total,fraction,'Planning Boards');
  const keepBoardBonuses=hasBoardBonusTargets(boardOpt);
  const applyPlan=(before,plan)=>{
    if(!plan?.saves)return before;
    const order=(plan.after?.order??before.order).map(id=>cards.get(id));
    if(order.some(card=>!card))return before;
    const context=unitScoreContext(data,payload,plan.saves,plan.ranks??account.ranks);
    const after=evaluateUnitScore(context,order,before.outfitId,before.leaderChar);
    if(!keepBoardBonuses&&!(after.displayUnitScore>before.displayUnitScore))return before;
    return {...after,plan:{...plan,before,after}};
  };
  // The lite planner can skip the score-loss comparison. Direct Unit Score
  // swaps also bypass the reference solver's keep-only rules.
  if(keepBoardBonuses){
    const plans=await runJobs(makeJobs(rows,false),selection,progress,ports);
    return rows.map((team,index)=>applyPlan(team,plans[index]?.plan)).sort(compare);
  }
  const lite=await runJobs(makeJobs(rows,true),selection,searchStage(progress,0,.35),ports);
  const ranked=rows.map((team,index)=>({team,best:applyPlan(team,lite[index]?.plan)}))
    .sort((a,b)=>compare(a.best,b.best));
  const count=Math.min(ranked.length,Math.max(6,options.topN));
  const full=await runJobs(makeJobs(ranked.slice(0,count).map(row=>row.team),false),selection,searchStage(progress,.35,.64),ports);
  const directCount=Math.min(ranked.length,Math.max(4,Math.min(8,options.topN)));
  const directTeams=new Set([...rows.slice(0,directCount),...ranked.slice(0,2).map(row=>row.team)]);
  let checked=0;
  return ranked.map(({team,best},index)=>{
    const fullPlan=applyPlan(team,full[index]?.plan);
    if(compare(fullPlan,best)<0)best=fullPlan;
    if(directTeams.has(team)&&!hasBoardProtection(boardOpt)){
      onProgress(checked,directTeams.size,.64+.36*checked++/directTeams.size,'Optimizing Boards for Unit Score');
      const memo=priorityBoards.get(selection);
      const improve=()=>improveUnitScoreBoards(data,payload,team);
      const direct=memo?memo.direct(team,improve):improve();
      if(compare(direct,best)<0)best=direct;
    }
    return best;
  }).sort(compare);
}

function boardBudgetMessages(data,account,input){
  const members=new Map((input.budgetMembers??[]).map(row=>[row.characterId,row.level]));
  const boards=input.budgetBoards&&new Map(input.budgetBoards.map(row=>
    [row.characterId,{nodes:row.releasedSkillTreeNodeGroupIds}]));
  const names=new Map(data.cards.map(card=>[card.characterId,card.character]));
  const mismatches=[];
  for(const row of input.boardPointBalances??[]){
    const id=row.skillTreePointId.replace(/^skill_tree_point-/,'');
    const rank=members.get(id)??account.ranks[id];
    const board=boards?boards.get(id):account.boards[id],nodes=data.boards[id];
    if(!nodes||!board||!Number.isInteger(rank))continue;
    const byId=new Map(nodes.map(node=>[node.id,node]));
    if(board.nodes.some(node=>!byId.has(node)))continue;
    const spent=[...new Set(board.nodes)].reduce((sum,node)=>sum+byId.get(node).pts,0);
    const name=names.get(id)??id;
    if(boardPointsAtRank(data.boardPointLadder,rank)-spent!==Number(row.quantity))mismatches.push(name);
  }
  return mismatches;
}
let songLengths;
async function eventSongSeconds(data,options) {
  songLengths??=fetch('/assets/team-optimizer/song-lengths.json').then(response=>response.ok?response.json():{}).catch(()=>({}));
  const lengths=(await pack())?.lengths??await songLengths;
  const song=data.songs.find(row=>row.id===options.songId);
  return lengths[options.songId]??song?.difficulties.find(row=>row.type===options.difficulty)?.seconds??0;
}
function teamsForUi(data,rows,payload,charts,limit=rows.length) {
  const names=new Map(data.cards.map(card=>[card.characterId,card.character]));
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const {account,extras}=payload;
  const finalRows=rows.map(row=>{
    if(!row.plan)return row;
    const members=row.order.map(id=>cards.get(id)?.characterId);
    const plan=finalLineupBoardPlan(data,payload,row.plan,members,row.leaderChar);
    const candidate=consolidateResetBoards(data,payload,plan,members,row.leaderChar);
    if(candidate===plan)return {...row,plan};
    const order=row.order.map(id=>cards.get(id));
    const context=layout=>createFinalistContext(data,payload,row,cards,payload.options,layout.saves,layout.ranks);
    const base=context(plan),trial=context(candidate);
    const unit=ctx=>evaluateUnitScore(ctx,order,row.outfitId,row.leaderChar).displayUnitScore;
    const equal=(a,b)=>Number.isFinite(a)&&a===b;
    const replay=ctx=>evaluateReferenceTeam(ctx,order,row.outfitId,row.leaderChar);
    const sameScores=(left,right)=>{
      const a=replay(left),b=replay(right);
      return equal(a.score,b.score)&&equal(a.maxScore,b.maxScore);
    };
    // The donor search preserves all scoring inputs, including chart-conditional nodes.
    // Independently replay the finished formation before replacing the normal result.
    const selected=row.scoringCharts??charts??row.ratingSongs;
    const verified=equal(unit(base),unit(trial))&&(selected?.length?selected.every(({songId,difficulty})=>{
      const song=data.songs.find(s=>s.id===songId),chart=song?.difficulties.find(c=>c.type===difficulty);
      return chart&&sameScores(withReferenceChart(base,song,chart),withReferenceChart(trial,song,chart));
    }):sameScores(base,trial));
    return {...row,plan:verified?candidate:plan};
  });
  orderByBoardCost(finalRows,payload,data);
  return finalRows.slice(0,limit).map(row=>({
    ...row,cardIds:row.order,leaderName:names.get(row.leaderChar)??row.leaderChar,
    ...(row.plan&&data.boardLimits?.songBonus>0&&(charts?.length===1||
      !charts&&!row.ratingSongs&&payload.options.scoringMode==='chart'&&payload.boardOpt?.objective!=='unitScore')?
      {boardSongCap:data.boardLimits.songBonus}:{}),
    ...(row.reviewedScore?{effectWarnings:[...modifierNotes(row.reviewedScore),...referenceMobileEffectWarnings(
      createFinalistContext(data,payload,row,cards),row.order.map(id=>cards.get(id)),row.outfitId,row.leaderChar,{reviewed:true})]}:{}),
    outfitName:data.costumes[row.outfitId]?.name??row.outfitId,
    outfitDescription:data.costumes[row.outfitId]?.description,
    lineup:row.order.map(id=>{
      const card=cards.get(id);
      const pull=nextPulls(row).find(entry=>entry.id===id);
      if(pull)return nextCardEntry(card,extras,pull,account.owned[id]);
      return account.owned[id]??{level:1,bloom:0};
    }),
    low:row.score,high:row.maxScore,power:row.deckPower,
    upgrades:row.pulls??(row.candidateId?[{id:row.candidateId,new:true,copies:1}]:[]),
    ...(row.plan?{boardCards:Object.fromEntries([...new Set(Object.values(row.plan.saves??{}).flatMap(save=>Object.values(save.cards)))].flatMap(id=>{
      const card=cards.get(id),pull=nextPulls(row).find(entry=>entry.id===id);
      const entry=pull&&card?nextCardEntry(card,extras,pull,account.owned[id]):
        account.owned[id]??payload.options.boardConnectEntries?.[id];
      return entry?[[id,entry.bloom]]:[];
    }))}:{}),
  }));
}

let bundledPreviewGeometry;
async function loadPreviewChartData(key, pc) {
  if(!key)return null;
  const {loadOptimizerResources}=await import('./team-optimizer-resources');
  const {decodeOptimizerChart}=await import('../hololive/vendor/shared/optimizer-chart-pack');
  bundledPreviewGeometry??=fetch('/assets/team-optimizer/optimizer-preview-geometry.json').then(response=>response.json()).catch(()=>({}));
  const [{pack,previewHits,previewGeometry},bundledGeometry]=await Promise.all([loadOptimizerResources(source?.mobile),bundledPreviewGeometry]);
  const row=pack.rowsByKey.get(key);
  if(!row)return null;
  const decoded=decodeOptimizerChart(pack,key,pc?'pc':'mobile');
  const events={times:decoded.eventTimesMicroseconds,types:decoded.eventNoteTypes,officialHash:row[3]};
  const bundled=bundledGeometry?.[key]?.profile?.[0]===row[3]?bundledGeometry[key]:null;
  const profile=previewHits?.[key]??bundled?.profile;
  if(Array.isArray(profile)&&profile[0]===row[3]){
    events.hitProfile=profile.slice(0,3);
    const lanes=decodeChartLanes(profile[3]??bundled?.profile[3],row[16]);
    if(lanes){
      events.lanes=lanes;
      const geometry=decodeChartGeometry(previewGeometry?.[key]??bundled?.geometry,events);
      if(geometry)events.previewGeometry=geometry;
    }
  }
  return {key,pc,events,level:row[2],notes:row[5],seconds:row[4]/1e6,
    slots:row[14].map(time=>time==null?null:time/1e6),countCurve:[],weightCurve:[],active:[],special:[]};
}

// Read the same formation and recipient order as the compact scorer. These
// inputs omit conditional song effects, so don't project them as zero.
function compactActivationRates(context,order,outfit,leader){
  if(context.songEffects?.some(effect=>effect.kind==='activeChance'))return null;
  const {members}=referenceUnitSkillInputs(context,order,outfit,leader);
  const passiveIds=order.filter(card=>{
    const skill=card.passive;
    const level=skill?.levels?.[skill.bloomUnlock&&context.entry.get(card.id)?.bloom>=skill.bloomUnlock?skill.levels.length-1:0];
    return level&&[level,...(level.additionalEffects??[])].some(effect=>effect.stat==='activeChance');
  }).map(card=>card.id);
  const nodes=context.data.boards[leader]?.filter(node=>node.kind==='activeChance'&&node.targetType==='ALL'&&
    node.charTrigger==='SET_LIVE_LEADER'&&!node.songTrigger);
  const equipped=context.ranks[leader]!==undefined&&context.boardLeader.get(leader)?.activeChanceAll;
  const board=passiveIds.length&&nodes?.length===1?{id:nodes[0].id,value:equipped||nodes[0].value,equipped:!!equipped}:undefined;
  return activationRateTable(!context.options.pc,members.map((member,i)=>({
    id:order[i].id,base:member.cooldown>0?Math.round(member.prob):null,passive:member.passiveChance,permanent:member.probUp,
  })),passiveIds,board);
}

async function resultPreview({data,payload,input,previewData},team,chartKey,pc=payload.options.pc,stream=false) {
  const stage=team.challengeStageId?await requireChallengeStage(team.challengeStageId,await rangeResources()):null;
  if(stage){
    const primary=team.scoringCharts[0];
    chartKey||=primary.songId+'_'+primary.difficulty;
    if(pc||!stage.songIds.includes(chartKey.split('_')[0]))throw Error('Choose a Mobile chart from this Challenge Live stage.');
  }
  // A fallback result must replay its original projection. Still allow preview
  // of a game-only song or switching to the other platform from that result.
  if(chartKey&&previewData){
    const [songId,difficulty]=chartKey.split('_');
    if(pc||payload.options.pc||!selectedChart(data,{songId,difficulty}))data=previewData;
  }
  if(pc)data=withPcCharts(data);
  const {account,options}=payload;
  const order=team.cardIds.map(id=>data.cards.find(card=>card.id===id));
  if(order.some(card=>!card))return null;
  const context=resultFormationReader(data,payload,pc)(team,order);
  const {boards,ranks,owned}=context;
  const outfit=team.outfitId,leader=team.leaderChar;
  const rankFor=(ranks,value)=>ranks?.findLast(rank=>rank.value<=value)??null;
  const summarize=context=>{
    const {breakdown}=evaluateReferenceTeam(context,order,outfit,leader);
    const power=['parameters','board','passive','memory','powerUp','leader'].reduce((sum,key)=>sum+breakdown[key],0);
    const bonuses=referenceTeamScoreBonus(context,order,outfit,leader);
    const unitScore=referenceUnitScore(power,bonuses.total);
    return {breakdown,power,bonuses,unitScore,...(stage?{challengeUnitBonus:challengeUnitBonus(unitScore,challengeBonusPermil(stage,order))}:{}),
      ranks:{power:rankFor(data.deckPowerRanks,power),bonus:rankFor(data.deckRankBonus,bonuses.total),
        unit:rankFor(data.deckRanks,unitScore)}};
  };
  const overall=summarize(context);
  if(input.objective==='unitScore'&&!chartKey){
    // A formation has no song or temporary SP windows. Keep the isolated
    // passive comparison without running an unrelated Any Song projection.
    const rates=compactActivationRates(context,order,outfit,leader);
    const report={overall,...(rates?.passiveIds.length?{activationComparison:rates}:{})};
    return stream?{report}:report;
  }
  const [songId,difficulty]=chartKey?.split('_')??[];
  const song=data.songs.find(row=>row.id===songId);
  const chart=song?.difficulties.find(row=>row.type===difficulty&&row.seconds>0);
  if(!chart){
    if(!stream)return {overall};
    const gameChart=await loadPreviewChartData(chartKey,pc).catch(()=>null);
    if(gameChart)return {report:{overall,chart:gameChart,chartOnly:true}};
    if(pc)return {report:{overall}};
    const generic=createReferenceScoreContext(data,owned,boards,ranks,{...context.options,pc,scoringMode:'generic',
      songId:null,difficulty:''},account.dreamRank);
    let range=referenceRangeCharts(data,options);
    const effectWarnings=[];
    if(input?.reviewedMobile!==false&&(!input?.preferWebsiteMobile||input.mobileChartRange)){
      try{
        const charts=range.map(({song,chart})=>({key:song.id+'_'+chart.type,level:chart.level,notes:chart.notes}));
        const engine=await reviewedEngine(data,{...payload,options:{...options,pc:false},account:{...account,owned,boards,ranks}},
          input,charts,'The selected range is outside reviewed Mobile coverage.');
        const score=engine.score({...team,order:team.cardIds});
        return {report:{overall,score:score.average,maxScore:score.maximum,backend:'reviewed-mobile',
          effectWarnings:[...modifierNotes(score),...referenceMobileEffectWarnings(generic,order,outfit,leader,{reviewed:true})]}};
      }catch(error){
        effectWarnings.push(mobileCoverageMessage(error));
        if(!team.rangeCoverage)range=referenceRangeCharts(withReferenceCharts(data),options);
      }
    }
    const {score,maxScore,rangeCoverage}=mobileChartEvaluator(generic,range,team.rangeCoverage?await rangeResources():null)(order,outfit,leader);
    effectWarnings.push(...referenceMobileEffectWarnings(generic,order,outfit,leader));
    return {report:{overall,score,maxScore,rangeCoverage,backend:rangeCoverage?.perNote?'mobile-per-note-estimate':'reference',effectWarnings}};
  }
  const chartContext=withReferenceChart({...context,options:{...context.options,scoringMode:'chart',
    eventBonus:options.eventBonus,pc}},song,chart);
  const thisSong=summarize({...chartContext,options:{...chartContext.options,scoringMode:'unit'}});
  const chartInfo={key:chartKey,seconds:chart.seconds,notes:chart.notes,level:chart.level,pc,
    countCurve:chart.countCurve??[],weightCurve:chart.curve??[],slots:chart.slots??[],
    active:[],special:[],outfitSupport:0};
  const gameChart=await loadPreviewChartData(chartKey,pc).catch(()=>null);
  if(gameChart?.level===chart.level&&gameChart.notes===chart.notes)chartInfo.events=gameChart.events;
  let model,coverageMessage,activationComparison;
  const reviewChart=pc ? !input?.pcEstimate : input?.reviewedMobile!==false&&
    (!input?.preferWebsiteMobile||chart.gameOnly||input.mobileChartRange||team.rangeCoverage);
  if(!stage&&reviewChart){
    try{
      const engine=await reviewedEngine(data,{...payload,options:{...options,pc},account:{...account,owned,boards,ranks}},input,
        [{key:chartKey,level:chart.level,notes:chart.notes}],'This chart is outside reviewed Mobile coverage.');
      model=engine.previewSimulation({...team,order:team.cardIds},chartKey);
      if(!model)throw Error('The score distribution is unavailable for this lineup.');
    }catch(error){
      if(pc&&!missingSteamCoverage(error))throw steamCoverageError(error);
      coverageMessage=pc?pcEstimateNotice:mobileCoverageMessage(error);
      activationComparison=error.activationComparison;
    }
  }
  let score,maxScore,backend,sampler;
  const projected=!model&&!pc&&team.rangeCoverage&&
    mobileRangeChartPreview(chartContext,song,chart,order,outfit,leader,await rangeResources(),stage?challengeBonusPermil(stage,order):0);
  if(model){
    const scale=value=>applyEventSongBonus(value,thisSong.breakdown.eventBonus);
    score=scale(model.average);
    maxScore=scale(model.maximum);
    backend=pc?'steam':'reviewed-mobile';
    Object.assign(chartInfo,model.windows);
    sampler={minimum:scale(model.minimum),maximum:maxScore,
      sample:(runs,seed)=>model.sample(runs,seed).map(row=>({...row,score:scale(row.score)})),
      timeline:model.timeline.map(point=>({...point,score:scale(point.score)}))};
  }else if(projected){
    ({score,maxScore,sampler}=projected);
    backend='mobile-per-note-estimate';
    const {active,special,outfit,seconds}=projected.windows;
    Object.assign(chartInfo,{active,special,outfitSupport:outfit/1000,seconds,slots:gameChart?.slots??chart.slots});
  }else{
    if(chart.gameOnly&&!pc){
      const report={overall,chart:gameChart??chartInfo,chartOnly:true,activationComparison,effectWarnings:coverageMessage?[coverageMessage]:[]};
      return stream?{report}:report;
    }
    const reference=evaluateReferenceTeam(chartContext,order,outfit,leader);
    ({score,maxScore}=reference);
    backend=pc?'game-pc-estimate':'reference';
    evaluateReferenceTeam(chartContext,order,outfit,leader,false,null,windows=>{
      Object.assign(chartInfo,{active:windows.active,special:windows.special,outfitSupport:windows.outfit/1000});
    });
    const evaluate=random=>evaluateReferenceTeam(chartContext,order,outfit,leader,false,random).score;
    sampler={minimum:evaluate(()=>1-Number.EPSILON/2),maximum:evaluate(()=>0),timeline:[],sample:(runs,seed)=>{
      const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
      return Array.from({length:runs},()=>({score:evaluate(random),count:1}));
    }};
  }
  let event;
  if(options.eventPoints&&data.epBonus){
    const eventCardBonuses=referenceEventCardBonuses(data.epBonus,order,id=>owned[id]?.bloom);
    const epPermil=eventCardBonuses.reduce((total,bonus)=>total+bonus,0);
    const seconds=await eventSongSeconds(data,{...options,songId,difficulty}).catch(()=>chart.seconds);
    const points=referenceEventPoints({epPermil,score:referenceEventPointBase(score,epPermil),
      maxScore:referenceEventPointBase(maxScore,epPermil)},seconds,input?.liveBoost,input?.holoPassport);
    event={...points,score,maxScore,epPermil,eventCardBonuses};
  }
  const report={overall,thisSong,chart:{...chartInfo,averageScore:score,maxScore},score,maxScore,backend,
    ...(stage?{challengeBonusPermil:challengeBonusPermil(stage,order),challengeUnitBonus:overall.challengeUnitBonus}:{}),
    activationComparison:model?.activationComparison??compactActivationRates(chartContext,order,outfit,leader),
    effectWarnings:[...new Set([coverageMessage,...modifierNotes(model),...referenceMobileEffectWarnings(
      chartContext,order,outfit,leader,{reviewed:!!model})].filter(Boolean))],...event};
  return stream?{report,sampler}:report;
}

const previewBins=80;
const simulationDurations=new Set([5000,10000,30000,60000,120000,300000]);
const initialSimulationDuration=10000;
const newPreviewSamples=()=>({bins:new Uint32Array(previewBins),runs:0,mean:0,m2:0});

function previewBin(score,minimum,width){
  return Math.max(0,Math.min(previewBins-1,Math.floor((score-minimum)/width)));
}

function previewDetails(session){
  const {sampler:{minimum,maximum,timeline},samples:{bins,runs,mean,m2}}=session;
  if(!runs)return {minimum,maximum,average:session.report.score,timeline,runs:0};
  const width=(maximum-minimum)/previewBins||1;
  let peak=0;
  const histogram=Array.from(bins,(count,index)=>{
    if(count>bins[peak])peak=index;
    return {from:Math.min(maximum,minimum+index*width),to:Math.min(maximum,minimum+(index+1)*width),count};
  });
  const percentiles=Object.fromEntries([5,25,50,75,95].map(percent=>{
    const target=percent*runs/100;
    let seen=0;
    const index=bins.findIndex(count=>{seen+=count;return seen>=target;});
    const value=index<0?maximum:minimum+(index+1-(seen-target)/bins[index])*width;
    return ['p'+percent,Math.min(maximum,value)];
  }));
  const stdDev=Math.sqrt(Math.max(0,m2/runs));
  const mode=Math.min(maximum,minimum+(peak+.5)*width);
  const aboveAverage=bins.slice(previewBin(mean,minimum,width)).reduce((sum,count)=>sum+count,0)*100/runs;
  return {minimum,maximum,timeline,histogram,percentiles,runs,mean,average:mean,median:percentiles.p50,mode,stdDev,
    variation:mean?100*stdDev/mean:0,spread:maximum-minimum,aboveAverage};
}

function notifyPreview(session){
  if(session!==previewSession||!session.report)return;
  const {sampler,run,samples}=session;
  notify('review-details',{request:session.request,...session.report,
    ...(sampler?{details:previewDetails(session),simulation:{running:!!run,elapsedMs:run?performance.now()-run.started:0,
      durationMs:run?.durationMs??0,runs:samples.runs,action:run?.action}}:{})});
}

function runPreviewSimulation(session,action,durationMs){
  if(!session.sampler||(action==='continue'&&session.run))return;
  if(action!=='continue')session.samples=newPreviewSamples();
  const {samples,sampler}=session;
  const run={action,durationMs,started:performance.now()};
  session.run=run;
  notifyPreview(session);
  const width=(sampler.maximum-sampler.minimum)/previewBins||1;
  function add(score,count){
    samples.bins[previewBin(score,sampler.minimum,width)]+=count;
    samples.runs+=count;
    const delta=score-samples.mean;
    samples.mean+=delta*count/samples.runs;
    samples.m2+=delta*(score-samples.mean)*count;
  }
  let lastUpdate=run.started;
  function tick(){
    if(session!==previewSession||session.run!==run)return;
    try{
      const deadline=performance.now()+20;
      do{
        // The same batch of 32 runs starts from the same seed after every reset.
        for(const {score,count} of sampler.sample(32,(2718+samples.runs)>>>0))add(score,count);
      }while(performance.now()<deadline);
      const now=performance.now();
      if(now-run.started>=durationMs){session.run=null;notifyPreview(session);}
      else{
        if(now-lastUpdate>=200){notifyPreview(session);lastUpdate=now;}
        setTimeout(tick,0);
      }
    }catch(error){
      session.run=null;
      notify('review-details',{request:session.request,...session.report,error:error.message,activationComparison:error.activationComparison??session.report?.activationComparison});
    }
  }
  setTimeout(tick,0);
}

// The public preview's Unit Score uses the overall power breakdown and its
// team skill bonus. The solver's unitScore is a separate chart base value.
function withDisplayUnitScores(data,payload,teams) {
  const formation=resultFormationReader(data,payload);
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  return teams.map(team=>{
    const order=team.order.map(id=>cards.get(id));
    if(order.some(card=>!card))return team;
    const context=formation(team,order);
    const {displayUnitScore}=evaluateUnitScore(context,order,team.outfitId,team.leaderChar);
    return Number.isFinite(displayUnitScore)?{...team,displayUnitScore,...(team.challengeStageId?
      {challengeUnitBonus:challengeUnitBonus(displayUnitScore,team.challengeBonusPermil)}:{})}:team;
  });
}

async function prepareFixedLineup(saved,input) {
  // Older Unit Score saves could retain a platform from a previous chart search.
  if(saved.objective==='unitScore'&&saved.pc)saved={...saved,pc:false};
  const data=await activeData();
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const order=saved.cardIds.map(id=>cards.get(id));
  if(order.some(card=>!card)||!data.cards.some(card=>card.characterId===saved.leaderChar)||
    (saved.outfitId&&!data.costumes[saved.outfitId]))throw Error('A saved card, leader or outfit is unavailable in this catalog.');
  const [first]=saved.charts;
  const assumptions=saved.cardAssumptions;
  const outfitAssumption=saved.outfitAssumption;
  const options={goal:'best',cardPool:assumptions?.cardPool??'owned',scoringMode:first?'chart':'generic',songId:first?.songId??null,
    difficulty:first?.difficulty??'',pc:saved.pc,anyDiffMin:saved.anyDiffMin,anyDiffMax:saved.anyDiffMax,
    anyDiffTypes:saved.anyDiffTypes,eventBonus:saved.objective==='event',eventPoints:saved.objective==='eventPoints',
    ...(outfitAssumption?{leaderMode:'fixed',leaderChar:saved.leaderChar,outfitId:saved.outfitId}:{})};
  if((options.eventBonus||options.eventPoints)&&(!first||!saved.eventId||(options.eventPoints&&!saved.eventChapter)))
    throw Error('The saved lineup is missing its event chart or chapter.');
  const payload=prepareReferenceSearch(data,{...input,...assumptions,
    powerUpPreset:saved.powerUpPreset,plannedCards:saved.plannedCards,outfitAssumption,options});
  if(saved.priorityCard)applyPriorityCard(data,payload,{options,cards:input.cards,powerUpPreset:saved.powerUpPreset,priorityCard:saved.priorityCard});
  const currentBoards=input.boards===undefined?saved.boards:payload.account.boards;
  const boards=saved.boardMode==='none'?{}:saved.boardMode==='saved'&&input.savedBoards?
    {...currentBoards,...input.savedBoards}:currentBoards;
  const account={...payload.account,owned:{...payload.account.owned},boards,
    ranks:input.boards===undefined?saved.boardRanks??payload.account.ranks:payload.account.ranks};
  const current=order.map((card,index)=>{
    const {level,bloom,sp}=payload.account.owned[card.id]??saved.lineup[index];
    return account.owned[card.id]={owned:true,level:Math.min(card.maxLevel,level),bloom:Math.min(card.maxBloom,bloom),
      ...(sp==null?{}:{sp})};
  });
  if(unresolvedBoardEntries(data,account.boards))throw Error('The current catalog is missing entries from the saved Board setup.');
  if(Object.values(account.boards).some(board=>Object.values(board.cards).some(id=>!account.owned[id]&&!payload.options.boardConnectEntries?.[id])))
    throw Error('A card assigned to a Connect slot is missing from your current collection.');
  const selection={eventId:saved.eventId,eventChapter:saved.eventChapter,eventPoints:options.eventPoints,pcGameCharts:saved.pc,
    memoryEffect:measuredMemoryEffect(data,payload.options.memories,input.memoryBonusPermil)};
  const jobData=await dataFor(selection);
  const unitMode=saved.objective==='unitScore',ratingMode=saved.objective==='holomemLb';
  const selected=unitMode?[]:saved.charts.length?saved.charts.map(({songId,difficulty})=>{
    const song=jobData.songs.find(song=>song.id===songId);
    const chart=song?.difficulties.find(chart=>chart.type===difficulty&&chart.seconds>0);
    if(!chart)throw Error('A saved song or difficulty is unavailable in this catalog.');
    return {song,chart};
  }):referenceRangeCharts(jobData,options);
  if(!unitMode&&!selected.length)throw Error('No charts match the saved range.');
  const stage=saved.objective==='challengeLive'?await requireChallengeStage(saved.challengeStageId,await rangeResources()):null;
  if(stage&&(saved.pc||saved.charts.length!==1||!stage.songIds.includes(selected[0].song.id)))
    throw Error('The saved chart is outside this Challenge Live stage.');
  const gameOnly=selected.some(({chart})=>chart.gameOnly);
  const noteResources=!saved.pc&&!saved.charts.length&&saved.objective==='score'&&input.reviewedMobile!==false&&
    !input.preferWebsiteMobile?await rangeResources():null;
  const referenceData=saved.pc||noteResources?jobData:withReferenceCharts(jobData);
  const referenceCharts=referenceData===jobData?selected:selected.filter(({chart})=>!chart.gameOnly)
    .map(({song,chart})=>({song,chart:chart.fallbackChart??chart}));
  const seconds=options.eventPoints?await eventSongSeconds(jobData,options):0;
  const contexts=new Map();
  const ratingContexts=new WeakMap();
  const entriesFor=lineup=>Object.fromEntries(order.map((card,index)=>[card.id,{...lineup[index],owned:true}]));
  const ladderGain=(card,level)=>{
    let value=0;
    for(const [threshold,bonus] of jobData.powerUpLadder[card.cardLevelGroupId??'']??[]){if(level>=threshold)value=bonus;}
    return value;
  };
  const observed=payload.options.powerUpOverride;
  const starting=order.map(card=>ladderGain(card,payload.account.owned[card.id]?.level??0));
  const powerUp=lineup=>{
    if(saved.powerUpPreset!=='search')return observed;
    const gain=order.reduce((sum,card,index)=>sum+ladderGain(card,lineup[index].level)-starting[index],0);
    return Math.min(5000,Math.max(0,observed+gain));
  };
  const contextFor=(lineup,unit=false,website=false)=>{
    const key=unit+':'+website+':'+lineup.map(entry=>entry.bloom).join(',');
    let context=contexts.get(key);
    if(!context){
      const owned={...account.owned,...entriesFor(lineup)};
      context=unit?unitScoreContext(jobData,{...payload,account:{...account,owned}}):
        createReferenceScoreContext(website?referenceData:jobData,owned,account.boards,account.ranks,payload.options,account.dreamRank);
      if(contexts.size>=16)contexts.delete(contexts.keys().next().value);
      contexts.set(key,context);
    }
    for(const [index,card] of order.entries()){
      updateReferenceCardEntry(context,card,lineup[index]);
    }
    context.powerUp=powerUp(lineup);
    return context;
  };
  const evaluate=context=>evaluateReferenceTeam(context,order,saved.outfitId,saved.leaderChar);
  const charts=selected.map(({song,chart})=>({key:song.id+'_'+chart.type,level:chart.level,notes:chart.notes}));
  function ratingResult(scores) {
    const best=scores.map(({average,maximum},index)=>{
      const {song,chart}=selected[index];
      const score=saved.sortBy==='max'?maximum:average;
      return {songId:song.id,title:song.title,difficulty:chart.type,score,rating:Math.ceil(score/5000),average,maximum};
    }).sort((a,b)=>b.rating-a.rating||Math.round(b.score)-Math.round(a.score)||
      (saved.sortBy==='max'?Math.round(b.average)-Math.round(a.average):Math.round(b.maximum)-Math.round(a.maximum)));
    return {rating:best.slice(0,3).reduce((sum,song)=>sum+song.rating,0),ratingSongs:best,
      score:best[0].average,maxScore:best[0].maximum};
  }
  const unitScore=lineup=>evaluateUnitScore(contextFor(lineup,true),order,saved.outfitId,saved.leaderChar).displayUnitScore;
  function reference(lineup,includeUnit=false){
    const unit=unitMode||includeUnit?{displayUnitScore:unitScore(lineup)}:{};
    if(unitMode){
      const context=contextFor(lineup,true);
      const rates=includeUnit&&compactActivationRates(context,order,saved.outfitId,saved.leaderChar);
      return {...unit,...(rates&&rates.passiveIds.length?{activationComparison:rates}:{}),
        effectWarnings:referenceMobileEffectWarnings(context,order,saved.outfitId,saved.leaderChar)};
    }
    if(saved.charts.length&&gameOnly&&!saved.pc)throw Error(gameChartCoverageError);
    if(!referenceCharts.length)throw Error(gameChartCoverageError);
    const context=contextFor(lineup,false,true);
    if(includeUnit&&saved.charts.length===1)unit.activationComparison=compactActivationRates(context,order,saved.outfitId,saved.leaderChar);
    const effectWarnings=saved.pc?[]:referenceMobileEffectWarnings(context,order,saved.outfitId,saved.leaderChar);
    if(ratingMode){
      let charts=ratingContexts.get(context);
      if(!charts){
        charts=referenceCharts.map(({song,chart})=>withReferenceChart(context,song,chart));
        ratingContexts.set(context,charts);
      }
      const scores=charts.map(chart=>{
        chart.powerUp=context.powerUp;
        const result=evaluate(chart);
        return {average:result.score,maximum:result.maxScore};
      });
      return {...unit,...ratingResult(scores),effectWarnings};
    }
    const row=!saved.pc&&!saved.charts.length?mobileChartEvaluator(context,referenceCharts,noteResources)(order,saved.outfitId,saved.leaderChar):evaluate(context);
    const score=options.eventPoints?referenceEventPoints(row,seconds,input.liveBoost,input.holoPassport):row;
    return {...unit,score:score.score,maxScore:score.maxScore,rangeCoverage:score.rangeCoverage,eventPointsAvg:score.eventPointsAvg,eventPointsMax:score.eventPointsMax,effectWarnings};
  }
  async function reviewed(lineups,includeUnit=false){
    if(stage){
      const resources=await rangeResources(),bonus=challengeBonusPermil(stage,order);
      return lineups.map(lineup=>{
        const context=contextFor(lineup,false);
        const row=mobileChartEvaluator(context,selected,resources,bonus)(order,saved.outfitId,saved.leaderChar);
        if(!row.rangeCoverage?.perNote)throw Error('Mobile note scoring is unavailable for this Challenge Live chart.');
        const ordinary=bonus?mobileChartEvaluator(context,selected,resources)(order,saved.outfitId,saved.leaderChar):row;
        const displayUnitScore=unitScore(lineup);
        return {score:row.score,maxScore:row.maxScore,songScore:ordinary.score,songMaxScore:ordinary.maxScore,
          challengeBonusPermil:bonus,displayUnitScore,challengeUnitBonus:challengeUnitBonus(displayUnitScore,bonus),
          activationComparison:includeUnit?compactActivationRates(context,order,saved.outfitId,saved.leaderChar):null,
          effectWarnings:referenceMobileEffectWarnings(context,order,saved.outfitId,saved.leaderChar)};
      });
    }
    if(unitMode||input.reviewedMobile===false||(!saved.pc&&input.preferWebsiteMobile&&!gameOnly))return null;
    try{
      const engine=await reviewedEngine(jobData,{...payload,account},input,charts,'The saved charts are outside reviewed Mobile coverage.');
      const event=await reviewedEventScoring(jobData,{...payload,account},input,cards,selection);
      return lineups.map(lineup=>{
        const context=contextFor(lineup,false);
        const row=evaluate(context);
        const effectWarnings=saved.pc?[]:referenceMobileEffectWarnings(context,order,saved.outfitId,saved.leaderChar,{reviewed:true});
        const entries=entriesFor(lineup);
        const team={...row,lineup,entries,powerUpOverride:powerUp(lineup)};
        const unit=includeUnit?{displayUnitScore:unitScore(lineup)}:{};
        if(ratingMode){
          const scores=engine.scoreCharts(team,charts.map(chart=>chart.key),saved.sortBy!=='max',includeUnit&&charts.length===1);
          effectWarnings.push(...modifierNotes(...scores));
          return {...unit,...ratingResult(scores),activationComparison:scores.length===1?scores[0].activationComparison:null,effectWarnings};
        }
        const modeled=engine.score(team,includeUnit),score=event?event.score(row,modeled,entries):modeled;
        effectWarnings.push(...modifierNotes(modeled));
        return {...unit,score:score.average,maxScore:score.maximum,eventPointsAvg:score.eventPoints?.eventPointsAvg,
          eventPointsMax:score.eventPoints?.eventPointsMax,activationComparison:modeled.activationComparison,effectWarnings};
      });
    }catch(error){
      if(saved.pc&&!missingSteamCoverage(error))throw steamCoverageError(error);
      if(!saved.pc&&saved.charts.length&&gameOnly)throw Object.assign(Error(gameChartCoverageError+' '+mobileCoverageMessage(error)),
        {activationComparison:error.activationComparison});
      return lineups.map(lineup=>{
        const fallback=reference(lineup,includeUnit);
        return {...fallback,
          effectWarnings:[...new Set([saved.pc?pcEstimateNotice:mobileCoverageMessage(error),...fallback.effectWarnings])]};
      });
    }
  }
  return {current,reference,reviewed,powerUp};
}

async function scoreSavedLineup(saved,input) {
  const scorer=await prepareFixedLineup(saved,input);
  const reviewed=await scorer.reviewed([scorer.current],true);
  return reviewed?.[0]??scorer.reference(scorer.current,true);
}

self.addEventListener('message',async function handleMessage({data:message,ports}){
  if(message.type==='search-port'){
    shardPort=ports[0];
    shardPort.onmessage=handleMessage;
    shardPort.onmessageerror=()=>notify('worker-error',{message:'Unable to read optimizer job.'});
    return;
  }
  if(message.type==='gpu-rating-device'||message.type==='gpu-rating-lane'){
    try{
      const queue=await import('./gpu-rating-queue');
      if(message.type==='gpu-rating-device')await queue.serveRatingDevice(ports);
      else {
        const bytes=await new Promise((resolve,reject)=>{
          ports[1].onmessage=event=>resolve(event.data);
          ports[1].onmessageerror=()=>reject(Error('Unable to read the shared search catalog.'));
        });
        const catalog=JSON.parse(new TextDecoder().decode(bytes));
        const {createGpuTeamOptimizer}=await import('./gpu-team-optimizer');
        const engine=await createGpuTeamOptimizer(catalog,message.selection.objective,queue.ratingDeviceClient(ports[0]),message.selection.priority);
        engine.finishRating=async(query,row)=>{
          const updated=await finishBoardTask(catalog,{query,row,kind:'rating'});
          // A no-op keeps the original row and its checked difficulties.
          return updated===row?null:updated;
        };
        queue.serveRatingLane(ports[1],engine);
      }
      notify('gpu-ready',{});
    }catch(error){notify('error',{message:error.message});}
    return;
  }
  let gpuSearch;
  try{
    if (message.type === 'review-details') {
      if(message.stream){
        const session={request:message.request,run:null,samples:newPreviewSamples()};
        previewSession=session;
        try{
          if(!message.team||!lastPreview)throw Error('The optimizer result is unavailable.');
          const preview=await resultPreview(previewFor(message.team),message.team,message.chartKey,message.pc,true);
          if(session!==previewSession)return;
          if(!preview)throw Error('Some selected cards are outside the optimizer catalog.');
          Object.assign(session,preview);
          notifyPreview(session);
        }catch(error){
          if(session===previewSession)notify('review-details',{request:message.request,error:error.message,activationComparison:error.activationComparison});
        }
        return;
      }
      try {
        const team = lastReview?.rows[message.index];
        let details = team && lastReview.engine.details(team,team.reviewedScore.chartKey);
        const bonus=team?.reviewedScore.eventSongBonus;
        if(details&&bonus>0){
          const scale=value=>applyEventSongBonus(value,bonus);
          details={...details,minimum:scale(details.minimum),maximum:scale(details.maximum),
            average:scale(details.average),
            timeline:details.timeline.map(point=>({...point,score:scale(point.score)})),
          };
        }
        const preview=message.team&&lastPreview?await resultPreview(previewFor(message.team),message.team,message.chartKey):null;
        notify('review-details', { request: message.request, ...preview, details:details??preview?.details });
      } catch (error) {
        notify('review-details', { request: message.request, error: error.message, activationComparison:error.activationComparison });
      }
      return;
    }
    if(message.type==='review-details-simulate'){
      const session=previewSession;
      if(!session||session.request!==message.request)return;
      if(message.action==='cancel')previewSession=null;
      else if(message.action==='stop'){session.run=null;notifyPreview(session);}
      else if(message.action==='rerun')runPreviewSimulation(session,'rerun',initialSimulationDuration);
      else if(message.action==='continue'&&simulationDurations.has(message.durationMs))
        runPreviewSimulation(session,'continue',message.durationMs);
      return;
    }
    if(message.type==='validate-catalog'){
      await verifyOptimizerPack(message.source);
      notify('validated',{});
      return;
    }
    if(message.type==='validate-mobile-scoring'){
      const {verifyMobileScoringRelease}=await import('./team-optimizer-resources');
      const release=await verifyMobileScoringRelease(message.source,message.previous);
      notify('validated',{revision:release.revision});
      return;
    }
    if(!shardCatalog)source=message.source??null;
    if(message.type==='search-catalog'){
      shardReview=null;
      priorityShard=!!message.priority;
      priorityReplay=priorityShard?createPriorityRangeReplay():null;
      shardCatalog=JSON.parse(new TextDecoder().decode(message.bytes));
      return;
    }
    if(message.type==='catalog-coverage'){
      const ids=new Set((await activeData()).cards.map(card=>card.id));
      notify('catalog-coverage',{missing:message.cardIds.filter(id=>!ids.has(id)).length});
    }else if(message.type==='score-lineup'){
      try{notify('lineup-score',{score:await scoreSavedLineup(message.lineup,message.input)});}
      catch(error){notify('lineup-score',{error:error.message,activationComparison:error.activationComparison});}
    }else if(message.type==='catalog'){
      const localMetadata=file=>fetch(`/assets/team-optimizer/${file}.json`).then(response=>response.ok?response.json():{}).catch(()=>({}));
      const [updated,bundled]=await Promise.all([pack(),localMetadata('workspace')]);
      if(!bundled.bundledCardIds?.length)throw Error('The bundled optimizer workspace could not open.');
      const [events,unlocks,eventArt,eventTitles,data,resources]=await Promise.all([
        loadEvents(),loadSongUnlocks(),localMetadata('event-art'),localMetadata('event-titles'),activeData(),
        import('./team-optimizer-resources').then(module=>module.loadOptimizerResources(source?.mobile)),
      ]);
      const gameSongs=resources?.songs.map(song=>({...song,startTime:resources.previewSongStarts?.[song.id]}));
      const challengeStages=await loadChallengeStages(resources);
      notify('catalog',{...buildOptimizerWorkspace({data,events,unlocks,bundledCardIds:bundled.bundledCardIds,bundledSongIds:bundled.bundledSongIds,
        eventArt,eventTitles,updated,gameArtwork:source?.gameCatalog?.artwork,gameSongs,
        gameReleaseId:resources?.releaseId,optimizerSongRules:resources?.optimizerSongRules,
        nextSongRelease:Number.isFinite(nextGameSongRelease)?nextGameSongRelease:undefined}),challengeStages,
        cardFit:cardFitIndex(data,resources)});
    }else if(message.type==='challenge-song'){
      const rows=await challengeSongJob(await dataFor(message.selection),message.payload,message.songId,message.difficulties,message.useGpu,
        (done,total)=>notify('shard-progress',{fraction:done/total}));
      notify('shard-result',{response:rows});
    }else if(message.type==='finish-board'){
      notify('shard-result',{response:await finishBoardTask(await dataFor(message.selection),message.task)});
    }else if(message.type==='reviewed-range'){
      notify('shard-result',{response:await reviewedRangeTask(message)});
    }else if(message.type==='range-finalist'){
      const data=await dataFor(message.selection);
      notify('shard-result',{response:finalizeReferenceSetup(data,message.payload,message.seed,await rangeResources())});
    }else if(message.type==='gpu-board-shard'||message.type==='gpu-priority-shard'){
      const data=await dataFor(message.selection);
      if(shardGpuData!==data){
        shardGpuSearch?.close();
        shardGpuSearch=null;
        shardGpuData=null;
        const {createGpuTeamOptimizer}=await import('./gpu-team-optimizer');
        shardGpuSearch=await createGpuTeamOptimizer(data,message.selection.objective,undefined,priorityShard);
        shardGpuData=data;
        shardPriority=null;
      }
      if(message.type==='gpu-priority-shard'){
        const {selection,payload,reward}=message;
        gpuSearches.set(selection,shardGpuSearch);
        if(payload.boardOpt){
          shardPriority??=createPriorityBoardCache(data,192,message.baseline);
          priorityBoards.set(selection,shardPriority(payload,reward));
        }
        const report=searchReporter(update=>notify('shard-progress',update));
        notify('shard-result',{response:await searchUnitTeams(data,payload,report,selection,[],null,reward)});
      }else notify('shard-result',{response:await shardGpuSearch.plan(message.payload)});
    }else if(message.type==='shard'){
      const data=await dataFor(message.selection);
      let response;
      try{
        let last=-Infinity;
        response=await runCpuJob(data,message.operation,message.payload,(phase,fraction)=>{
          const time=performance.now();
          if(time-last<90)return;
          last=time;
          notify('shard-progress',{phase,fraction});
        });
      }catch(error){
        if(hasBoardProtection(message.payload.boardOpt))throw error;
        if(message.operation==='_hd_plan')response={plan:null};
        else if(message.operation==='_hd_neighbors')response={results:[]};
        else throw error;
      }
      notify('shard-result',{response});
    }else if(message.type==='search'||message.type==='priority-trial'){
      const delegated=message.type==='priority-trial';
      lastReview=null;
      lastPreview=null;
      previewSession=null;
      let request=message.input;
      const priority=request.options?.goal==='next'&&request.priority;
      if(!delegated)priorityReplay=priority?createPriorityRangeReplay():null;
      const meter=searchReporter(update=>notify(delegated?'shard-progress':'progress',update));
      meter(0,1,0,'Preparing search');
      priorityPreviews.clear();
      // Helpers receive one snapshot. Keep the coordinator on that same
      // release even if a song opens between the baseline and the last trial.
      const data=shardCatalog??await activeData();
      if(!delegated)searchCatalog=data;
      if(priority&&request.options.eventPoints){
        // Resolve once from the user's updated catalog. Helpers receive the
        // scoring data but cannot look up a catalog-only chapter on their own.
        const event=(await loadEvents()).find(row=>row.id===request.eventId);
        const chapters=event?.epBonus?.chapters??[];
        const chapter=request.eventChapter==null?automaticChapter(chapters,Date.now()):
          chapters.find(row=>row.number===request.eventChapter);
        if(!chapter)throw Error('Event point rules are unavailable for this event.');
        const seconds=await eventSongSeconds(data,request.options);
        request={...request,eventChapter:chapter.number,priorityEvent:{chapter,seconds}};
      }
      const priorityUnit=priority&&request.objective==='unitScore'?{
        scores:request.useGpu?null:createUnitScreenCache(240000),
        boards:request.boardOpt&&createPriorityBoardCache(data),
      }:null;
      let catalogSent=delegated,backendSent=delegated,gpuCatalog,gpuPlanning;
      const lanes=priority?priorityLanes(request,ports.length):1;
      const controllers=ports.slice(0,lanes-1);
      const helpers=Array.from({length:lanes},()=>[]);
      ports.slice(controllers.length).forEach((port,i)=>helpers[i%lanes].push(port));
      const boardCache=priority&&!priorityUnit&&request.boardOpt?createPriorityBoardCache(data,480):null;
      let baselineBoards,baselineRange;
      const initializedLanes=new Set();
      function takeSeed(lane,input){
        if(!input.boardOpt||initializedLanes.has(lane))return;
        initializedLanes.add(lane);
        const seed={baseline:input.priorityCard.isNew?undefined:baselineBoards,range:baselineRange};
        if(initializedLanes.size===lanes-1)baselineBoards=baselineRange=undefined;
        return seed;
      }
      const emit=(type,value)=>{
        if(type==='search-backend'){
          if(!backendSent)notify(type,value);
          backendSent=true;
        }else if(!priority)notify(type,value);
      };
      // Keep one validated catalog, worker pool and GPU device for the whole
      // search. Only the effective account and the search payload vary by card.
      let control;
      const run=async(input,report,lane)=>{
        if(!priorityUnit&&lane>0){
          // A lane has exclusive use of its ports for the whole trial. Return
          // them when done, including before a second Quick baseline search.
          const baseline=priorityPreviews.get(input.priorityScreen?'screen':'');
          const response=await sendJob(controllers[lane-1],{
            type:'priority-trial',input,rangeMemoryMiB:message.rangeMemoryMiB,...takeSeed(lane,input),
          },(fraction,phase)=>report(0,1,fraction,phase),helpers[lane]);
          priorityPreviews.set(input.priorityCard.id,baseline);
          return response;
        }
        lastReview=null;
        // Transferring CPU ports back gives them fresh JS wrappers. Always
        // reconstruct the pool from the live arrays before a later baseline.
        const pool=priority&&!priorityUnit?lane===0?helpers[0]:[...controllers,...helpers.flat()]:ports;
        const response=await solve(input,report,lane,pool);
        if(!input.priorityCard&&(priority||input.options.goal==='next'&&Number.isFinite(response.baseline)&&
          response.scoringModel!=='steam'&&response.scoringModel!=='mobile')){
          const {data:catalog,payload}=lastPreview;
          control=upgradeControl(catalog,payload,input,{
            engine:lastReview?.engine,event:lastReview?.event,seconds:input.priorityEvent?.seconds,
            resources:response.scoringModel==='mobile-per-note-estimate'?await rangeResources():null,
          });
          if(!priority&&['unitScore','score'].includes(input.objective)){
            const unit=input.objective==='unitScore';
            const field=unit?'displayUnitScore':payload.options.sortBy==='max'?'maxScore':'score';
            updateUpgradeBaseline(response,control,field);
          }
        }
        if(boardCache&&lanes>1&&input.boardOpt&&!input.priorityCard){
          baselineBoards=boardCache.snapshot();
          baselineRange=priorityRanges.get(lastPreview.payload.account.owned)?.snapshot?.();
        }
        // The preview needs only its scenario. Release the handoff closure
        // and its range seed as soon as the baseline is transferred.
        if(priority||delegated)priorityRanges.delete(lastPreview.payload.account.owned);
        if(priority){
          const key=input.priorityScreen?'screen':'';
          if(input.priorityCard)priorityPreviews.set(input.priorityCard.id,priorityPreviews.get(key));
          else priorityPreviews.set(key,lastPreview);
          lastReview=null;
        }
        return response;
      };
      if(delegated){
        const response=await run(request,meter);
        // Card Priority only consumes the best team per chart. Do not
        // clone the whole roster, input and runner-up Board plans back.
        if(response.results)response.results=response.results.slice(0,1);
        for(const group of response.ratingGroups??[])group.results=group.results?.slice(0,1);
        shardPort.postMessage({type:'shard-result',response},ports);
        lastReview=null;
        lastPreview=null;
        return;
      }
      notify('result',priority?await searchCardPriority(data,request,run,meter,priorityChallengers,lanes,trial=>checkedReplay(control,trial)):await run(request,meter));
      if(priority){
        lastReview=null;
        lastPreview=priorityPreviews.get('');
      }

      async function solve(input,meter,lane,ports){
        const unitMode=input.objective==='unitScore';
        const payload=prepareReferenceSearch(data,unitMode?{...input,chartKey:'',options:{
          ...input.options,scoringMode:'generic',songId:null,difficulty:'',pc:false,
          anyDiffMin:1,anyDiffMax:999,anyDiffTypes:undefined,eventBonus:false,eventPoints:false,sortBy:'avg',
        }}:input);
        if(priority||delegated)payload.strictBoardScore=true;
        if((priority||delegated)&&input.priorityCard)applyPriorityCard(data,payload,input);
        const {options}=payload;
        if(input.teamsPerLeader&&input.objective!=='holomemLb'){
          payload.teamsPerLeader=input.teamsPerLeader;
          payload.objective=input.objective;
        }
        for(const owner of input.protectedSavedOwners??[]){
          const {account,boardOpt}=payload;
          const board=account.boards[owner],nodes=data.boards[owner];
          const name=data.cards.find(card=>card.characterId===owner)?.character??owner;
          const rank=boardOpt.maxBoardPoints?data.boardPointLadder.length-1:account.ranks[owner]??(boardOpt.allInvited?1:0);
          const state=nodes&&board&&boardReachability(nodes,board,account.dreamRank);
          if(!state||board.nodes.some(id=>!state.active.has(id))||Object.keys(board.cards).some(id=>!state.active.has(id)))
            throw Error(`${name}’s protected saved Board contains unavailable nodes or Connect slots.`);
          if(state.spent>boardPointsAtRank(data.boardPointLadder,rank))
            throw Error(`${name}’s protected saved Board exceeds the current Board Point budget.`);
        }
        const cardIds=new Set(data.cards.map(card=>card.id));
        const excluded=input.cards.filter(card=>!cardIds.has(card.cardId)).length;
        const unresolved=unresolvedBoardEntries(data,payload.account.boards);
        const boardWarnings=unresolved ? [`${unresolved} imported Board entries are missing from the optimizer catalog. Board estimates may be incomplete.`] : [];
        const notes=[],notices=[];
        const searchNotice=message=>{
          if(!notices.includes(message))notices.push(message);
          if(!notes.includes(message))notes.push(message);
        };
        if(payload.boardOpt&&!payload.boardOpt.maxBoardPoints&&!payload.boardOpt.ignoreExisting){
          const mismatches=boardBudgetMessages(data,payload.account,input);
          if(mismatches.length)boardWarnings.push(`Board Points do not reconcile for ${mismatches.join(', ')}. Check current ranks and Boards in Progress, and catalog updates in Settings.`);
        }
        let selection={objective:input.objective,eventId:options.eventBonus||options.eventPoints?input.eventId:undefined,
          eventChapter:input.eventChapter,eventPoints:options.eventPoints,
          memoryEffect:measuredMemoryEffect(data,options.memories,input.memoryBonusPermil)};
        if((options.eventBonus||options.eventPoints)&&!selection.eventId)throw Error('Choose an event first.');
        if(options.eventPoints&&selection.eventChapter==null){
          const event=(await loadEvents()).find(row=>row.id===selection.eventId);
          selection.eventChapter=automaticChapter(event?.epBonus?.chapters??[],Date.now())?.number;
        }
        // Preparation is paid once per search, even for dozens of leaders.
        // A catalog-only switch of scorer must not credit setup twice.
        const setup=.04/(input.ratingLeaderIds?.length||1);
        const progress=searchStage(meter,setup,1);
        progress(0,1,0,'Preparing teams');
        let jobData=await dataFor(selection);
        const previewData=jobData;
        // One immutable, already validated snapshot per search. A shard never
        // needs to refetch the scoring pack or rebuild active events and cards.
        if(ports.length&&!catalogSent){
          catalogSent=true;
          const encoded=new TextEncoder().encode(JSON.stringify(jobData));
          for(const port of ports){
            const bytes=encoded.slice();
            port.postMessage({type:'search-catalog',bytes,priority:!!priority,source:{mobile:source?.mobile,gameCatalog:{connectCards:source?.gameCatalog?.connectCards}}},[bytes.buffer]);
          }
        }
        if(input.objective==='challengeLive'){
          const result=await runChallengeSearch(jobData,payload,input,selection,ports,progress);
          lastPreview={data:jobData,payload,input,previewData};
          return {...result,unresolved,excluded,notes,notices,boardWarnings};
        }
        if(options.pc){
          selection={...selection,pcGameCharts:true};
          jobData=await dataFor(selection);
        }
        const chart=options.scoringMode==='chart'?selectedChart(jobData,options):null;
        if(options.scoringMode==='chart'&&!chart)throw Error('The selected chart is unavailable in the local optimizer catalog.');
        const gameOnly=chart?.gameOnly===true;
        const websiteMobile=input.preferWebsiteMobile&&!options.pc;
        const mobileRange=websiteMobile&&options.scoringMode==='generic'&&referenceRangeCharts(jobData,options).some(({chart})=>chart.gameOnly);
        const wantsReviewed=input.reviewedMobile===true&&(!websiteMobile||gameOnly||mobileRange)&&['chart','generic'].includes(options.scoringMode)&&
          ['score','event','eventPoints'].includes(input.objective)&&['best','holomem','next'].includes(options.goal);
        const wantsMobileRating=input.reviewedMobile===true&&!options.pc&&input.objective==='holomemLb'&&
          (!websiteMobile||(input.ratingLeaderIds??[options.leaderChar]).some(leader=>
            referenceRatingCandidates(jobData,input,leader).some(({charts})=>charts.some(chart=>chart.gameOnly))))&&
          ['best','holomem','next'].includes(options.goal);
        if(gameOnly&&!options.pc&&!wantsReviewed)throw Error(gameChartCoverageError);
        const createGpu=async()=>{
          if(input.objective==='holomemLb'&&input.ratingLeaderIds?.length>1){
            const {createGpuRatingPool}=await import('./gpu-rating-queue');
            const fastHost=(navigator.hardwareConcurrency||4)>=6&&input.ratingLeaderIds.length>=4;
            const lanes=[1,2,4].includes(input.gpuRatingLanes)?input.gpuRatingLanes:fastHost?4:2;
            return createGpuRatingPool({...selection,priority:!!priority},jobData,lanes,message.gpuHost?(request,ports)=>
              postMessage({type:'gpu-worker',request},ports):undefined,!!payload.boardOpt);
          }
          const {createGpuTeamOptimizer}=await import('./gpu-team-optimizer');
          return createGpuTeamOptimizer(jobData,input.objective,undefined,!!priority||delegated);
        };
        const useGpu=async()=>{
          if(delegated){
            if(shardGpuData!==jobData){
              shardGpuSearch?.close();
              shardGpuSearch=await createGpu();
              shardGpuData=jobData;
            }
            gpuSearch=shardGpuSearch;
          }else if(!gpuSearch||gpuCatalog!==jobData||gpuPlanning!==!!payload.boardOpt){
            gpuSearch?.close();
            gpuSearch=await createGpu();
            gpuCatalog=jobData;
            gpuPlanning=!!payload.boardOpt;
          }
          gpuSearches.set(selection,gpuSearch);
        };
        const bindPriorityBoards=()=>{
          if((!boardCache&&!delegated)||!payload.boardOpt)return;
          if(delegated)shardPriority??=createPriorityBoardCache(data,480,message.baseline);
          const cache=delegated?shardPriority:boardCache;
          priorityBoards.set(selection,cache(payload,input.priorityCard,
            [input.useGpu,input.reviewedMobile,selection.websiteSongsOnly,input.eventId,input.eventChapter,
              !input.useGpu&&extendedCards(data,payload.account,options).length>0]));
        };
        const websiteOnly=async()=>{
          if(withReferenceCharts(jobData)===jobData)return;
          if(!options.pc&&input.objective!=='unitScore'){
            const omitted=input.objective==='holomemLb'
              ?new Set((input.ratingLeaderIds??[options.leaderChar]).flatMap(leader=>referenceRatingCandidates(jobData,input,leader)
                .flatMap(({song,charts})=>charts.filter(chart=>chart.gameOnly).map(chart=>song.id+'_'+chart.type)))).size
              :options.scoringMode==='generic'?referenceRangeCharts(jobData,options).filter(({chart})=>chart.gameOnly).length:0;
            if(omitted)searchNotice(`The Mobile reference estimate excludes ${omitted} selected ${omitted===1?'chart':'charts'} outside its catalog.`);
          }
          selection={...selection,websiteSongsOnly:true};
          jobData=await dataFor(selection);
          // A different chart catalog requires its own cache keys.
          bindPriorityBoards();
          if(input.useGpu)await useGpu();
        };
        if(!options.pc&&!wantsReviewed&&!wantsMobileRating){
          selection={...selection,websiteSongsOnly:true};
          jobData=await dataFor(selection);
        }
        if(websiteMobile)input.mobileChartRange=!!(mobileRange||wantsMobileRating);
        lastPreview={data:jobData,payload,input,previewData};
        bindPriorityBoards();
        if((boardCache||delegated)&&payload.boardOpt&&options.scoringMode==='generic'&&
          input.objective==='score'&&(message.range||!input.priorityCard))
          priorityRanges.set(payload.account.owned,{seed:message.range});
        let compute;
        if(input.useGpu){
          progress(0,1,0,'Starting GPU search');
          await useGpu();
          emit('search-backend',{backend:'gpu'});
          progress(0,1,0,'Finding teams');
        }else{
          emit('search-backend',{backend:'cpu'});
        }
        if(selection.eventId){
          const song=jobData.songs.find(row=>row.id===options.songId);
          if(options.scoringMode!=='chart'||!song||!song.difficulties.some(chart=>chart.type===options.difficulty&&chart.seconds>0))
            throw Error('Choose a playable song and difficulty for this event search.');
          if(options.eventBonus&&!Object.hasOwn(jobData.eventBonus.songs,song.id))
            throw Error('This song is outside the selected event. Choose an event song.');
        }
        if(unitMode){
          const remote=lane>0;
          if(!remote&&priorityUnit?.boards&&payload.boardOpt)
            priorityBoards.set(selection,priorityUnit.boards(payload,input.priorityCard));
          // An off-team Bloom often leaves entire funded plans unchanged.
          // Seed each worker once. It still checks every scenario and team
          // key, including changes to the card's Connect strength.
          const output=remote?
            await sendJob(ports[lane-1],{type:'gpu-priority-shard',selection,payload,reward:input.priorityCard,
              ...takeSeed(lane,input)},
              (fraction,phase)=>progress(0,1,fraction,phase)):
            await searchUnitTeams(jobData,payload,progress,selection,lane===0?[]:ports,priorityUnit,input.priorityCard,data);
          if(priorityUnit){
            const reward=input.priorityCard;
            if(!reward)priorityUnit.current=output.results.slice(0,5);
            else if(!reward.isNew&&!hasBoardBonusTargets(payload.boardOpt)){
              // A Bloom must be allowed to keep the original funded team.
              // Recompute all passive order effects, including any Connect
              // change outside the lineup. A trial never inherits the score.
              const reused=priorityUnit.current.filter(row=>row.order.includes(reward.id)||
                Object.hasOwn(row.boardCards??{},reward.id)&&data.connects?.[reward.id]?.level2Bloom===reward.bloom);
              if(reused.length){
                const rows=reused.map(({order,outfitId,leaderChar,plan})=>({order,outfitId,leaderChar,
                  ...(plan&&{plan:{...plan,scoreAnchor:undefined}})}));
                const original=finalizeUnitScoreOrders(jobData,payload,rows);
                const winner=output.results[0];
                const seed=original[0];
                if(!winner||seed.displayUnitScore>=winner.displayUnitScore*.995){
                  // Match Next upgrades' seeded replan for a close Bloom.
                  // Use the trial's own lane and its new roster. Keep the
                  // unchanged layout in contention if a trade is worse.
                  const choices=[seed];
                  if(payload.boardOpt&&seed.plan?.saves){
                    const job=fixedBoardJob(payload,seed,false);
                    Object.assign(job.payload,{seedBoards:seed.plan.saves,generalist:true,qualityRefine:true});
                    const {plan}=remote?await sendJob(ports[lane-1],{type:'gpu-board-shard',selection,...job},()=>{}):
                      (await dispatchJobs([job],selection,()=>{},[]))[0];
                    if(plan?.saves)choices.push({...plan.after,plan});
                  }
                  const refined=refineBoardRows(jobData,payload,choices);
                  const [candidate]=finalizeUnitScoreOrders(jobData,payload,refined);
                  const team={...candidate,score:undefined,maxScore:undefined,unitScore:undefined};
                  if(!winner||compareUnitScore(team,winner,payload.boardOpt,jobData)<0)
                    output.results=teamsForUi(data,[team],payload,undefined,1);
                }
              }
            }
          }
          if(lanes>1&&payload.boardOpt&&!input.priorityCard)baselineBoards=priorityUnit.boards.snapshot();
          if(gpuSearch)compute={backend:'gpu',...gpuSearch.metrics()};
          return {...output,excluded,boardWarnings,compute};
        }
        const runFallback=job=>runCpuJob(jobData,job.operation,job.payload);
        const runBoard=async(responses,query,report=progress)=>{
          if(hasBoardProtection(query.boardOpt)){
            const candidates=collectBoardFinalists(responses,query.options).slice(0,Math.max(24,query.options.topN));
            const plans=await planReferenceRows(query,candidates,selection,report,ports);
            return candidates.map((row,index)=>plans[index]?{...row,...plans[index].after,plan:plans[index]}:row)
              .sort((a,b)=>compareSongResults(a,b,query.options)).slice(0,query.options.topN);
          }
          return optimizeReferenceBoards(responses,query,{
            workerCount:ports.length,
            planMemo:!gpuSearch&&priorityRangePlan(query)?priorityBoards.get(selection):undefined,
            runJob:(slot,job)=>sendJob(ports[slot],{type:'shard',selection,...job},()=>{}),
            runFallback,onProgress:report,
          });
        };
        if(input.objective==='holomemLb'){
          const driver={
            reusePlans:!!gpuSearch,
            finishBoards:(groups,report)=>finishBoardGroups(jobData,selection,ports,groups,'rating',
              (done,total)=>report(done,total,.85+.15*done/total,'Checking Board trades')),
            replanNeighbors:(query,rows)=>replanChartNeighbors(jobData,query,rows,selection,ports),
            resetFreePlans:(query,rows)=>resetFreeRatingPlans(jobData,query,rows,selection,ports),
            // A whole-run catalog change replaces and closes the old GPU
            // engine. Resolve the queue at dispatch, just like solve and plan.
            rankFundedTeams:gpuSearch?(...args)=>gpuSearch.rankFundedTeams(...args):undefined,
            ...(gpuSearch&&{refine:async jobs=>(await runJobs(jobs.map(({query,row,donorLayouts,quality})=>({
              operation:'_hd_plan',payload:{...query,options:{...query.options,leaderMode:'fixed'},
                team:row.order,outfitId:row.outfitId,leaderChar:row.leaderChar,seedBoards:row.plan.saves,
                donorLayouts,generalist:true,qualityRefine:quality},
            })),selection,()=>{},ports)).map(result=>result.plan)}),
            solve:async(query,ratingProgress=progress,{rawJoint=false}={})=>{
              const responses=await solveShards(query,selection,ratingProgress,ports);
              if(gpuSearch){
                const rows=responses[0]?.results??[];
                return query.boardOpt||query.ratingScout?rows:gpuSearch.rankResults(query,rows);
              }
              if(query.limits.jointBoards)return rawJoint?collectBoardFinalists(responses,query.options):runBoard(responses,query);
              return mergeReferenceResults(responses,query.options);
            },
            plan:(query,rows,ratingProgress=progress,{maxRows=rows.length,fullCount}={})=>
              planReferenceRows(query,rows.slice(0,maxRows),selection,ratingProgress,ports,
                gpuSearch?Math.min(5,fullCount??maxRows):fullCount),
            onProgress:progress,
          };
          const ratingInput={...input,ratingNow:input.ratingNow??Date.now()};
          const displayRating=(rating,query,mobile)=>{
            const displayRows=(rows,charts)=>withDisplayUnitScores(jobData,query,teamsForUi(jobData,mobile?rows.map(reviewedResultScores):rows,query,charts)).map(team=>{
              if(!mobile)return team;
              const reviewIndex=lastReview.rows.push(mobile.team(team))-1;
              return {...team,reviewIndex};
            });
            const results=displayRows(rating.results,rating.scoringCharts);
            const primary=rating.byMax?'maxScore':'score',other=rating.byMax?'score':'maxScore';
            const ratingGroups=rating.ratingGroups.map(group=>{
              const rows=displayRows(group.results,[group]);
              return query.boardOpt&&rows.length?{...group,best:rows[0][primary],rating:rows[0].rating,results:rows}:
                {...group,results:rows};
            });
            if(!query.boardOpt)return {...rating,results,ratingGroups};
            const winners=ratingGroups.length?ratingGroups.slice(0,3).map(g=>g.results[0]):results.slice(0,1);
            const contributors=results[0]?.reviewedScore?.ratingSongs?.slice(0,3)??results[0]?.ratingContributors??
              (rating.ratingContributors??[]).map(chart=>{
                const team=ratingGroups.find(g=>g.songId===chart.songId)?.results[0];
                return team?{...chart,score:team[primary],otherScore:team[other],rating:team.rating}:chart;
              });
            const hidden=contributors.filter(c=>c.boardCost).map(c=>c.boardCost);
            const boardCost=boardCostSummary([...winners.map(row=>row?.plan),...hidden],jobData);
            const displayed={...rating,results,ratingGroups,ratingContributors:contributors,boardCost,ratingResets:boardCost.resetCount};
            if(query.boardOpt.preferFewerResetBoards){
              const owners=winners.flatMap(row=>(row?.plan?.changes??[]).filter(c=>c.resets.length).map(c=>c.owner));
              displayed.ratingResetMembers=new Set([...owners,...contributors.flatMap(chart=>chart.resetOwners??[])]).size;
              boardCost.resetMembers=displayed.ratingResetMembers;
            }
            return displayed;
          };
          if(input.ratingLeaderIds){
            const names=new Map(data.cards.map(card=>[card.characterId,card.character]));
            const leaders=[...new Set(input.ratingLeaderIds)].filter(id=>names.has(id));
            if(!leaders.length)throw Error('No Holomems match the leader filter.');
            const total=leaders.length;
            const requested=Number.isInteger(input.ratingQuickLimit)&&input.ratingQuickLimit>0?input.ratingQuickLimit:0;
            const limit=Math.min(total,requested);
            const batchPayload={...payload,options:{...options,leaderMode:'auto',outfitId:null}};
            const runBatch=async mobile=>{
              lastPreview={data:jobData,payload:batchPayload,input:mobile?input:{...input,preferWebsiteMobile:true,mobileChartRange:false},previewData};
              lastReview=mobile?{engine:mobile.engine,rows:[]}:null;
              const ratingLeaders=[];
              const concurrency=gpuSearch?.leaderConcurrency??1;
              const summary={ratingLeaders,leaderTotal:total,results:[],ratingGroups:[],byMax:options.sortBy==='max',
                excluded,notes,notices,boardWarnings,scoringModel:mobile?(options.pc?'steam':'mobile'):'website'};
              if(limit)summary.quickTop={limit:requested,screened:null};
              emit('rating-batch',summary);
              let finalists=leaders.map(leaderId=>({leaderId,candidateCharts:referenceRatingCandidates(jobData,ratingInput,leaderId)}));
              const queryFor=leaderId=>({...batchPayload,options:{...batchPayload.options,leaderChar:leaderId}});
              if(limit){
                const screened=[];
                // The CPU planner implements the same compact ratingScout sweep
                // on local kernels. Avoid a full, sharded solve per extended
                // skill for every probe. Next retains its pull search and the
                // same starting Power-Up override applied by runCpuJob.
                const cpuScout=gpuSearch?null:await cpuPlanner(jobData,'holomemLb');
                const startingBonus=cpuScout&&options.goal==='next'&&options.powerUpOverride==null?
                  referencePowerUpBonus(batchPayload.account.owned,jobData,options.cardPool):null;
                const scout={
                  solve:query=>cpuScout?cpuScout.solve(startingBonus==null?query:
                    {...query,options:{...query.options,powerUpOverride:startingBonus}}):driver.solve(query,()=>{}),
                  plan:(query,rows)=>planReferenceRows(query,rows,selection,()=>{},ports,undefined,true),mobile,
                };
                let scanned=0;
                progress(0,total,0,'Screening leaders');
                // Each scout starts with just one job. Let idle Board lanes
                // help here without increasing simultaneous full searches.
                await eachLeader(finalists,gpuSearch?.scoutConcurrency??concurrency,async(row,index)=>{
                  if(row.candidateCharts.length)screened[index]={...row,
                    forecast:await forecastRating(jobData,queryFor(row.leaderId),ratingInput,row.candidateCharts,scout)};
                  progress(++scanned,total,.2*scanned/total,`Screening leaders · ${scanned} of ${total}`);
                });
                finalists=shortlistRatingLeaders(screened.filter(Boolean),limit,input.ratingPlacementRows);
                summary.quickTop.screened=total;
                summary.leaderTotal=finalists.length;
                emit('rating-batch',summary);
              }
              let completedWork=0;
              const start=limit ? .2 : 0;
              await eachLeader(finalists,concurrency,async({leaderId,candidateCharts})=>{
                const name=names.get(leaderId);
                let leaderProgress=0,previousStage;
                const update=phase=>progress(ratingLeaders.length,finalists.length,
                  start+(1-start)*completedWork/finalists.length,phase);
                const report=(done,jobs,fraction,phase)=>{
                  const next=Math.max(leaderProgress,Math.min(.99,fraction||0));
                  if(next===leaderProgress&&phase===previousStage)return;
                  completedWork+=next-leaderProgress;
                  leaderProgress=next;
                  previousStage=phase;
                  update(concurrency>1?`Searching leaders · ${ratingLeaders.length} of ${finalists.length} complete`:
                    `${name}${phase?' · '+phase:''}`);
                };
                if(concurrency===1)update(name);
                const row={leaderId,name};
                if(candidateCharts.length){
                  const query=queryFor(leaderId);
                  const rating=await searchReferenceRating(jobData,query,{...ratingInput,leaderCharacterId:leaderId},{
                    ...driver,candidateCharts,onProgress:report,prepareMobile:mobile?()=>mobile:undefined,
                  });
                  if(rating.results.length||rating.ratingGroups.length)Object.assign(row,displayRating(rating,query,mobile));
                  else row.status='No matching team';
                }else row.status='No eligible charts';
                ratingLeaders.push(row);
                emit('rating-leader',{leader:row});
                completedWork+=1-leaderProgress;
                update(`Searching leaders · ${ratingLeaders.length} of ${finalists.length} complete`);
              });
              if(gpuSearch)summary.compute={backend:'gpu',...gpuSearch.metrics()};
              return summary;
            };
            if(wantsMobileRating){
              try{
                const charts=new Map();
                for(const leader of leaders)for(const {song,charts:candidates} of referenceRatingCandidates(jobData,ratingInput,leader)){
                  for(const chart of candidates){
                    const key=song.id+'_'+chart.type;
                    charts.set(key,{key,level:chart.level,notes:chart.notes});
                  }
                }
                if(charts.size){
                  const mobile=await prepareMobileRating(jobData,batchPayload,input,[...charts.values()],selection,ports);
                  return await runBatch(mobile);
                }
              }catch(error){
                if(!(error instanceof MobileCoverageError))throw error;
                if(options.pc)throw steamCoverageError(error);
                notes.push(mobileCoverageMessage(error));
                meter.restart('Searching with score estimates',setup);
              }
            }
            await websiteOnly();
            return runBatch(null);
          }
          let rating,mobile;
          if(wantsMobileRating){
            try {
              rating=await searchReferenceRating(jobData,payload,ratingInput,{...driver,prepareMobile:async charts=>{
                mobile=await prepareMobileRating(jobData,payload,input,charts,selection,ports);
                return mobile;
              }});
            }catch(error){
              if(!(error instanceof MobileCoverageError))throw error;
              if(options.pc)throw steamCoverageError(error);
              mobile=null;
              notes.push(mobileCoverageMessage(error));
              meter.restart('Searching with score estimates',setup);
            }
          }
          if(!rating){
            await websiteOnly();
            lastPreview={data:jobData,payload,input:{...input,preferWebsiteMobile:true,mobileChartRange:false},previewData};
            const candidateCharts=referenceRatingCandidates(jobData,ratingInput,ratingInput.leaderCharacterId||options.leaderChar);
            const key=!gpuSearch&&referenceRatingKey(payload,input,candidateCharts);
            rating=!gpuSearch&&lastReferenceRating?.key===key?lastReferenceRating.result:
              await searchReferenceRating(jobData,payload,ratingInput,{...driver,candidateCharts});
            if(!gpuSearch)lastReferenceRating={key,result:rating};
          }
          if(mobile)lastReview={engine:mobile.engine,rows:[]};
          if(gpuSearch)compute={backend:'gpu',...gpuSearch.metrics()};
          return {...displayRating(rating,payload,mobile),excluded,notes,notices,boardWarnings,compute,
            scoringModel:mobile?(options.pc?'steam':'mobile'):'website'};
        }
        if(wantsReviewed){
          try{
            const mobile=await runReviewedMobile(jobData,payload,input,selection,progress,ports,message.rangeMemoryMiB,priority&&!input.priorityCard);
            if(mobile){
              if(gpuSearch)compute={backend:'gpu',...gpuSearch.metrics()};
              return {...mobile,scoringModel:options.pc?'steam':'mobile',unresolved,excluded,notes,notices,boardWarnings,compute};
            }
            if(options.pc)throw new MobileCoverageError('No eligible lineup has a verified Steam chart score.');
          }catch(error){
            if(!(error instanceof MobileCoverageError))throw error;
            if(options.pc&&!missingSteamCoverage(error))throw steamCoverageError(error);
            if(gameOnly&&!options.pc)throw Error(`${gameChartCoverageError} ${mobileCoverageMessage(error)}`);
            notes.push(options.pc?pcEstimateNotice:mobileCoverageMessage(error));
            meter.restart(options.pc?'Searching with PC estimates':'Searching with score estimates',setup);
          }
        }
        if(gameOnly&&!options.pc)throw Error(gameChartCoverageError);
        const perNote=wantsReviewed&&!options.pc&&!websiteMobile&&input.objective==='score'&&options.scoringMode==='generic';
        if(!options.pc&&!perNote)await websiteOnly();
        if(options.scoringMode==='generic'&&(options.pc||jobData!==previewData)&&referenceRangeCharts(jobData,options).length===0)
          throw Error('Verified Mobile scoring is unavailable for this chart range with the selected setup.');
        lastPreview={data:jobData,payload,input:{...input,pcEstimate:options.pc,preferWebsiteMobile:true,mobileChartRange:false},previewData};
        const seconds=options.eventPoints?input.priorityEvent?.seconds??await eventSongSeconds(jobData,options):null;
        async function referenceFinalists(request,report){
          const query={...request,options:{...request.options,topN:Math.max(6,request.options.topN)}};
          const planning=query.boardOpt&&query.options.goal!=='next';
          const split=planning ? .27 : .72;
          const responses=await solveShards(query,selection,searchStage(report,0,split,query.options.goal==='next'?'Checking upgrades':'Finding teams'),ports);
          const boards=searchStage(report,split,.73,'Planning Boards');
          const merged=mergeReferenceResults(responses,query.options);
          let seeds;
          if(gpuSearch){
            seeds=await gpuSearch.rankResults(query,responses[0]?.results??[]);
            if(query.boardOpt&&query.options.goal!=='next'){
              seeds=seeds.slice(0,Math.max(8,query.options.topN));
              const plans=await planReferenceRows(query,seeds,selection,boards,ports,Math.min(6,seeds.length));
              seeds=seeds.map((row,index)=>plans[index]?{...row,...plans[index].after,plan:plans[index]}:row);
            }
          }else if(query.limits.jointBoards)seeds=await runBoard(responses,query,boards);
          else seeds=responses.flatMap(response=>response.results??[]);
          // The native lineup and Board phases use the full worker pool.
          // Six Mobile finalists take two waves on three scorers. A fourth
          // and fifth copy of the note tables don't reduce that wave count.
          const replayPorts=perNote&&priorityBoards.has(selection)&&!gpuSearch?ports.slice(0,3):ports;
          const rows=await finalizeReferenceOrders(jobData,request,seeds,searchStage(report,.73,planning ? .78 : .96,'Checking slot orders'),replayPorts,selection,perNote);
          if(planning)report(0,1,.78,'Testing alternative lineups');
          const alternatives=options.eventPoints||options.pc?[]:await replanChartNeighbors(jobData,request,rows,selection,ports,
            searchStage(report,.78,.87,'Testing alternative lineups'));
          const localReplay=alternatives.length||rows.length<=1||!replayPorts.length;
          const resources=perNote&&request.boardOpt&&localReplay?await rangeResources():null;
          const checked=alternatives.map(row=>finalizeReferenceSetup(jobData,request,row,resources));
          const combined=rows.concat(checked);
          const trades=searchStage(report,planning ? .87 : .96,.995,'Checking final Boards');
          if(request.boardOpt)trades(0,combined.length,0);
          // Keep the split primary/reserve trade route for small slates.
          const tradePorts=request.boardOpt?.infiniteMaterials&&ports.length>=2*combined.length?ports:replayPorts;
          const refined=request.boardOpt&&!options.pc&&!options.eventPoints&&combined.length>1?
            (await finishBoardGroups(jobData,selection,tradePorts,[{query:request,rows:combined}],perNote?'range':'chart',trades))[0]:
            refineBoardRows(jobData,request,combined,{
            payout:options.eventPoints?row=>referenceEventPoints(row,seconds,input.liveBoost,input.holoPassport):undefined,
            verify:(row,ctx)=>finalizeReferenceSetup(jobData,request,row,resources,ctx),rangeResources:resources,
          });
          const winners=checked.length?mergeReferenceResults([{results:refined}],request.options,
            rows=>orderByBoardCost(rows,request,jobData,true)).results:refined;
          return {rows:winners,baseline:merged.baseline,evaluated:responses.length};
        }
        const output=await searchLeaderTeams(jobData,payload,progress,async(payload,progress)=>{
          const {options}=payload;
          const compareCurrent=options.goal==='next'&&input.objective==='score';
          let {rows,baseline,evaluated}=await referenceFinalists(payload,searchStage(progress,0,compareCurrent ? .66 : 1));
          if(compareCurrent&&baseline>0){
            const focusCardIds=payload.extras.nextDeck??[];
            const current=await referenceFinalists({...payload,strictBoardScore:true,limits:{...payload.limits,jointBoards:!!payload.boardOpt},
              options:{...options,cardPool:'owned',goal:focusCardIds.length?'holomem':'best',focusCardIds,topN:1}},
              searchStage(progress,.66,1,'Checking current team'));
            baseline=current.rows[0]?.[options.sortBy==='max'?'maxScore':'score']??null;
          }
          if(options.eventPoints){
            const cards=new Map(jobData.cards.map(card=>[card.id,card]));
            rows=rows.map(row=>{
              const perCard=referenceEventCardBonuses(jobData.epBonus,row.order.map(id=>cards.get(id)),
                id=>row.pulls?.find(pull=>pull.id===id)?.bloom??payload.account.owned[id]?.bloom??0);
              const plan=row.plan;
              const displayPlan=plan&&[plan.before,plan.after].every(side=>Number.isFinite(side?.epPermil))?
                {...plan,presentationBefore:referenceEventPoints(plan.before,seconds,input.liveBoost,input.holoPassport),
                  presentationAfter:referenceEventPoints(plan.after,seconds,input.liveBoost,input.holoPassport)}:plan;
              return {...row,...referenceEventPoints(row,seconds,input.liveBoost,input.holoPassport),
                ...(displayPlan?{plan:displayPlan}:{}),eventCardBonuses:perCard.reduce((sum,value)=>sum+value,0)===row.epPermil?perCard:null};
            });
          }
          const results=withDisplayUnitScores(jobData,payload,teamsForUi(data,rows,payload,undefined,options.topN));
          return {results,baseline,reviewedCount:0,evaluated};
        });
        if(gpuSearch)compute={backend:'gpu',...gpuSearch.metrics()};
        return {...output,scoringModel:output.results[0]?.rangeCoverage?.perNote?'mobile-per-note-estimate':
          options.pc?'game-pc-estimate':'website',
          unresolved,excluded,notes,notices,boardWarnings,compute};
      }
    }
  }catch(error){notify('error',{message:error instanceof Error?error.message:String(error),activationComparison:error?.activationComparison,
    ...(error?.name==='OptimizerGpuError'?{code:'gpu'}:
      message.type==='reviewed-range'&&error instanceof MobileCoverageError?{code:'mobile-coverage'}:{})});}
  finally{
    if(message.type==='search'){
      priorityReplay=undefined;
      searchCatalog=undefined;
    }
    if(message.type!=='priority-trial'){
      gpuSearch?.close();
      for(const port of ports)port.close();
    }
  }
});
