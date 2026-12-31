import {boardPlanningBaseline,preservesBoardProtection} from './board-protection';
import {compareEffort} from './board-refinement-budget';
import {refineSingerBoards} from './singer-board-refinement';
import {refineResources} from './board-resource-trades';
import {completeBoardPlan,trimBoardPurchases} from './board-completion';
import {consolidateResetBoards} from './reset-board-consolidation';
import {finalLineupBoardPlan} from './final-lineup-board-plan';
import {finalistRoster} from './finalist-context';
import {compareSongResults,compareRatingTotals,ratingFor,ratingTotals} from './optimizer-score-order';
import {createReferenceScoreContext,evaluateReferenceTeam,referenceChartMatcher,
  referenceMobileEffectWarnings,referenceRangeCharts,referenceBoardSongMatches,referenceSongBonus} from './reference-rating-math';
import {averageChartRows,boardRangeCharts} from './mobile-chart-average';
import {evaluateUnitScore} from './unit-score-search';

const noChanges={changes:[],resetCount:0};
const primary=options=>options.sortBy==='max'?'maxScore':'score';

// Per formation only. Two layouts can differ in purchases and still give
// every order exactly the same input, including every song outside the sample.
export function rangeBoardKey(ctx,order,leader,songs){
  const conditions=songs.map(song=>{
    const effects=ctx.allSongEffects.filter(e=>referenceBoardSongMatches(e.trigger,e.owner,{song,data:ctx.data}));
    return [referenceSongBonus(ctx,effects,leader),effects.filter(e=>e.kind!=='songBonus')];
  });
  return JSON.stringify([ctx.globalBoard,ctx.boardLeader.get(leader),order.map(c=>ctx.board.get(c.characterId)),conditions]);
}

// Share decoded, unchanged Boards between trials, never between different
// rosters. A projected Bloom can change the same card's Connect footprint.
function layoutData(data){
  const cache=new WeakMap();
  return {...data,boardOwners:Object.keys(data.boards),boardEffects(owner,save,roster,rank,read){
    const previous=save&&cache.get(save);
    if(previous?.owner===owner)return previous.effects;
    const effects=[read('always'),read('leader'),read('song')];
    if(save)cache.set(save,{owner,effects});
    return effects;
  }};
}

function initialPlan(row,account,opt,data){
  const ranks={...account.ranks};
  if(opt.allInvited)for(const owner of Object.keys(data.boards))ranks[owner]??=1;
  if(opt.maxBoardPoints)for(const owner of Object.keys(ranks))ranks[owner]=data.boardPointLadder.length-1;
  const {order,outfitId,leaderChar,score,maxScore,displayUnitScore,reviewedScore,breakdown,epPermil}=row;
  const before={order,outfitId,leaderChar,score,maxScore,displayUnitScore,reviewedScore,breakdown,epPermil};
  return {...noChanges,saves:boardPlanningBaseline(account.boards,opt),ranks,ignoredExisting:opt.ignoreExisting,
    bought:{},refunded:{},before,after:before,outfitId,leaderChar};
}

export function compareFinalBoards(a,b,payload,merged=false,payout){
  const {options,boardOpt}=payload;
  if(merged){
    const totals=row=>row.reviewedScore?.ratingSongs?row.reviewedScore:
      ratingTotals(row.ratingContributors??row.ratingSongs);
    const diff=compareRatingTotals(totals(a),totals(b));
    if(diff)return diff;
  }else if(boardOpt.objective==='unitScore'){
    const diff=b.displayUnitScore-a.displayUnitScore;
    if(diff)return diff;
  }else{
    if(options.eventPoints){
      // An increase in fractional points can leave both real payouts unchanged.
      // Compare paid points before spending an extra reset on such a tie.
      const x=a.reviewedScore?.eventPoints??payout?.(a),y=b.reviewedScore?.eventPoints??payout?.(b);
      if(x&&y){
        const avg=y.eventPointsAvg-x.eventPointsAvg,max=y.eventPointsMax-x.eventPointsMax;
        return (options.sortBy==='max'?max||avg:avg||max)||
          compareEffort(a.plan??noChanges,b.plan??noChanges,boardOpt);
      }
    }
    const diff=compareSongResults(a,b,options,0,0);
    if(diff)return diff;
  }
  return compareEffort(a.plan??noChanges,b.plan??noChanges,boardOpt);
}

