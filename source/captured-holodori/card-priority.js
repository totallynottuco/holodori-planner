import {prepareReferenceSearch} from './reference-team-solver.js';
import {referencePowerUpBonus} from './reference-rating-math.js';
import {nextAcquisitionFilter} from './acquisition-exchanges.js';
import {isTeamCardEligible} from './team-card-pool.js';
import {boardPlanningBaseline} from './board-protection.js';
import {ratingTotals,boardCostSummary,compareEffort} from './optimizer-score-order.js';
import {rankedRatingLeaders} from './leaderboard-placement.js';
import {MobileCoverageError} from './reviewed-mobile-search.js';

// Each trial is a one-copy change to the same effective roster. The pool only
// restricts the reward, never the teammates, outfits or existing Connect cards.
export function priorityCandidates(data,input,account){
  const {ids,kind}=input.priority;
  const pool=new Set(ids),skip=new Set();
  const accepts=nextAcquisitionFilter(input.nextAcquisition);
  const candidates=[];
  for(const card of data.cards){
    const {id,maxLevel,maxBloom}=card;
    if(!pool.has(id)||skip.has(id)||!isTeamCardEligible(card,input.options))continue;
    const previous=account.owned[id],isNew=!previous?.owned;
    if(isNew?kind==='bloom':kind==='new'||previous.bloom>=maxBloom)continue;
    if(accepts&&!accepts([{id,new:isNew,copies:1}]))continue;
    const level=isNew?Math.min(maxLevel,Math.max(1,input.nextEntry?.level??maxLevel)):previous.level;
    const bloom=isNew?Math.min(maxBloom,Math.max(0,input.nextEntry?.bloom??0)):previous.bloom+1;
    candidates.push({id,isNew,level,bloom,previousBloom:previous?.bloom??0});
    skip.add(id);
  }
  return candidates;
}

function powerGain(data,input,card,entry,previous,base){
  const preset=input.powerUpPreset??'auto';
  if(!['auto','search'].includes(preset)||input.options.powerUpOverride!=null||base>=5000)return 0;
  // Auto includes the whole live collection, even cards outside the Planner roster.
  const level=preset==='auto'?input.cards?.find(row=>row.cardId===card.id)?.level:previous?.level;
  const subset={...data,cards:[card]};
  const points=level=>level?referencePowerUpBonus({[card.id]:{owned:true,level}},subset,'owned'):0;
  return Math.max(0,Math.min(5000-base,points(entry.level)-points(level)));
}

// Called after applying custom levels, Planner goals and any outfit assumption.
export function applyPriorityCard(data,payload,input){
  const {id,level,bloom}=input.priorityCard;
  const {account,options,extras}=payload;
  const card=data.cards.find(c=>c.id===id);
  if(!card)throw Error('The recommended card is no longer available in the catalog.');
  const previous=account.owned[id];
  const entry={...previous,owned:true,level:Math.max(previous?.level??0,Math.min(level,card.maxLevel)),
    bloom:Math.max(previous?.bloom??0,Math.min(bloom,card.maxBloom))};
  account.owned={...account.owned,[id]:entry};
  extras.accountOwned={...extras.accountOwned,[id]:entry};
  if(options.boardConnectEntries?.[id])delete options.boardConnectEntries[id];
  if(previous?.owned&&previous.level===entry.level)return;
  const costumes=Object.keys(data.costumes).filter(key=>data.costumes[key].cardId===id);
  account.ownedCostumeIds=[...new Set([...account.ownedCostumeIds,...costumes])];
  options.powerUpOverride+=powerGain(data,input,card,entry,previous,options.powerUpOverride);
}

function priorityMetric(input){
  if(input.ratingPlacementRows&&Object.keys(input.ratingPlacementRows).length)return ['Global place',null];
  if(input.objective==='holomemLb')return ['Holomem Rating',null];
  if(input.objective==='unitScore')return ['Unit Score','displayUnitScore'];
  const max=input.options.sortBy==='max';
  if(input.objective==='eventPoints')return ['Event Points',max?'eventPointsMax':'eventPointsAvg'];
  return max?['Max score','maxScore']:['Average score','score'];
}

