import {boardPointsAtRank,boardReachability,boardResetCuts} from './unit-score-board-search';
import {boardProtection} from './board-protection';
import {protectedBoardBonus} from './gpu-board-bonus-targets';
import {ratingTotals} from './optimizer-score-order';

const rewards=new Set(['workReward','miniGameReward','rewardExp','rewardQty']);
const personal=new Set(['param','sense','performance','technique','paramPermil','sensePermil','performancePermil',
  'techniquePermil','activeChance','activeEffect','activeFreq']);
const resetBoards=plan=>plan.changes.filter(change=>change.resets.length).length;
const effort=(a,b)=>a.members-b.members||a.resets-b.resets;
const weight=(amount,need)=>amount.reduce((sum,n,i)=>sum+n/need[i],0);

// Retain the solver's ordering between distinct outcomes. Only consecutive, equally
// scoring finalists are reordered, after every one has had its own layout consolidated.
export function orderTiedBoardPlans(rows,objective){
  const key=row=>{
    if(objective==='unitScore')return row.displayUnitScore;
    const scores=[row.reviewedScore?.average??row.score,row.reviewedScore?.maximum??row.maxScore];
    if(objective==='holomemLb')return row.ratingContributors?.length?JSON.stringify(ratingTotals(row.ratingContributors)):
      JSON.stringify([row.rating,...scores.map(Math.round)]);
    return JSON.stringify([...scores,row.eventPointsAvg,row.eventPointsMax,row.value,row.tieScore,row.otherScore]);
  };
  for(let start=0;start<rows.length;){
    let end=start+1;
    const value=key(rows[start]);
    while(end<rows.length&&value!=null&&key(rows[end])===value)end++;
    if(end-start>1){
      const sorted=rows.slice(start,end).sort((a,b)=>(a.plan?resetBoards(a.plan):0)-(b.plan?resetBoards(b.plan):0)||
        (a.plan?.resetCount??0)-(b.plan?.resetCount??0));
      rows.splice(start,sorted.length,...sorted);
    }
    start=end;
  }
}

function refundOf(ids,nodes){
  const refund={};
  for(const id of ids)for(const item of nodes.get(id).items)refund[item.id]=(refund[item.id]??0)+item.qty;
  return refund;
}

// The same unamplified, always-on flat stat has the same effect on every team member
// regardless of which Board supplies it. Match individual copies exactly, including
// the base value, so per-node rounding stays identical for all scoring models.
function interchangeableStats(data,topology,nodes,board,keep){
  const covered=new Set(),effects=new Map();
  for(const [slot,id] of Object.entries(board.cards)){
    const node=nodes.get(slot),extent=data.connects?.[id]?.extent;
    if(!node||!extent)return effects;
    for(const [x,y] of extent)covered.add((node.x+x)+','+(node.y+y));
  }
  for(const n of topology)if(n.pts>0&&n.targetType==='ALL'&&n.charTrigger==='ALWAYS'&&
    !n.songTrigger&&!protectedBoardBonus(n,keep)&&['param','sense','performance','technique'].includes(n.kind)&&
    !covered.has(n.x+','+n.y))effects.set(n.id,'stat:'+n.kind+':'+n.value);
  return effects;
}

// Preserve every active node capable of changing the finalist, including free nodes on reopened paths.
// With identical occupied slots and Connect cards this preserves every applicable effect and its value
// on every chart, including reviewed scoring, without relying on a rounded rating or an estimate.
function affectsResult(node,owner,members,leader,keep){
  if(protectedBoardBonus(node,keep))return true;
  if(node.songTrigger)return true;
  if(!node.kind)return !node.socket&&!!node.description;
  if(node.charTrigger==='SET_LIVE_LEADER'&&owner!==leader)return false;
  if(rewards.has(node.kind))return false;
  if(node.targetType==='SKILL_TREE_CHARACTER'&&personal.has(node.kind))return members.includes(owner);
  return true;
}