// Search only the funded formation. Specialized scorers (per-note, merged,
// reviewed and stage) must accept the replacement on their own full objective.
export function refineBoardRows(data,payload,rows,{mergedCharts,verify,payout,rangeTrials}={}){
  const {account,boardOpt:opt}=payload;
  if(!opt?.branches?.length||!rows.length||!data.boardPointLadder)return rows;
  const unit=opt.objective==='unitScore',merged=!!mergedCharts;
  const options=unit?{...payload.options,scoringMode:'unit',songId:null,eventPoints:false,eventBonus:false}:payload.options;
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const compare=(a,b)=>compareFinalBoards(a,b,payload,merged);
  const finalCompare=payout?(a,b)=>compareFinalBoards(a,b,payload,merged,payout):compare;
  const generic=options.scoringMode==='generic'&&!merged;
  // Only screen the range here. Its winner must still pass the full chart
  // evaluation in verify, including any charts absent from the sample.
  let charts=mergedCharts??(generic&&(verify||rangeTrials)?boardRangeCharts(data,payload):null);
  if(generic&&charts?.length>8){
    const sorted=charts.slice().sort((a,b)=>a.chart.seconds-b.chart.seconds);
    let index=0,weight=sorted[0].weight;
    charts=Array.from({length:8},(_,i)=>{
      while(index+1<sorted.length&&weight<(i+.5)/8)weight+=sorted[++index].weight;
      return {...sorted[index],weight:1/8};
    });
  }
  const match=charts?.length?referenceChartMatcher(data,charts):null;
  const indices=charts?.map((_,i)=>i);
  const key=primary(options),other=key==='score'?'maxScore':'score';
  const songs=charts?.length?[...new Set(charts.map(c=>c.song))]:data.songs.filter(s=>s.id===options.songId);
  const eligibleSongs=generic?(match?[...new Set(referenceRangeCharts(data,options).map(c=>c.song))]:[]):songs;
  const weights=generic?charts?.map(c=>c.weight):null;
  const baseline=boardPlanningBaseline(account.boards,opt);
  return rows.map(row=>{
    const order=row.order.map(id=>cards.get(id));
    if(order.some(c=>!c)||!row.leaderChar)return row;
    const original=row.plan??initialPlan(row,account,opt,data);
    if(!original?.ranks||!original.saves||!original.changes)return row;
    const owned=finalistRoster(payload,row,cards);
    const roster={...options.boardConnectEntries,...owned};
    const local=layoutData(data);
    const {leaderChar,outfitId}=row;
    let base;
    // A funded layout can be evaluated, completed, trimmed and replayed.
    // Reuse its decoded effects only within this formation and projection.
    const contexts=new WeakMap();
    const context=plan=>{
      let ctx=contexts.get(plan);
      if(!ctx){
        ctx=createReferenceScoreContext(local,owned,plan.saves,plan.ranks,options,account.dreamRank,base);
        contexts.set(plan,ctx);
      }
      return ctx;
    };
    base=context(original);
    const evaluate=plan=>{
      const ctx=plan===original?base:context(plan);
      let result;
      if(unit)result=evaluateUnitScore(ctx,order,outfitId,leaderChar);
      else if(match){
        const scores=match.batch(ctx)(indices,order,outfitId,leaderChar);
        if(merged){
          const ordered=scores.map((score,i)=>({i,score})).sort((a,b)=>compareSongResults(a.score,b.score,options));
          const ratingSongs=ordered.map(({i,score})=>({songId:charts[i].song.id,difficulty:charts[i].chart.type,
            rating:ratingFor(score[key]),score:score[key],otherScore:score[other]}));
          result={...ordered[0].score,ratingSongs,...ratingTotals(ratingSongs)};
        }else result=averageChartRows(scores,weights);
      }else result=evaluateReferenceTeam(ctx,order,outfitId,leaderChar);
      return {...result,plan};
    };
    const candidates=[],initial=evaluate(original);
    // The sample is only for timing and trade proposals. A song outside it
    // can still benefit from an affordable unlock in the full range.
    const targets=trial=>merged?trial.ratingSongs.slice(0,3).map(entry=>songs.find(s=>s.id===entry.songId)).filter(Boolean):eligibleSongs;
    const complete=trial=>{
      const plan=completeBoardPlan(data,payload,trial.plan,order,leaderChar,roster,targets(trial),
        trial.plan===original?base:context(trial.plan));
      return plan===trial.plan?trial:evaluate(plan);
    };
    let current=initial;
    const accept=trial=>{
      if(compare(trial,current)>=0)return;
      candidates.push(trial);
      current=trial;
    };
    const focus=merged?current.ratingSongs.slice(0,3).map(entry=>songs.find(s=>s.id===entry.songId)):
      generic?songs.filter(song=>song.characterIds.some(id=>id===leaderChar||order.some(c=>c.characterId===id))).slice(0,2):songs;
    if(!unit&&opt.branches.includes('yellow')){
      for(const song of focus){
        if(!song?.characterIds?.length||!song.singerType)continue;
        accept(refineSingerBoards(data,payload,current,song,order,roster,evaluate,compare));
      }
    }
    const exchanged=current,singerTrials=new Set(candidates);
    const beforeConnect=new Set();
    const remember=verify||rangeTrials?
      trial=>{if(trial!==initial&&!candidates.includes(trial))beforeConnect.add(trial);}:undefined;
    const finish=start=>{
      const result=refineResources(data,payload,start,order,roster,songs,evaluate,compare,{complete,beforeConnect:remember});
      if(result===start)return;
      if(generic&&match&&compare(result,current)>=0)candidates.push(result);
      else accept(result);
    };
    finish(exchanged);
    // Different cooldowns can reverse which skill windows benefit from a
    // frequency change. Keep the unexchanged route in contention too.
    if(exchanged!==initial)finish(initial);
    let best=row;
    const verified=generic&&match?new Map():null;
    let pending=rangeTrials?.primary;
    function check(candidate){
      const trimmed=trimBoardPurchases(data,payload,candidate.plan,order,leaderChar,roster,
        targets(candidate),context(candidate.plan));
      if(trimmed!==candidate.plan){
        candidate=evaluate(trimmed);
        if(!opt.infiniteMaterials||!opt.maxBoardPoints)candidate=complete(candidate);
      }
      if(candidate===initial)return;
      const {plan,...scored}=candidate;
      if(!preservesBoardProtection(opt,baseline,plan.saves))return;
      const assignments=Object.values({...baseline,...plan.saves}).flatMap(board=>Object.values(board.cards));
      if(new Set(assignments).size!==assignments.length)return;
      const updated={...row,plan};
      let trial;
      if(verified){
        const ctx=context(plan),key=rangeBoardKey(ctx,order,leaderChar,eligibleSongs);
        if(pending){
          const primary=rangeTrials.primary.get(key);
          if(primary&&compareEffort(plan,primary.plan,opt)>=0)return;
          const previous=pending.get(key);
          if(!previous||compareEffort(plan,previous.plan,opt)<0)pending.set(key,updated);
          return;
        }
        const prior=verified.get(key);
        if(prior){
          trial={...prior,plan:{...plan,orderExhaustive:prior.plan.orderExhaustive,
            before:prior.plan.before,after:prior.plan.after}};
        }else{
          trial=verify(updated,ctx);
          if(trial?.plan)verified.set(key,trial);
        }
      }else if(verify)trial=verify(updated,context(plan));
      else{
        const result={...scored,value:unit?scored.displayUnitScore:scored[key],otherScore:scored[other]};
        trial={...updated,...result,...(options.ratingSearch?{rating:ratingFor(result.value)}:{}),
          plan:{...plan,after:{...plan.after,...result}}};
      }
      if(trial&&finalCompare(trial,best)<0)best=trial;
    }
    for(const candidate of candidates.reverse()){
      check(singerTrials.has(candidate)?complete(candidate):candidate);
      if(!verify&&best!==row)break;
    }
    pending=rangeTrials?.reserve;
    // A swap can favor the sampled skill windows and lose on the real
    // range. Recover the funded layout if the rematch did not survive.
    if(best===row)for(const trial of beforeConnect)check(trial);
    // A timing change that helps the sample can lose across the complete
    // range. Give stat trades and Connect returns a separate chance, without
    // adding a reset or overriding either the per-note or payout comparison.
    if(best===row&&candidates.length&&(generic||options.eventPoints)){
      const stable={...payload,boardOpt:{...opt,maxResets:original.resetCount}};
      const alternative=refineResources(data,stable,initial,order,roster,songs,evaluate,compare,{statsOnly:true,complete});
      if(alternative!==initial)check(alternative);
    }
    // A sampled trade can lose on the full objective. Never let that
    // discard independently affordable additions to the untouched winner.
    if(best===row){
      const funded=complete(initial);
      check(funded);
    }
    // A different refund donor can return more than the original bill.
    // Reinvest that surplus before the UI receives a final score.
    if(best.plan?.resetCount&&opt.preferFewerResetBoards&&!opt.infiniteMaterials){
      const members=order.map(c=>c.characterId);
      const kept=finalLineupBoardPlan(data,payload,best.plan,members,leaderChar);
      const settled=consolidateResetBoards(data,payload,kept,members,leaderChar);
      if(settled!==best.plan){
        const funded=complete(evaluate(settled));
        if(funded.plan!==settled)check(funded);
      }
    }
    if(best===row)return row;
    if(unit||verify)return best;
    return {...best,effectWarnings:options.pc?[]:referenceMobileEffectWarnings(context(best.plan),
      best.order.map(id=>cards.get(id)),best.outfitId,best.leaderChar)};
  }).sort(finalCompare);
}
