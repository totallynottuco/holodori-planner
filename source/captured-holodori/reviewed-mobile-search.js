import {finalistOrders,finalistSetups} from './finalist-orders.js';
import {compareSongResults,compareEffort} from './optimizer-score-order.js';

const orderKey=row=>JSON.stringify([row.order,row.leaderChar,row.outfitId]);
const lineupKey=row=>row.order.slice().sort().join('|');

export class MobileCoverageError extends Error {}

// Only missing scoring coverage can select the existing PC estimate.
// Inventory, invalid inputs, kernel failures and unexpected errors stay fatal.
export function missingSteamCoverage(error){
  return (error.message??'').split('; ').every(reason=>
    reason==='server-board-song-bonus-composition'||reason.startsWith('stacking:')||
    reason.startsWith('support-recipient:')||
    /^live_(?:passive|leader)_skill-[\w-]+:\d+:(?:primary|additional):\d+$/.test(reason)||
    reason.startsWith('static-modifier-composition:')||reason.startsWith('Missing scoring metadata for lineup card ')||
    reason==='Leader or outfit is outside the reviewed scoring catalog.'||
    reason==='This chart is outside the reviewed Mobile chart pack.'||
    reason==='The full range is outside the reviewed Mobile chart coverage.'||
    reason==='The saved charts are outside reviewed Mobile coverage.'||
    reason==='This chart is outside reviewed Mobile coverage.');
}

// Always rebuild the displayed breakdown and the starting Board score for
// the winning order. An alternate difficulty needs the same treatment.
export function finishReviewedOrder(seed,best,buildRow,inspect,exhaustive=true){
  const after=buildRow(best,best.plan);
  const winner={...best,...after,reviewedScore:best.reviewedScore};
  if(seed.plan){
    const original={...winner,plan:undefined,boards:undefined};
    const baseline=buildRow(original);
    const before=inspect({...original,...baseline});
    winner.plan={...seed.plan,orderExhaustive:exhaustive,before:{...seed.plan.before,...baseline,reviewedScore:before.reviewedScore},
      after:{...seed.plan.after,...after,reviewedScore:winner.reviewedScore}};
  }
  return winner;
}

function distinctLineups(rows,scenarioKey) {
  const seen=new Set();
  return rows.filter(row=>{
    const key=scenarioKey?JSON.stringify([scenarioKey(row),lineupKey(row)]):lineupKey(row);
    if(seen.has(key))return false;
    seen.add(key);
    return true;
  });
}

function* swaps(team) {
  const order=team.order;
  for(let left=0;left<order.length;left++){
    for(let right=left+1;right<order.length;right++){
      const next=order.slice();
      [next[left],next[right]]=[next[right],next[left]];
      yield {...team,order:next};
    }
  }
}

function* substitutions(team,roster,memberOf,locked,noOverlap) {
  const order=team.order;
  const members=order.map(memberOf);
  for(const card of roster){
    if(order.includes(card))continue;
    const member=memberOf(card);
    if(noOverlap&&member===team.leaderChar)continue;
    for(const [index,id] of order.entries()){
      if(locked.has(id)||members.some((value,slot)=>slot!==index&&value===member))continue;
      const next=order.slice();
      next[index]=card;
      yield {...team,order:next};
    }
  }
}

// Count legal composition/outfit pairs before scoring. Discard the whole
// enumeration if it exceeds the budget so roster order cannot bias a partial pass.
function boundedSetups(roster,memberOf,options,outfits,limit){
  if(!limit||!outfits?.length)return [];
  const locked=[...new Set(options.focusCardIds)],lockedMembers=new Set(locked.map(memberOf));
  if(locked.length>5||lockedMembers.size!==locked.length||locked.some(id=>!roster.includes(id)))return [];
  const members=new Map();
  for(const id of roster){
    const member=memberOf(id);
    if(lockedMembers.has(member))continue;
    if(!members.has(member))members.set(member,[]);
    members.get(member).push(id);
  }
  const setups=[];
  for(const [outfitId,outfit] of outfits){
    const leaderChar=outfit.characterId;
    if(options.leaderNoOverlap&&lockedMembers.has(leaderChar))continue;
    const choices=[...members].filter(([id])=>!options.leaderNoOverlap||id!==leaderChar).map(([,cards])=>cards);
    function choose(order,start){
      if(order.length===5){
        setups.push({order,outfitId,leaderChar});
        return;
      }
      for(let i=start;i<=choices.length-(5-order.length);i++)for(const id of choices[i]){
        choose([...order,id],i+1);
        if(setups.length>limit)return;
      }
    }
    choose(locked,0);
    if(setups.length>limit)return [];
  }
  return setups;
}