function donorOptions(donor,items,need,firstStat,branches,dreamRank){
  const {owner,base,original,nodes,topology,validate,previous}=donor;
  const owned=new Set(original.nodes);
  const options=new Map();
  function funding(ids){
    const amounts=refundOf(ids,nodes);
    for(const id of ids){
      const stat=donor.effects.get(id);
      if(stat)amounts[stat]=(amounts[stat]??0)+1;
    }
    return amounts;
  }
  function add(ids){
    const removed=new Set(ids);
    const refund=funding(removed);
    if(Object.keys(refund).some(id=>id.startsWith('stat:')&&(!items.includes(id)||refund[id]>need[items.indexOf(id)])))return;
    const amounts=items.map((item,i)=>Math.min(need[i],refund[item]??0));
    if(!amounts.some(Boolean))return;
    const key=amounts.join(',');
    if(options.has(key)&&options.get(key).count<=removed.size)return;
    const board={...base,nodes:base.nodes.filter(id=>!removed.has(id))};
    const state=validate(board);
    if(!state)return;
    options.set(key,{owner,board,spent:state.spent,amounts,count:removed.size});
  }
  const cuts=[];
  for(const ids of boardResetCuts(topology,base,dreamRank)?.values()??[]){
    if(!ids.length||ids.some(id=>!owned.has(id)||!branches.includes(nodes.get(id).branch)||
      donor.required.has(id)||Object.hasOwn(base.cards,id)))continue;
    const refund=funding(ids);
    if(ids.some(id=>donor.effects.has(id)&&!items.includes(donor.effects.get(id))))continue;
    if(items.some(item=>refund[item]>0))cuts.push({ids,refund});
  }
  if(previous.length)add(previous.filter(id=>base.nodes.includes(id)));
  // Several independent tips or branches on one member can jointly pay for a purchase.
  // Include small cuts as well as bundles that cover each scarce item or the combined shortage.
  for(const cut of cuts)add(cut.ids);
  for(const focus of [-1,...items.keys()]){
    const value=cut=>need.reduce((sum,n,i)=>sum+(focus===-1||focus===i?Math.min(cut.refund[items[i]]??0,n)/n:0),0);
    const ordered=cuts.map(cut=>({cut,rate:value(cut)/cut.ids.length})).filter(entry=>entry.rate>0)
      .sort((a,b)=>b.rate-a.rate||a.cut.ids.length-b.cut.ids.length);
    const removed=new Set(),covered=items.map(()=>0);
    for(const {cut} of ordered){
      const fresh=cut.ids.filter(id=>!removed.has(id));
      const extra=funding(fresh);
      if(items.some((item,i)=>i>=firstStat&&covered[i]+(extra[item]??0)>need[i]))continue;
      if(!items.some((item,i)=>covered[i]<need[i]&&extra[item]>0))continue;
      for(const id of fresh)removed.add(id);
      items.forEach((item,i)=>covered[i]+=extra[item]??0);
      add(removed);
      if(covered.every((n,i)=>n>=need[i]))break;
    }
  }
  return [...options.values()];
}

// The ordinary solver's winning team, purchases, slot order and Connect assignments stay fixed.
// Each Board offers mutually exclusive funding options. Keep distinct partial material balances
// so a surplus of one cube colour cannot hide a remaining hexa shortage.
export function consolidateResetBoards(data,payload,plan,members,leader){
  const {account,boardOpt}=payload;
  if(!boardOpt?.preferFewerResetBoards||boardOpt.ignoreExisting||plan?.ignoredExisting||
    !leader||members.some(id=>!id)||!plan?.resetCount||!plan.changes?.length)return plan;
  const compact=findFunding(data,account,boardOpt,plan,members,leader,false);
  return resetBoards(compact)>1?findFunding(data,account,boardOpt,compact,members,leader,true):compact;
}

