import {compareEffort,ratingFor,ratingTotals} from './optimizer-score-order';
import {boardPlanningBaseline,boardProtection} from './board-protection';
import {boardPointsAtRank,boardResetCuts} from './unit-score-board-search';
import {fund} from './board-refinement-budget';
import {boardBonusTarget,protectedBoardBonus} from './gpu-board-bonus-targets';
import {referenceBoardNodeValues} from './reference-rating-math';
import {trimBoardPurchases} from './board-completion';
import {retainFundedBoardNodes} from './board-reset-retention';
import {originalConnectGroups} from './board-connect-retention';

// Only compare complete results. Using a relative epsilon in a sort comparator
// or against the last accepted edit would let a series of small losses add up.
const precision=10000;
const empty={nodes:[],cards:{}};
const rankedSongs=row=>row.reviewedScore?.ratingSongs??row.ratingContributors??row.ratingSongs;

function outcome(row,payload,data,payout){
  const {options,boardOpt}=payload;
  if(boardOpt.objective==='unitScore'){
    const score=row.displayUnitScore;
    const rank=data.deckRanks?.filter(r=>score>=r.value).length;
    return {score,other:0,rank};
  }
  if(options.eventPoints){
    const points=row.reviewedScore?.eventPoints??(row.eventPointsAvg!=null?row:payout?.(row));
    if(!points)return;
    return options.sortBy==='max'?{score:points.eventPointsMax,other:points.eventPointsAvg,exact:true}:
      {score:points.eventPointsAvg,other:points.eventPointsMax,exact:true};
  }
  const rated=options.ratingSearch||boardOpt.objective==='holomemLb';
  const charts=rated&&rankedSongs(row);
  if(charts?.length){
    const {rating,tieScore,otherScore}=ratingTotals(charts);
    return {rank:rating,score:tieScore,other:otherScore};
  }
  const avg=row.reviewedScore?.average??row.score,max=row.reviewedScore?.maximum??row.maxScore;
  const [score,other]=options.sortBy==='max'?[max,avg]:[avg,max];
  return {score,other,rank:rated?ratingFor(score):undefined};
}

function affordableTie(peak,trial,strict){
  if(!peak||!trial||peak.rank!==trial.rank)return false;
  const close=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&
    (b>=a||!peak.exact&&!strict&&a-b<=Math.abs(a)/precision);
  return close(peak.score,trial.score)&&close(peak.other,trial.other);
}

