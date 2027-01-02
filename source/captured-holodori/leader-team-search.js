import {eligibleTeamOutfits} from './team-card-pool';
import {compareFinalBoards} from './board-finalists';
import {createFinalistContext} from './finalist-context';
import {evaluateUnitScore} from './unit-score-search';
import {evaluateReferenceTeam} from './reference-rating-math';
import {searchStage} from './optimizer-progress';
import {orderByBoardCost} from './board-spending';

// Keep the search's total limit. A different outfit or skill order is still
// the same team for that member. The same five cards can fit another leader.
export function rankLeaderTeams(rows,payload,baseline,data={}){
  const {options,teamsPerLeader,objective}=payload;
  const comparison=payload.boardOpt?payload:{...payload,boardOpt:{objective}};
  const points=row=>Number.isFinite(row.eventPointsAvg)&&Number.isFinite(row.eventPointsMax)?row:null;
  const sorted=rows.slice().sort((a,b)=>compareFinalBoards(a,b,comparison,false,points));
  orderByBoardCost(sorted,payload,data);
  const teams=[],byLeader=new Map();
  for(const row of sorted){
    if(options.goal==='next'&&objective==='unitScore'&&Number.isFinite(baseline)&&row.displayUnitScore<=baseline)continue;
    const leader=row.leaderChar;
    if(!leader)continue;
    if(!byLeader.has(leader))byLeader.set(leader,new Set());
    const seen=byLeader.get(leader);
    const key=row.order.slice().sort().join('|');
    if(seen.size>=teamsPerLeader||seen.has(key))continue;
    seen.add(key);
    teams.push(row);
    if(teams.length===options.topN)break;
  }
  return teams;
}

// Screen outfits on real, funded formations. These scores only determine
// which members to search. Never copy a Board plan or a score to a new leader.
function screenLeaders(data,payload,rows,outfits){
  const {options,objective}=payload;
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const unit=objective==='unitScore';
  const scoring=unit?{...options,scoringMode:'unit'}:options;
  const leaders=new Map(outfits.map(([,outfit])=>[outfit.characterId,-Infinity]));
  for(const row of rows.slice(0,6)){
    const context=createFinalistContext(data,payload,row,cards,scoring);
    const order=row.order.map(id=>cards.get(id));
    for(const [id,{characterId}] of outfits){
      if(options.leaderNoOverlap&&order.some(card=>card.characterId===characterId))continue;
      const trial=unit?evaluateUnitScore(context,order,id,characterId):evaluateReferenceTeam(context,order,id,characterId);
      const value=unit?trial.displayUnitScore:options.sortBy==='max'?trial.maxScore:trial.score;
      if(Number.isFinite(value)&&value>leaders.get(characterId))leaders.set(characterId,value);
    }
  }
  return [...leaders.keys()].sort((a,b)=>leaders.get(b)-leaders.get(a));
}

// Run the unmodified automatic search first, then reserve a full search
// (including Board planning) for each shortlisted member on the same backend.
// Keeping the coordinator outside the solver also covers the compiled CPU path.
export async function searchLeaderTeams(data,payload,progress,run){
  const {options,teamsPerLeader:limit,objective}=payload;
  if(![1,2,3].includes(limit)||options.topN===1||options.leaderChar||
    options.leaderMode==='fixed'||objective==='holomemLb')return run(payload,progress);
  const focus=options.goal==='next'?payload.extras.nextDeck:options.focusCardIds;
  const outfits=eligibleTeamOutfits(data,{account:payload.account,options:{...options,focusCardIds:focus}});
  const available=new Set(outfits.map(([,outfit])=>outfit.characterId)).size;
  const count=Math.min(available,Math.ceil(options.topN/limit)+1);
  const step=1/(1+count);
  const base=await run(payload,searchStage(progress,0,step));
  if(!base)return base;
  const candidates=base.results.slice();
  let {baseline,evaluated=0,reviewedCount=0}=base;
  let results=rankLeaderTeams(candidates,payload,baseline,data);
  if(!candidates.length||available<2||options.topN<=limit&&results.length===options.topN)return {...base,results};
  progress(0,count,step,'Checking leader outfits');
  const leaders=screenLeaders(data,payload,candidates,outfits);
  // Fully locked lineups and upgrade searches may yield fewer distinct
  // teams per member. Allow extra members while keeping the shortlist bounded.
  const maxChecks=Math.min(leaders.length,Math.max(count,options.topN+2));
  let end=step;
  for(let i=0;i<maxChecks;i++){
    if(i>=count&&results.length>=options.topN)break;
    const leaderChar=leaders[i];
    const query={...payload,options:{...options,leaderChar}};
    const start=end;
    const expected=Math.min(maxChecks,Math.max(count,i+Math.ceil((options.topN-results.length)/limit)));
    end=start+(1-start)/(expected-i+(expected<maxChecks ? .25 : 0));
    const label=data.cards.find(card=>card.characterId===leaderChar)?.character??'leader';
    const update=searchStage(progress,start,end);
    const report=(done,total,part,phase)=>update(done,total,part,phase?label+' · '+phase:undefined);
    report(0,1,0,'Finding teams');
    const result=await run(query,report);
    if(!result)continue;
    for(const row of result.results)if(row.leaderChar===leaderChar)candidates.push(row);
    if(Number.isFinite(result.baseline)&&(!Number.isFinite(baseline)||result.baseline>baseline))baseline=result.baseline;
    evaluated+=result.evaluated??0;
    reviewedCount+=result.reviewedCount??0;
    results=rankLeaderTeams(candidates,payload,baseline,data);
  }
  progress(results.length,options.topN,1,'Ranking teams');
  return {...base,results,baseline,evaluated,reviewedCount};
}