function findFunding(data,account,boardOpt,plan,members,leader,matchStats){
  const oldEffort={members:resetBoards(plan),resets:plan.resetCount};
  const changes=new Map(plan.changes.map(change=>[change.owner,change]));
  const donors=[],restoredRefund={...plan.refunded},restoredStats={};
  let mandatoryResets=plan.resetCount,mandatoryMembers=oldEffort.members;
  const prepare=(owner,original)=>{
    if(!original?.nodes.length||boardProtection(boardOpt,owner)!=='flexible')return;
    const topology=data.boards[owner];
    const final=plan.saves[owner]??original,change=changes.get(owner);
    const rank=plan.ranks?.[owner]??account.ranks?.[owner];
    if(!topology||!(rank>0))return;
    const budget=change?.ptsBudget??boardPointsAtRank(data.boardPointLadder,rank);
    const current=boardReachability(topology,final,account.dreamRank);
    const nodes=new Map(topology.map(n=>[n.id,n]));
    if(!current||!original.nodes.every(id=>nodes.has(id))||!final.nodes.every(id=>current.active.has(id)))return;
    const keep=boardOpt.keep?.targets??{};
    const effects=matchStats?interchangeableStats(data,topology,nodes,final,keep):new Map();
    const sensitive=topology.filter(n=>!effects.has(n.id)&&affectsResult(n,owner,members,leader,keep));
    const required=new Set(sensitive.filter(n=>current.active.has(n.id)).map(n=>n.id));
    const slots=Object.keys(final.cards);
    const validate=board=>{
      const state=boardReachability(topology,board,account.dreamRank);
      if(!state||state.spent>budget||!board.nodes.every(id=>state.active.has(id))||
        !slots.every(id=>state.active.has(id))||sensitive.some(n=>required.has(n.id)!==state.active.has(n.id)))return null;
      return state;
    };
    let base=final,spent=current.spent;
    const previous=change?.resets??[];
    if(previous.length){
      const restored={...final,nodes:[...new Set([...final.nodes,...previous])]};
      const state=validate(restored);
      if(state){
        base=restored;spent=state.spent;
        mandatoryResets-=previous.length;
        mandatoryMembers--;
        for(const [item,quantity] of Object.entries(refundOf(previous,nodes)))restoredRefund[item]=(restoredRefund[item]??0)-quantity;
        for(const id of previous){
          const stat=effects.get(id);
          if(stat)restoredStats[stat]=(restoredStats[stat]??0)+1;
        }
      }
    }
    donors.push({owner,original,base,spent,budget,nodes,topology,validate,required,previous,effects,
      mandatory:previous.length>0&&base===final});
  };
  for(const change of plan.changes)if(change.resets.length)prepare(change.owner,account.boards[change.owner]);
  if(mandatoryMembers===oldEffort.members||matchStats&&!Object.keys(restoredStats).length||
    Object.values(restoredRefund).some(n=>!Number.isSafeInteger(n)||n<0))return plan;
  const items=Object.keys(plan.bought).filter(id=>!boardOpt.infiniteMaterials&&
    plan.bought[id]>(boardOpt.materials[id]??0)+(restoredRefund[id]??0));
  const need=items.map(id=>plan.bought[id]-(boardOpt.materials[id]??0)-(restoredRefund[id]??0));
  const firstStat=items.length;
  for(const [stat,quantity] of Object.entries(restoredStats)){items.push(stat);need.push(quantity);}
  let winner={members:mandatoryMembers,resets:mandatoryResets,parent:null,option:null};
  if(items.length){
    if(boardOpt.noRefund)return plan;
    const known=new Set(donors.map(d=>d.owner));
    for(const [owner,original] of Object.entries(account.boards))if(!known.has(owner))prepare(owner,original);
    let frontier=[{...winner,left:need,gap:need.length}],best=oldEffort;
    winner=null;
    for(const donor of donors.sort((a,b)=>Number(b.mandatory)-Number(a.mandatory))){
      const options=donorOptions(donor,items,need,firstStat,boardOpt.branches,account.dreamRank);
      if(!options.length)continue;
      const byBalance=new Map();
      function keep(state){
        const key=state.left.join(',')+';'+state.members;
        if(!byBalance.has(key)||byBalance.get(key).resets>state.resets)byBalance.set(key,state);
      }
      for(const state of frontier){
        keep(state);
        for(const option of options){
          const resets=state.resets+option.count,members=state.members+Number(!donor.mandatory);
          if(members>best.members||members===best.members&&resets>=best.resets||
            boardOpt.maxResets>=0&&resets>boardOpt.maxResets)continue;
          if(option.amounts.some((n,i)=>i>=firstStat&&n>state.left[i]))continue;
          const left=state.left.map((n,i)=>Math.max(0,n-option.amounts[i]));
          const gap=weight(left,need);
          if(gap>=state.gap)continue;
          const trial={members,resets,left,gap,option,parent:state};
          if(!gap){winner=best=trial;}else keep(trial);
        }
      }
      const states=[...byBalance.values()];
      const byCost=states.slice().sort((a,b)=>effort(a,b)||a.gap-b.gap);
      frontier=[...new Set([...states.sort((a,b)=>a.gap-b.gap||effort(a,b)).slice(0,48),...byCost.slice(0,24)])];
    }
    if(!winner)return plan;
  }
  const chosen=new Map();
  for(let step=winner;step?.option;step=step.parent)chosen.set(step.option.owner,step.option);
  const saves={...plan.saves},refunded={...plan.refunded};
  for(const donor of donors){
    const {owner,previous,original,nodes,budget}=donor;
    const choice=chosen.get(owner),board=choice?.board??donor.base;
    if(board===(plan.saves[owner]??original))continue;
    const final=new Set(board.nodes),resets=original.nodes.filter(id=>!final.has(id));
    const change=changes.get(owner)??{owner,buys:[],connects:[],ptsBudget:budget};
    for(const [item,qty] of Object.entries(refundOf(previous,nodes)))refunded[item]=(refunded[item]??0)-qty;
    for(const [item,qty] of Object.entries(refundOf(resets,nodes)))refunded[item]=(refunded[item]??0)+qty;
    saves[owner]=board;
    if(change.buys.length||resets.length||change.connects.length)
      changes.set(owner,{...change,resets,ptsSpent:choice?.spent??donor.spent});
    else changes.delete(owner);
  }
  const finalChanges=[...changes.values()],resetCount=finalChanges.reduce((n,c)=>n+c.resets.length,0);
  if(resetCount!==winner.resets||finalChanges.filter(c=>c.resets.length).length!==winner.members||
    effort(winner,oldEffort)>=0||boardOpt.maxResets>=0&&resetCount>boardOpt.maxResets||
    Object.values(refunded).some(qty=>!Number.isSafeInteger(qty)||qty<0)||
    !boardOpt.infiniteMaterials&&Object.entries(plan.bought).some(([id,qty])=>qty>(boardOpt.materials[id]??0)+(refunded[id]??0)))return plan;
  return {...plan,saves,changes:finalChanges,refunded,resetCount};
}