function bestOutcome(response,input,field,card){
  let result=response,place;
  if(response.ratingLeaders){
    const eligible=response.ratingLeaders.filter(row=>row.ratingTotal>0);
    const standings=Object.fromEntries(Object.entries(input.ratingPlacementRows??{}).map(([id,rows])=>[id,{rows}]));
    const best=rankedRatingLeaders(eligible,standings,input.ratingPlacementRows?'placement':'rating',false)[0];
    result=best?.row;
    place=best?.place;
  }
  const attach=team=>team&&({...team,priorityId:card?.id??(input.priorityScreen?'screen':''),
    ...(card?{priorityCard:{id:card.id,level:card.level,bloom:card.bloom}}:{})});
  const team=attach(result?.results?.[0]);
  const ratingGroups=result?.ratingGroups?.filter(group=>group.results?.length).map(group=>({...group,results:[attach(group.results[0])]}));
  const value=field?team?.[field]:input.ratingPlacementRows?place?.first:result?.ratingTotal;
  if(!Number.isFinite(value)||!team&&!ratingGroups?.length)return null;
  const ties=ratingTotals(result.ratingContributors??[]);
  const secondary=field==='maxScore'?team.score:field==='score'?team.maxScore:
    field==='eventPointsMax'?team.eventPointsAvg:field==='eventPointsAvg'?team.eventPointsMax:result.ratingTotal;
  return {value,team,ratingGroups,contributors:result.ratingContributors,leaderId:result.leaderId??team?.leaderChar??ratingGroups?.[0]?.results[0].leaderChar,
    secondary:secondary??0,tieScore:ties.tieScore,otherScore:ties.otherScore,placeLast:place?.last,boardCost:result.boardCost};
}

function benefit(data,trial,card,power,startingConnects){
  const roles=[];
  const teams=trial.ratingGroups?.length?trial.ratingGroups.slice(0,3).map(group=>group.results[0]):[trial.team];
  if(teams.some(row=>row.cardIds.includes(card.id)))roles.push('Lineup');
  if(card.isNew&&teams.some(row=>data.costumes[row.outfitId]?.cardId===card.id))roles.push('Outfit');
  const shape=data.connects?.[card.id];
  const boosts=card.isNew||!shape?.levels||shape.level2Bloom>card.previousBloom&&
    shape.level2Bloom<=card.bloom&&shape.levels[1]?.permil>shape.levels[0]?.permil;
  if(boosts&&teams.some(row=>row.boardCards?Object.hasOwn(row.boardCards,card.id):startingConnects.has(card.id)))roles.push('Connect');
  if(power)roles.push('Power-Up');
  return roles;
}

const compareTies=(a,b)=>(a.placeLast??0)-(b.placeLast??0)||b.secondary-a.secondary||
  b.tieScore-a.tieScore||b.otherScore-a.otherScore;

class MixedScoringModels extends Error {}

export async function searchCardPriority(data,input,run,report,challengers,workers=1,control){
  try{
    return await rankCards(data,input,run,report,challengers,workers,control);
  }catch(error){
    if(!(error instanceof MixedScoringModels))throw error;
    // Never compare a verified score to an estimate. If one candidate
    // forces a fallback, use the same model for the entire pool.
    report.restart?.('Rechecking cards with one scoring model');
    const ranked=await rankCards(data,{...input,reviewedMobile:false},run,report,challengers,workers,control);
    ranked.notices.push('Scoring coverage was incomplete. All cards use the same estimate.');
    return ranked;
  }
}

// Each helper holds a catalog and its own GPU buffers. Scale out only
// for large slates on machines reporting enough memory and spare cores.
// The coordinator also handles one trial.
export function priorityGpuHelpers(count,{hardwareConcurrency:threads,deviceMemory:memory}){
  return count>=42&&threads>=16&&memory>=16?6:4;
}