export async function searchReviewedMobile(responses,{options,roster,memberOf,score,scoreTeams,scoreOrders,scoreFinalists,buildRow,planRows,resetFreePlans,deepen,replanNeighbors,keepBoardBonuses=false,progress,rankScore,compareScores,scenarioKey,outfits,chartCount=1,boardOpt,rankFinal}) {
  const metric=options.sortBy==='max'?'maximum':'average';
  const value=row=>rankScore?rankScore(row.reviewedScore):row.reviewedScore[metric];
  const compare=(a,b)=>compareScores?compareScores(a.reviewedScore,b.reviewedScore)||
    compareEffort(a.plan,b.plan,boardOpt):
    (rankScore?value(b)-value(a):0)||compareSongResults(a,b,options,0,0)||compareEffort(a.plan,b.plan,boardOpt);
  const distinct=rows=>distinctLineups(rows,scenarioKey);
  const evaluated=new Map(),layoutIds=new WeakMap();
  let nextLayoutId=1;
  function layoutId(layout){
    if(!layout)return 0;
    if(!layoutIds.has(layout))layoutIds.set(layout,nextLayoutId++);
    return layoutIds.get(layout);
  }
  const charts=Math.max(1,chartCount);
  const setups=scenarioKey?[]:boundedSetups(roster,memberOf,options,outfits,Math.floor(512/charts));
  const exhaustive=setups.length>0&&!options.pc&&setups.length*120*charts<=16000;
  const setupKey=row=>JSON.stringify([scenarioKey?.(row),lineupKey(row),row.leaderChar,row.outfitId,
    layoutId(row.plan?.saves??row.boards),layoutId(row.plan?.ranks)]);
  const trialKey=row=>JSON.stringify([scenarioKey?.(row),orderKey(row),layoutId(row.plan?.saves??row.boards),layoutId(row.plan?.ranks)]);
  const solved=new Map();
  let scored=0;
  // One model for every candidate. Unknown inputs must reach the run's
  // coverage handler even if first seen in a swap, Board or final reorder.
  function inspect(row,scorer=score) {
    let reviewedScore;
    try { reviewedScore=scorer(row); }
    catch(error) { throw new MobileCoverageError(error.message,{cause:error}); }
    if(!Number.isFinite(reviewedScore.average)||!Number.isFinite(reviewedScore.maximum)||
      (rankScore&&!Number.isFinite(rankScore(reviewedScore))))
      throw new MobileCoverageError('The requested Mobile score is unavailable.');
    scored++;
    return {...row,reviewedScore};
  }
  async function inspectBatch(trials,start,end,label){
    const totals=scoreTeams&&trials.length?await scoreTeams(trials,
      (done,count)=>progress(done,count,start+(end-start)*done/count,label)):null;
    return trials.map((trial,i)=>inspect(trial,totals?()=>totals[i]:score));
  }
  async function inspectGroups(groups,start,end,label){
    const scores=await inspectBatch(groups.flat(),start,end,label);
    let index=0;
    return groups.map(group=>group.map(()=>scores[index++]));
  }
  const pending=[];
  function consider(row,generated=false) {
    const key=trialKey(row);
    const previous=evaluated.get(key);
    if(previous){
      if((row.plan?.resetCount??0)<(previous.plan?.resetCount??0))evaluated.set(key,{...previous,plan:row.plan});
      return false;
    }
    const candidate=generated?{...row,...buildRow(row)}:row;
    if(scoreTeams)pending.push(key);
    evaluated.set(key,scoreTeams?candidate:inspect(candidate));
    return true;
  }
  // Every candidate in a round depends only on the previous round. Reserve
  // trial keys immediately so duplicates and the round budget stay identical,
  // then resolve all totals before picking any new leaders.
  async function scoreRound(start,end,label){
    if(!pending.length)return;
    const trials=pending.map(key=>evaluated.get(key));
    const results=await inspectBatch(trials,start,end,label);
    pending.forEach((key,i)=>evaluated.set(key,results[i]));
    pending.length=0;
  }
  const ranked=()=>[...evaluated.values()].sort(compare);

  // Keep the best proposal from each shard. Give different teams and
  // outfits a turn before spending more of the budget on slot permutations.
  const lists=responses.map(response=>response.results??[]);
  const seedLimit=Math.max(24,options.topN*2);
  const proposals=new Set(),deferred=[];
  const depth=Math.max(0,...lists.map(rows=>rows.length));
  for(let index=0;index<depth&&evaluated.size<seedLimit;index++){
    for(const rows of lists){
      const row=rows[index];
      if(!row)continue;
      const key=setupKey(row);
      if(index&&proposals.has(key))deferred.push(row);
      else {proposals.add(key);consider(row);}
      if(evaluated.size>=seedLimit)break;
    }
  }
  for(const row of deferred){
    if(evaluated.size>=seedLimit)break;
    consider(row);
  }
  if(!evaluated.size&&!setups.length)return null;
  const lineupEnd=planRows ? .14 : .53;
  if(!scoreTeams)progress(evaluated.size,seedLimit,lineupEnd*.2,'Scoring teams');
  const locked=new Set(options.focusCardIds);
  const roundBudget=32;
  // Beyond the all-orders budget, screen each legal combination in several
  // different slots. Only the verified scores below can enter the results.
  const byProjection=(a,b)=>compareSongResults(a,b,options);
  if(setups.length&&!exhaustive){
    const projected=setups.map(setup=>{
      let best;
      for(let i=0;i<5;i++){
        const order=setup.order.slice(i).concat(setup.order.slice(0,i));
        const trial=buildRow({...setup,order});
        if(!best||byProjection(trial,best)<0)best=trial;
      }
      return best;
    }).sort(byProjection);
    for(const trial of projected.slice(0,seedLimit))consider(trial);
  }
  if(scoreTeams)await scoreRound(0,lineupEnd*.2,'Scoring teams');
  const screened=new Set(),expanded=new Set();
  function* replacements(team){
    // Raw power ordering alone can spend the entire round trying a single
    // card in five positions. Rank legal replacements by their team effects.
    const candidates=[];
    for(const row of substitutions(team,roster,memberOf,locked,options.leaderNoOverlap)){
      const key=setupKey(row);
      if(screened.has(key)||proposals.has(key))continue;
      screened.add(key);
      candidates.push(buildRow(row));
    }
    yield* candidates.sort(byProjection);
  }
  for(let round=0;!exhaustive&&round<2;round++){
    const leaders=distinct(ranked()).slice(0,4);
    // One full neighborhood per round, plus the cheap stat candidates for
    // the other teams. Avoid repeating the sweep for a new order of a set.
    const expand=leaders.find(row=>!expanded.has(setupKey(row)));
    if(expand)expanded.add(setupKey(expand));
    const queues=leaders.flatMap(row=>{
      const trials=[{orders:swaps(row),generated:true}];
      if(!scenarioKey&&!setups.length)trials.push(row===expand
        ?{orders:replacements(row),generated:false}
        :{orders:substitutions(row,roster,memberOf,locked,options.leaderNoOverlap),generated:true});
      return trials;
    });
    let remaining=roundBudget;
    while(queues.length&&remaining>0){
      for(let index=queues.length-1;index>=0&&remaining>0;index--){
        const next=queues[index].orders.next();
        if(next.done)queues.splice(index,1);
        else if(consider(next.value,queues[index].generated))remaining--;
      }
    }
    if(scoreTeams)await scoreRound(lineupEnd*(.2+round*.33),lineupEnd*(.2+(round+1)*.33),'Refining Mobile teams');
    else progress(round+1,2,lineupEnd*(round+1)/2,options.pc?'Refining PC teams':'Refining Mobile teams');
    if(remaining===roundBudget)break;
  }
  // A bad starting slot can put the right five cards just below the cutoff.
  // Let nearby contenders challenge it before assigning the Board budget.
  if(!exhaustive&&!scenarioKey){
    for(const seed of distinct(ranked()).slice(0,Math.max(12,options.topN))){
      let best;
      for(const trial of swaps(seed)){
        if(evaluated.has(trialKey(trial)))continue;
        const row=buildRow(trial);
        if(!best||byProjection(row,best)<0)best=row;
      }
      if(best)consider(best);
    }
  }
  if(scoreTeams)await scoreRound(lineupEnd*.86,lineupEnd,'Checking alternatives');
  let rows=ranked();
  if(exhaustive){
    const exact=[];
    for(const [index,setup] of setups.entries()){
      const seed={...setup,...buildRow(setup)};
      const best=bestOrder(seed);
      solved.set(setupKey(seed),best);
      exact.push(best);
      progress(index+1,setups.length,lineupEnd+.05*(index+1)/setups.length,'Checking small rosters');
    }
    rows=[...exact,...rows].sort(compare);
  }

  if(planRows){
    function applyPlan(row,proposal,keepOrder) {
      if(!proposal)return row;
      const {plan}=proposal;
      const best=keepOrder&&compare(keepOrder,proposal)<0?keepOrder:proposal;
      if(!keepBoardBonuses&&compare(best,row)>=0)return row;
      const adjusted=best===keepOrder?buildRow(best,plan):null;
      return {...best,...adjusted,plan:{...plan,
        before:{...plan.before,reviewedScore:row.reviewedScore},
        after:{...plan.after,...adjusted,reviewedScore:best.reviewedScore},
      }};
    }
    async function planBatch(seeds,lite){
      const plans=await planRows(seeds,lite);
      const trials=seeds.map((row,i)=>{
        const plan=plans[i]?.plan;
        if(!plan?.saves)return [];
        const proposal={...row,...plan.after,plan};
        return orderKey(proposal)===orderKey(row)?[proposal]:[proposal,{...row,plan}];
      });
      const checked=await inspectGroups(trials,lite ? .31 : .59,lite ? .36 : .65,'Checking Board scores');
      return checked.map(([proposal,keepOrder],i)=>applyPlan(seeds[i],proposal,keepOrder));
    }
    const seeds=distinct(rows).slice(0,Math.max(10,options.topN));
    if(keepBoardBonuses){
      rows=distinct((await planBatch(seeds,false)).sort(compare));
    }else{
      const lite=await planBatch(seeds,true);
      const planned=seeds.map((seed,index)=>({seed,best:lite[index]}));
      const finalists=planned.slice().sort((a,b)=>compare(a.best,b.best)).slice(0,Math.max(6,options.topN));
      const refined=await planBatch(finalists.map(({seed})=>seed),false);
      rows=[...refined,...planned.map(({best})=>best),...rows].sort(compare);
    }
  }
  if(deepen&&!keepBoardBonuses){
    progress(0,1,.66,'Refining final teams');
    const candidates=await deepen(distinct(rows).slice(0,3));
    const checked=await inspectGroups(candidates.map(c=>c.plan?[c,{...c,plan:undefined,boards:undefined}]:[c]),
      .68,.75,'Refining final teams');
    const refined=checked.map(([row,original])=>{
      if(row.plan){
        row.plan={...row.plan,before:{...row.plan.before,reviewedScore:original.reviewedScore},
          after:{...row.plan.after,reviewedScore:row.reviewedScore}};
      }
      return row;
    });
    rows=[...rows,...refined].sort(compare);
  }
  if(resetFreePlans){
    const alternatives=await resetFreePlans(distinct(rows).slice(0,options.topN));
    for(const row of alternatives)rows.push(inspect({...row,...buildRow(row,row.plan)}));
    rows.sort(compare);
  }
  function bestOrder(seed,report,screenOrders=false,prepared){
    const done=solved.get(setupKey(seed));
    if(done)return done;
    let best;
    let checked=0;
    let orders=prepared?.orders??finalistOrders(seed.order);
    if(screenOrders){
      // Steam previously stopped at the proposed order. Always keep it and
      // confirm its strongest timing challengers with the Steam note model.
      const projected=Array.from(orders,order=>buildRow({...seed,order})).sort(byProjection);
      orders=[seed.order,...projected.filter(row=>orderKey(row)!==orderKey(seed)).slice(0,4).map(row=>row.order)];
    }
    let ordered;
    if(!prepared&&!screenOrders&&scoreOrders)orders=Array.from(orders);
    const scoreOrder=prepared?trial=>prepared.scores.get(trial.order):
      !screenOrders&&scoreOrders?trial=>(ordered??=scoreOrders(seed,orders))(trial):score;
    for(const order of orders){
      const trial={...seed,order};
      const cached=evaluated.get(trialKey(trial));
      const proposal=cached?{...trial,reviewedScore:cached.reviewedScore}:inspect(trial,scoreOrder);
      if(!best||compare(proposal,best)<0)best=proposal;
      if(report&&++checked%8===0)report(checked/120);
    }
    return finishReviewedOrder(seed,best,buildRow,inspect,!screenOrders);
  }
  const finalists=finalistSetups(rows,Math.max(6,options.topN),scenarioKey);
  const report=done=>progress(done,finalists.length,.76+.12*done/finalists.length,'Checking slot orders');
  // Only the exact totals run on helpers. Keep cached proposals, tie breaks,
  // per-order sanity checks and the winner's starting layout on this path.
  const prepared=!options.pc&&!exhaustive&&scoreFinalists&&finalists.length>1?
    await scoreFinalists(finalists,report):null;
  rows=finalists.map((seed,index)=>{
    const winner=bestOrder(seed,null,options.pc,prepared?.[index]);
    if(!prepared)report(index+1);
    return winner;
  }).sort(compare);
  // A reference or kernel score is only a proposal. Compare against the
  // finished results using this run's verified chart and event rules.
  if(planRows&&replanNeighbors&&rows.length&&!scenarioKey&&chartCount===1){
    progress(0,1,.89,'Checking alternative teams');
    const picks=await replanNeighbors(distinct(rows).slice(0,options.topN));
    for(const [index,seed] of picks.entries()){
      rows.push(bestOrder(seed,part=>progress(index,picks.length,.89+.11*(index+part)/picks.length,'Checking alternative teams')));
    }
    rows.sort(compare);
  }
  return {rows:distinct(rankFinal?rankFinal(rows):rows).slice(0,options.topN),scored};
}