// Reprice changes against the actual starting Boards. A refund used by
// another member cannot be returned, even if the donor has points left.
export function reduceBoardSpending(data,payload,winner,{order,roster,context,targets,replay,compare,payout,alternatives=[]}){
  const {boardOpt:opt,account}=payload;
  if(!winner.plan?.changes?.length)return winner;
  const leader=winner.leaderChar,keep=opt.keep?.targets??{};
  const baseline=boardPlanningBaseline(account.boards,opt);
  const strict=payload.strictBoardScore||payload.options.goal==='next';
  const mark=row=>outcome(row,payload,data,payout);
  let peak=winner.plan.scoreAnchor??mark(winner);
  if(!peak||!Number.isFinite(peak.score)||!Number.isFinite(peak.other))return winner;
  const cost=plan=>compareEffort(plan,winner.plan,opt,data);
  const info=new Map();
  function details(owner){
    if(info.has(owner))return info.get(owner);
    const nodes=data.boards[owner],rank=winner.plan.ranks?.[owner];
    if(!nodes||!Number.isInteger(rank)||boardProtection(opt,owner)==='locked')return;
    const entry={nodes,byId:new Map(nodes.map(n=>[n.id,n])),original:baseline[owner]??empty,
      dreamRank:account.dreamRank,budget:boardPointsAtRank(data.boardPointLadder,rank)};
    info.set(owner,entry);
    return entry;
  }
  function consider(trial){
    if(!trial?.plan||cost(trial.plan)>=0)return false;
    const result=mark(trial);
    if(!result||!Number.isFinite(result.score)||!Number.isFinite(result.other))return false;
    const better=result.rank!==peak.rank?result.rank>peak.rank:
      result.score>peak.score||result.score===peak.score&&result.other>peak.other;
    if(better&&compare(trial,winner)<0){
      // A marginal improvement in the primary must not silently lower
      // the other metric's floor for every later cost check.
      if(peak.rank===result.rank&&result.score-peak.score<=Math.abs(peak.score)/precision){
        if(!affordableTie(peak,result,strict))return false;
        peak={...result,other:Math.max(peak.other,result.other)};
      }else peak=result;
    }
    else if(!affordableTie(peak,result,strict))return false;
    winner=trial;
    return true;
  }
  function tryPlan(plan){
    if(!plan||plan===winner.plan||cost(plan)>=0)return false;
    return consider(replay(plan,winner));
  }
  function edit(owner,entry,board){
    return tryPlan(fund(winner.plan,new Map([[owner,{info:entry,board}]]),opt));
  }
  const requested=Object.keys(keep).length>0;
  if(!requested){
    for(const trial of alternatives)consider(trial);
    if(winner.plan.changes.length){
      const plan={...winner.plan,saves:baseline,changes:[],resetCount:0,refunded:{},bought:{}};
      tryPlan(plan);
    }
  }
  // Recheck the *final* songs and order, including Connect changes made
  // after completion. Do not immediately buy the deleted path again.
  function settle(){
    const plan=winner.plan;
    if(!plan.changes.length)return;
    const trimmed=trimBoardPurchases(data,payload,plan,order,leader,roster,targets(winner),context(plan));
    if(trimmed!==plan)tryPlan(trimmed);
    const retained=retainFundedBoardNodes(data,payload,winner.plan,order.map(c=>c.characterId),leader);
    if(retained!==winner.plan)tryPlan(retained);
  }
  settle();
  // Undo an assignment together with every dependent move. Reverting a
  // single slot in a chain could duplicate a card on the source Board.
  function returnConnects(){
    for(const updates of originalConnectGroups(winner.plan,details,id=>winner.plan.saves[id])){
      if(requested){
        const coverage=(owner,board)=>new Map(referenceBoardNodeValues(owner,data,{[owner]:board},roster,
          account.dreamRank).filter(({node})=>protectedBoardBonus(node,keep)).map(({node,value})=>[node.id,value]));
        if([...updates].some(([owner,{board}])=>{
          const after=coverage(owner,board);
          return [...coverage(owner,winner.plan.saves[owner])].some(([id,value])=>!(after.get(id)>=value));
        }))continue;
      }
      const plan=fund(winner.plan,updates,opt);
      if(!plan)continue;
      const ids=Object.values({...baseline,...plan.saves}).flatMap(board=>Object.values(board.cards));
      if(ids.length===new Set(ids).size)tryPlan(plan);
    }
  }
  // Test terminal purchases first. A prerequisite becomes a candidate
  // only after its last dependent disappears. Paid goals and occupied
  // slots must survive every test. A rejected leaf may still be needed.
  function leaves(){
    const offers=[];
    for(const change of winner.plan.changes){
      if(!change.buys.length)continue;
      const {owner}=change,entry=details(owner),board=winner.plan.saves[owner];
      if(!entry||!board)continue;
      const cuts=boardResetCuts(entry.nodes,board,entry.dreamRank);
      for(const id of change.buys){
        const node=entry.byId.get(id);
        if(!node||board.cards[id]||cuts?.get(id)?.length!==1||
          boardBonusTarget(node,keep))continue;
        const bought=Object.fromEntries(node.items.map(item=>[item.id,item.qty]));
        offers.push({owner,entry,id,node,bought});
      }
    }
    return offers.sort((a,b)=>compareEffort(b,a)||b.node.pts-a.node.pts);
  }
  // First try returning redundant resets. With spare points a restored
  // faction bonus or activation node may be equal or better on this chart.
  function restore(){
    if(opt.ignoreExisting||winner.plan.ignoredExisting||!winner.plan.resetCount)return;
    for(const {owner,resets} of winner.plan.changes){
      if(!resets.length)continue;
      const entry=details(owner);
      if(!entry)continue;
      const remaining=new Set(resets.filter(id=>entry.original.nodes.includes(id)));
      for(let again=true;again&&remaining.size;){
        again=false;
        for(const id of remaining){
          const board=winner.plan.saves[owner];
          if(board.nodes.includes(id))continue;
          const trial={...board,nodes:board.nodes.concat(id)};
          if(edit(owner,entry,trial)){
            remaining.delete(id);
            again=true;
          }
        }
      }
    }
  }
  // A paid swap can look necessary in both directions: the new node
  // scores, but undoing the reset alone exceeds the budget. Price the
  // original branch, Board and same-colour transfers as single transactions.
  function returnTrades(){
    if(!winner.plan.resetCount||opt.ignoreExisting||winner.plan.ignoredExisting)return;
    const groups=new Map();
    for(const {owner,buys,resets} of winner.plan.changes){
      const info=details(owner);
      if(!info)continue;
      for(const id of [...buys,...resets]){
        const branch=info.byId.get(id)?.branch;
        const keys=[owner];
        if(branch)keys.push(owner+'/'+branch,'/'+branch);
        for(const key of keys){
          if(!groups.has(key))groups.set(key,new Map());
          const group=groups.get(key);
          if(!group.has(owner))group.set(owner,new Set());
          group.get(owner).add(id);
        }
      }
    }
    function* transfers(){
      yield* groups.values();
      // Other recipients of this colour may still need their new paths.
      // Test donors individually when a whole-colour rollback cannot win.
      for(const [key,group] of groups){
        if(!key.startsWith('/')||group.size<3)continue;
        const donors=[],recipients=[];
        for(const [owner,ids] of group){
          const original=details(owner).original.nodes;
          const resets=new Set(),buys=new Set();
          for(const id of ids)(original.includes(id)?resets:buys).add(id);
          if(resets.size)donors.push([owner,resets]);
          if(buys.size)recipients.push([owner,buys]);
        }
        for(const from of donors)for(const to of recipients)if(from[0]!==to[0])yield new Map([from,to]);
      }
    }
    const seen=new Set();
    for(const group of transfers()){
      const updates=new Map();
      let buying=false,resetting=false;
      for(const [owner,ids] of group){
        const info=details(owner),board=winner.plan.saves[owner];
        const remove=board.nodes.filter(id=>ids.has(id)&&!info.original.nodes.includes(id));
        const restore=info.original.nodes.filter(id=>ids.has(id)&&!board.nodes.includes(id));
        if(!remove.length&&!restore.length)continue;
        if(remove.some(id=>board.cards[id]||boardBonusTarget(info.byId.get(id),keep))){updates.clear();break;}
        buying||=!!remove.length;
        resetting||=!!restore.length;
        const nodes=board.nodes.filter(id=>!remove.includes(id)).concat(restore);
        updates.set(owner,{info,board:{...board,nodes}});
      }
      if(!updates.size||!buying||!resetting)continue;
      const key=JSON.stringify([...updates].map(([owner,{board}])=>[owner,board.nodes]));
      if(seen.has(key))continue;
      seen.add(key);
      tryPlan(fund(winner.plan,updates,opt));
    }
  }
  // Accept only strictly cheaper plans. Once the budget, assignments or
  // surviving paths change even a previously rejected edit can become legal.
  while(winner.plan.changes.length){
    const previous=winner;
    restore();
    returnConnects();
    returnTrades();
    if(winner!==previous)settle();
    for(const {owner,entry,id} of leaves()){
      const board=winner.plan.saves[owner];
      if(!board.nodes.includes(id))continue;
      const trial={...board,nodes:board.nodes.filter(n=>n!==id)};
      edit(owner,entry,trial);
    }
    if(previous===winner)break;
    settle();
  }
  const final=mark(winner);
  if(final.score!==peak.score||final.other!==peak.other)
    winner={...winner,plan:{...winner.plan,scoreAnchor:peak}};
  return winner;
}