// A worker owns its own chart tables, catalog, search caches and device
// buffers. Limit physical copies independently of logical solver partitions.
// Accept a missing Windows reading (browser tests or non-Windows hosts).
export function upgradeWorkerLimit(input,capacity,available,hardware){
  const low=available!=null&&available<4096;
  const ample=available!=null&&available>=10240;
  const range=input.objective==='score'&&input.options.scoringMode==='generic'&&!input.options.pc;
  let limit;
  if(input.useGpu){
    // Include the coordinator when sizing the pool. On an especially
    // constrained machine it can perform the whole GPU search on its own.
    if(range)limit=low?0:ample?2:1;
    else if(input.objective==='unitScore'&&input.priority)
      limit=low?1:ample?priorityGpuHelpers(input.priority.ids.length,hardware):3;
    else limit=low?1:ample?3:2;
  }else limit=low?2:range?4:ample?8:6;
  return Math.min(capacity,limit);
}

// Stop before the renderer runs out of commit space. No partial ranking
// can be mistaken for a completed search.
export const criticalSearchMemory=mib=>Number.isFinite(mib)&&mib<768;

// Split only independent trials. CPU lanes still run every logical solver
// shard, with a smaller private set of helper ports per trial. Multi-leader
// searches already have a pool of their own.
export function priorityLanes(input,ports){
  if(!input.boardOpt||input.ratingLeaderIds?.length||input.objective==='challengeLive')return 1;
  if(input.useGpu)return ports+1;
  if(input.objective==='unitScore')return 1;
  return Math.max(1,Math.floor((ports+1)/4));
}

export function prioritySearchCount(count,limit){
  if(!limit)return count;
  return Math.min(count,Math.max(10,limit*2,limit+5));
}

