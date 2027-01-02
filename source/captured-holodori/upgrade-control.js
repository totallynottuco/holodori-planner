import {boardPlanningBaseline} from './board-protection.js';
import {createFinalistContext} from './finalist-context.js';
import {unitScoreContext,evaluateUnitScore} from './unit-score-search.js';
import {evaluateReferenceTeam,withReferenceChart,referenceRangeCharts} from './reference-rating-math.js';
import {referenceEventPoints} from './reference-team-solver.js';
import {mobileChartEvaluator} from './mobile-chart-average.js';
import {ratingFor,ratingTotals} from './optimizer-score-order.js';
import {projectedLeaderboardPlace} from './leaderboard-placement.js';

// An upgrade trial may discover a stronger lineup or a better redistribution.
// Test the same funded layout with the original roster. Removing a new
// connector leaves the socket unlocked and costs unchanged. Never change a
// pinned assignment or make a newly acquired outfit available in the control.
export function originalFormation(data,payload,team){
  const {account,options,boardOpt}=payload;
  const order=team.cardIds??team.order;
  if(!order.every(id=>account.owned[id]?.owned))return;
  const outfit=data.costumes[team.outfitId];
  if(outfit&&!outfit.isDefault&&outfit.cardId&&!account.owned[outfit.cardId]?.owned&&
    !account.ownedCostumeIds?.includes(team.outfitId)&&options.outfitId!==team.outfitId)return;
  const original=team.plan?.saves??team.boards??boardPlanningBaseline(account.boards,boardOpt);
  let boards=original;
  for(const [owner,layout] of Object.entries(original)){
    for(const [slot,id] of Object.entries(layout.cards)){
      if(account.owned[id]?.owned||options.boardConnectEntries?.[id]?.owned||
        account.boards[owner]?.cards?.[slot]===id)continue;
      if(boards===original)boards={...original};
      if(boards[owner]===layout)boards[owner]={...layout,cards:{...layout.cards}};
      delete boards[owner].cards[slot];
    }
  }
  const plan=team.plan?{saves:boards,ranks:team.plan.ranks}:undefined;
  return {order,leaderChar:team.leaderChar,outfitId:team.outfitId,plan,boards,lineup:order.map(id=>account.owned[id])};
}

export function upgradeControl(data,payload,input,{engine,event,seconds,resources}={}){
  const {options}=payload;
  const byMax=options.sortBy==='max';
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const songs=new Map(data.songs.map(song=>[song.id,song]));
  let range;
  function measure(team,charts){
    const base=originalFormation(data,payload,team);
    if(!base)return;
    const {order,leaderChar,outfitId,plan,boards}=base;
    const lineup=order.map(id=>cards.get(id));
    if(input.objective==='unitScore'){
      const context=unitScoreContext(data,payload,boards,plan?.ranks);
      return {displayUnitScore:evaluateUnitScore(context,lineup,outfitId,leaderChar).displayUnitScore};
    }
    if(charts&&engine)return engine.scoreCharts(base,charts.map(c=>c.songId+'_'+c.difficulty));
    const context=()=>createFinalistContext(data,payload,base,cards);
    const evaluate=ctx=>evaluateReferenceTeam(ctx,lineup,outfitId,leaderChar);
    if(charts){
      const ctx=context();
      return charts.map(c=>{
        const song=songs.get(c.songId),chart=song.difficulties.find(d=>d.type===c.difficulty);
        const row=evaluate(withReferenceChart(ctx,song,chart));
        return {average:row.score,maximum:row.maxScore};
      });
    }
    if(engine){
      const raw=engine.score(base);
      const result=event?event.score(evaluate(context()),raw):raw;
      return {...result.eventPoints,score:result.average,maxScore:result.maximum};
    }
    if(!options.pc&&options.scoringMode==='generic'){
      range??=referenceRangeCharts(data,options);
      return mobileChartEvaluator(context(),range,resources)(lineup,outfitId,leaderChar);
    }
    const result=evaluate(context());
    return options.eventPoints?referenceEventPoints(result,seconds,input.liveBoost,input.holoPassport):result;
  }
  return trial=>{
    if(input.objective!=='holomemLb')return measure(trial.team);
    const charts=trial.contributors?.slice(0,3);
    if(!charts?.length)return;
    const scores=trial.ratingGroups?.length?charts.map(c=>{
      const row=trial.ratingGroups.find(g=>g.songId===c.songId)?.results[0];
      return row&&measure(row,[c])?.[0];
    }):measure(trial.team,charts);
    if(!scores||scores.some(s=>!s))return;
    const totals=ratingTotals(scores.map(({average,maximum})=>{
      const score=byMax?maximum:average;
      return {score,otherScore:byMax?average:maximum,rating:ratingFor(score)};
    }));
    const place=projectedLeaderboardPlace(input.ratingPlacementRows?.[trial.leaderId],totals.rating);
    return {...totals,secondary:totals.rating,value:place?.first??totals.rating,placeLast:place?.last};
  };
}
