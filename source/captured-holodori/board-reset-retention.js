import {boardPointsAtRank,boardReachability} from './unit-score-board-search';
import {referenceBoardNodeValues} from './reference-rating-math';

// A search can borrow a whole branch while trying layouts. Settle those
// refunds against the final purchases and the owner's own Board Point limit.
export function retainFundedBoardNodes(data,payload,plan,members,leader,acceptScoringChange){
  const {account,boardOpt}=payload;
  if(!boardOpt||boardOpt.ignoreExisting||plan?.ignoredExisting||!leader||
    !plan?.changes?.some(change=>change.resets.length))return plan;
  const saves={...plan.saves},refunded={...plan.refunded},changes=[];
  const usedCards=new Set(Object.values({...account.boards,...saves}).flatMap(board=>Object.values(board.cards)));
  const roster={...payload.options?.boardConnectEntries,...account.owned};
  let retained=0;

  for(const change of plan.changes){
    const {owner}=change,original=account.boards[owner],topology=data.boards[owner];
    let board=saves[owner];
    if(!change.resets.length||!original||!board||!topology){changes.push(change);continue;}
    const byId=new Map(topology.map(node=>[node.id,node]));
    const current=new Set(board.nodes),owned=new Set(original.nodes);
    const pending=new Set(change.resets.filter(id=>owned.has(id)&&!current.has(id)&&byId.has(id)));
    const rank=plan.ranks?.[owner]??account.ranks?.[owner];
    const budget=change.ptsBudget??(Number.isInteger(rank)?boardPointsAtRank(data.boardPointLadder,rank):undefined);
    let state=boardReachability(topology,board,account.dreamRank);
    if(!state||!pending.size||!Number.isFinite(budget)){changes.push(change);continue;}
    const restored=new Set();
    let previousEffects;
    const effects=save=>referenceBoardNodeValues(owner,data,{[owner]:save},roster,account.dreamRank)
      .filter(({node})=>node.charTrigger!=='WORK'&&(node.charTrigger!=='SET_LIVE_LEADER'||owner===leader)&&
        (node.targetType!=='SKILL_TREE_CHARACTER'||members.includes(owner)||node.songTrigger||node.kind==='paramGroup'));

    function restore(ids){
      if(!ids.length)return false;
      const cost={};
      let points=state.spent;
      for(const id of ids){
        const node=byId.get(id);
        points+=node.pts;
        // Restoring an existing node only gives up the refund it earned.
        if(!boardOpt.noRefund)for(const item of node.items)cost[item.id]=(cost[item.id]??0)+item.qty;
      }
      if(points>budget||Object.entries(cost).some(([item,qty])=>qty>(refunded[item]??0)||
        !boardOpt.infiniteMaterials&&qty>(boardOpt.materials?.[item]??0)+(refunded[item]??0)-(plan.bought?.[item]??0)))return false;
      const next={...board,nodes:[...board.nodes,...ids]};
      const reach=boardReachability(topology,next,account.dreamRank);
      if(!reach||next.nodes.some(id=>!reach.active.has(id)))return false;
      // Reopen the original assignment with its slot, unless that card is
      // already assigned elsewhere. Existing overlapping footprints keep priority.
      const cards=Object.entries(original.cards).filter(([socket,id])=>!state.active.has(socket)&&
        reach.active.has(socket)&&!next.cards[socket]&&!usedCards.has(id));
      if(cards.length)next.cards={...Object.fromEntries(cards),...board.cards};
      previousEffects??=effects(board);
      const nextEffects=effects(next);
      const identical=previousEffects.length===nextEffects.length&&previousEffects.every(({node,value},i)=>
        node===nextEffects[i].node&&value===nextEffects[i].value);
      if(!identical&&!acceptScoringChange?.({...saves,[owner]:next},saves))return false;
      previousEffects=nextEffects;
      saves[owner]=board=next;
      state=reach;
      for(const [,id] of cards)usedCards.add(id);
      for(const [item,qty] of Object.entries(cost))refunded[item]-=qty;
      for(const id of ids){pending.delete(id);restored.add(id);}
      return true;
    }

    const ids=[...pending];
    if(!restore(ids)&&ids.length>1){
      // Common case: one leaf can pay for the new path. Check whole connected
      // alternatives so a detached socket or child listed first cannot strand it.
      const byPoints=(a,b)=>byId.get(a).pts-byId.get(b).pts||a.localeCompare(b);
      for(const donor of [...ids].sort(byPoints)){
        if(restore(ids.filter(id=>id!==donor)))break;
      }
      // Mixed material shortages can require several donors. Revisit children
      // after their parents are restored until no legal single restore remains.
      let progress;
      do{
        progress=false;
        for(const id of [...pending].sort(byPoints))if(restore([id]))progress=true;
      }while(progress&&pending.size);
    }
    if(!restored.size){changes.push(change);continue;}
    retained+=restored.size;
    const resets=change.resets.filter(id=>!restored.has(id));
    const connects=change.connects.filter(({socket})=>original.cards[socket]!==board.cards[socket]);
    if(resets.length||change.buys.length||connects.length)
      changes.push({...change,resets,connects,ptsSpent:state.spent});
  }
  return retained?{...plan,saves,changes,refunded,resetCount:plan.resetCount-retained}:plan;
}