async function rankCards(data,input,run,report,challengers,workers=1,control){
  const {priority,options}=input;
  const compare=(a,b)=>Number(!!a.screened)-Number(!!b.screened)||b.gain-a.gain||
    compareTies(a,b)||compareEffort(a.boardCost,b.boardCost,input.boardOpt,data)||a.id.localeCompare(b.id);
  const locked=input.nextDeck??input.lockedCardIds??[];
  const base={...input,priority:undefined,teamsPerLeader:0,nextDeck:undefined,lockedCardIds:locked,
    nextAcquisition:undefined,ratingSongCount:Math.max(3,input.ratingSongCount??5),ratingNow:input.ratingNow??Date.now(),
    options:{...options,goal:locked.length?'holomem':'best',focusCardIds:locked}};
  if(input.ratingPlacementRows&&!Object.keys(input.ratingPlacementRows).length)
    throw Error('Refresh Leaderboards or rank by Holomem Rating. No standings are available.');
  const seed=prepareReferenceSearch(data,base);
  const cards=priorityCandidates(data,input,seed.account);
  if(!cards.length)throw Error('No eligible upgrades. Check the card pool, Bloom limits and exclusions.');
  // Run trials with the same Power-Up and Connect geometry together. This
  // only schedules work. Both screening and final ranking use compare().
  const batches=new Map();
  if(seed.boardOpt){
    const catalog=new Map(data.cards.map(c=>[c.id,c]));
    batches.set('owned',{gain:0,batch:[]});
    for(const entry of cards){
      const shape=data.connects?.[entry.id];
      const gain=entry.isNew?powerGain(data,input,catalog.get(entry.id),entry,null,seed.options.powerUpOverride):0;
      const tier=shape?.level2Bloom&&entry.bloom>=shape.level2Bloom?1:0;
      const key=entry.isNew?JSON.stringify([gain,shape?.extent,shape?.levels?.[tier]?.permil]):'owned';
      if(!batches.has(key))batches.set(key,{gain,batch:[]});
      batches.get(key).batch.push(entry);
    }
    cards.length=0;
    // Keep each Power-Up total contiguous even on a single search lane.
    // The formation cache is invalidated whenever that total changes.
    const byPower=new Map();
    for(const {gain,batch} of batches.values()){
      if(!byPower.has(gain))byPower.set(gain,[]);
      byPower.get(gain).push(...batch);
    }
    for(const group of byPower.values())cards.push(...group);
  }
  const [metric,field]=priorityMetric(input);
  const count=cards.length;
  const hidden=new Set(priority.excluded);
  const full=priority.depth==='quick'&&seed.boardOpt?prioritySearchCount(count,priority.limit):count;
  const screening=full<count;
  let model,baseline;
  const notices=new Set(),warnings=new Set();
  async function evaluate(params,card,sub,lane){
    sub.restart=()=>{};
    sub(0,1,0);
    const response=await run({...params,priorityCard:card},sub,lane);
    if(model&&response.scoringModel!==model)throw new MixedScoringModels('No single scoring model covers these cards.');
    model=response.scoringModel;
    for(const note of response.notices??[])notices.add(note);
    for(const note of response.boardWarnings??[])warnings.add(note);
    if(!card)baseline=response;
    const outcome=bestOutcome(response,params,field,card);
    if(!outcome)throw Error('No comparable team found. Check the roster, leader and chart settings.');
    return outcome;
  }
  async function series(params,list,start,span,screened){
    const boards=boardPlanningBaseline(seed.account.boards,params.boardOpt);
    const startingConnects=new Set(Object.values(boards).flatMap(board=>Object.values(board.cards)));
    const trials=screened?list.length:full;
    // Unit trials are short enough to amortize setup across two per worker.
    const capacity=input.objective==='unitScore'?Math.floor(trials/2):trials;
    const concurrency=batches.size?Math.min(workers,Math.max(1,capacity)):1;
    // The baseline runs alone, then several cards can run at once. Count
    // it as one batch so the clock doesn't extrapolate a serial baseline
    // over every parallel trial. Keep the visible counts in actual cards.
    const total=trials+1,work=concurrency+trials;
    let before=await evaluate(params,undefined,(done,jobs,fraction)=>
      report(0,total,start+span*concurrency*(fraction??done/Math.max(jobs,1))/work,'Finding current best'));
    const initial=before;
    if(!screened&&screening){
      const eligible=reserves.filter(row=>!hidden.has(row.id));
      const teams=before.ratingGroups?.length?before.ratingGroups.slice(0,3).map(g=>g.results[0]):
        baseline.results?.length?baseline.results:[before.team];
      const potential=challengers?.(data,seed,teams,eligible)??[];
      // Keep the requested top results and use spare slots for challengers.
      const chosen=new Set(eligible.slice(0,priority.limit).map(row=>row.id));
      for(const id of [...potential,...eligible.map(r=>r.id),...reserves.map(r=>r.id)]){
        if(chosen.size===full)break;
        chosen.add(id);
      }
      list=cards.filter(card=>chosen.has(card.id));
      reserves=reserves.filter(row=>!chosen.has(row.id));
    }
    const rows=[];
    const delta=(trial,start)=>input.ratingPlacementRows?start.value-trial.value:trial.value-start.value;
    const improves=(trial,start)=>delta(trial,start)>0||delta(trial,start)===0&&compareTies(trial,start)<0;
    const fractions=new Float64Array(concurrency);
    const phase=screened?'Screening cards':'Ranking cards';
    async function scoreCard(card,lane){
      const sub=(done,jobs,fraction)=>{
        const index=rows.length+1;
        fractions[lane??0]=Math.max(fractions[lane??0],fraction??done/Math.max(jobs,1));
        const progress=concurrency+rows.length+fractions.reduce((sum,value)=>sum+value,0);
        report(index,total,start+span*progress/work,phase+' · '+index+' of '+trials);
      };
      const trial=await evaluate(params,card,sub,lane);
      fractions[lane??0]=0;
      const power=card.isNew&&powerGain(data,input,data.cards.find(c=>c.id===card.id),card,null,seed.options.powerUpOverride)>0;
      const roles=benefit(data,trial,card,power,startingConnects);
      if(control&&improves(trial,initial)){
        let replay;
        try{replay=control(trial);}
        catch(error){
          if(!(error instanceof MobileCoverageError))throw error;
          throw new MixedScoringModels(error.message,{cause:error});
        }
        if(replay){
          const alternate={score:'maxScore',maxScore:'score',eventPointsAvg:'eventPointsMax',eventPointsMax:'eventPointsAvg'};
          const tested=field?{value:replay[field],secondary:replay[alternate[field]]??0,tieScore:0,otherScore:0}:replay;
          if(Number.isFinite(tested.value)&&improves(tested,before)){
            // The replay keeps the funded nodes and resets. Never show the
            // upgraded lineup or its scores as the pre-upgrade result.
            const teams=trial.ratingGroups?.length?trial.ratingGroups.slice(0,3).map(g=>g.results[0]):[trial.team];
            const boardCost=trial.boardCost??boardCostSummary(teams.map(team=>team?.plan),data);
            before={...tested,boardCost};
          }
        }
      }
      // Release losing plans immediately, especially on full-catalog slates.
      rows.push({card,trial:roles.length&&improves(trial,before)?trial:null,roles});
    }
    if(concurrency===1){
      for(const card of list)await scoreCard(card);
    }else{
      // Each lane owns a full search. Keep equal Connect patterns on
      // one worker so it can reuse funded layouts for the other cards.
      const selected=new Set(list);
      const queue=[],acquisitions=[];
      const maxBatch=Math.ceil(list.length/concurrency);
      for(const [key,{batch}] of batches){
        const eligible=batch.filter(card=>selected.has(card));
        if(key==='owned')for(const card of eligible)queue.push([card]);
        else for(let i=0;i<eligible.length;i+=maxBatch)acquisitions.push(eligible.slice(i,i+maxBatch));
      }
      // Finish with the shortest batches to avoid stranding workers behind
      // a long acquisition group. Split a group if it would monopolize a lane.
      queue.push(...acquisitions.sort((a,b)=>b.length-a.length));
      let next=0,failed=false;
      async function lane(index){
        try{
          while(!failed&&next<queue.length){
            for(const card of queue[next++]){
              if(failed)break;
              await scoreCard(card,index);
            }
          }
        }catch(error){failed=true;throw error;}
      }
      const done=await Promise.allSettled(Array.from({length:concurrency},(_,index)=>lane(index)));
      const failures=done.filter(result=>result.status==='rejected');
      const failure=failures.find(result=>!(result.reason instanceof MixedScoringModels))??failures[0];
      if(failure)throw failure.reason;
    }
    // Settle every reward against the strongest proven starting point, even
    // if the worker that discovered it was the last to complete.
    const ranked=rows.map(({card,trial,roles})=>{
      const improved=trial&&improves(trial,before);
      const outcome=improved?trial:before;
      const teams=outcome.ratingGroups?.length?outcome.ratingGroups.slice(0,3).map(g=>g.results[0]):[outcome.team];
      const boardCost=outcome.boardCost??boardCostSummary(teams.map(team=>team?.plan),data);
      return {...card,...outcome,baseline:before.value,baselineLast:before.placeLast,baselineSecondary:before.secondary,
        gain:improved?delta(trial,before):0,roles:improved?roles:[],boardCost,resets:boardCost.resetCount,screened};
    });
    return {rows:ranked.sort(compare),value:before.value};
  }
  let reserves=[];
  if(screening){
    const screen=await series({...base,priorityScreen:true,boardOpt:null,protectedSavedOwners:[]},cards,0,.35,true);
    reserves=screen.rows;
  }
  const ranked=await series(base,cards,screening ? .35 : 0,screening ? .65 : 1,false);
  const rows=ranked.rows.concat(reserves);
  const ties=new Map();
  const tieKey=row=>[row.screened,row.gain,row.secondary,row.placeLast,row.tieScore,row.otherScore,row.resets].join('|');
  for(const row of rows)ties.set(tieKey(row),(ties.get(tieKey(row))??0)+1);
  for(const row of rows)row.tied=ties.get(tieKey(row));
  return {results:[],scoringModel:model,excluded:baseline.excluded,compute:baseline.compute,notes:baseline.notes,
    notices:[...notices],boardWarnings:[...warnings],byMax:options.sortBy==='max',
    priority:{metric,region:priority.region,baseline:ranked.value,depth:priority.depth,total:count,completed:full,rows}};
}