// The optimizer supplies the score order. Only reorder a band around a
// fixed winner. No loss is allowed in a baseline or an upgrade comparison.
export function orderByBoardCost(rows,payload,data,carryAnchor=false){
  const opt=payload.boardOpt;
  if(!opt||rows.length<2)return rows;
  const strict=payload.strictBoardScore||payload.options.goal==='next';
  const entries=rows.map(row=>{
    const mark=outcome(row,payload,data);
    return {row,mark,anchor:row.plan?.scoreAnchor??mark};
  });
  // A reduced plan may have slipped below another finalist. Anchor the
  // group to the best original score even if it is now the second row.
  if(entries.some(e=>e.mark!==e.anchor))entries.sort(({anchor:a},{anchor:b})=>
    (b?.rank??0)-(a?.rank??0)||b?.score-a?.score||b?.other-a?.other);
  let write=0;
  while(entries.length){
    const first=entries.shift(),peak=first.anchor;
    const group=[first];
    if(peak)for(let i=0;i<entries.length;){
      const trial=entries[i];
      if(!affordableTie(peak,trial.mark,strict)||!affordableTie(first.mark,trial.mark,strict)){
        i++;
        continue;
      }
      group.push(...entries.splice(i,1));
    }
    group.sort((a,b)=>compareEffort(a.row.plan,b.row.plan,opt,data));
    for(const {row,mark} of group){
      // A winner passed on for another cost check must retain the original
      // score floor even when the original finalist misses the top-N cut.
      rows[write++]=carryAnchor&&row.plan&&peak&&mark&&(mark.score<peak.score||mark.other<peak.other)
        ?{...row,plan:{...row.plan,scoreAnchor:peak}}:row;
    }
  }
  return rows;
}
