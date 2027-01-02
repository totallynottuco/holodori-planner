import {boardChanges} from './saved-boards';
import {preservesBoard} from './board-protection';
import {boardReachability} from './unit-score-board-search';

export {compareEffort} from './optimizer-score-order.js';

// Reprice the affected Boards against the search baseline, not the trial layout.
// Cancelling a planned unlock releases its cost but earns no refund or reset.
export function fund(plan,updates,options){
  const replacements=[];
  let resetCount=plan.resetCount;
  for(const [owner,{info,board}] of updates){
    const {original,byId,nodes,budget,dreamRank}=info;
    if(new Set(board.nodes).size!==board.nodes.length||original.nodes.some(id=>!byId.has(id))||
      !preservesBoard(options,owner,original,board))return;
    const state=boardReachability(nodes,board,dreamRank);
    if(!state||state.spent>budget||board.nodes.some(id=>!state.active.has(id)))return;
    for(const id of Object.keys(board.cards))if(!state.active.has(id)||!byId.get(id)?.socket)return;
    const buys=[],resets=[],connects=[];
    for(const {kind,id,card} of boardChanges(original,board)){
      if(kind==='connect')connects.push({socket:id,cardId:card??null});
      else {
        const node=byId.get(id);
        if(kind==='buy'&&((node.lock??0)>dreamRank||node.branch&&!options.branches.includes(node.branch)))return;
        (kind==='buy'?buys:resets).push(id);
      }
    }
    const previous=plan.changes.find(c=>c.owner===owner);
    resetCount+=resets.length-(previous?.resets.length??0);
    const change=buys.length||resets.length||connects.length?
      {owner,buys,resets,connects,ptsBudget:budget,ptsSpent:state.spent}:null;
    replacements.push({previous,change,byId});
  }
  if(options.maxResets>=0&&resetCount>options.maxResets)return;

  // A paired transfer may be affordable only after its last donor.
  // Price the entire transaction before copying the full roster.
  const bought={...plan.bought},refunded={...plan.refunded};
  function account(change,byId,sign){
    for(const id of change.buys)for(const item of byId.get(id).items)
      bought[item.id]=(bought[item.id]??0)+sign*item.qty;
    if(!options.noRefund)for(const id of change.resets)for(const item of byId.get(id).items)
      refunded[item.id]=(refunded[item.id]??0)+sign*item.qty;
  }
  for(const {previous,change,byId} of replacements){
    if(previous)account(previous,byId,-1);
    if(change)account(change,byId,1);
  }
  if(!options.infiniteMaterials)for(const id in bought)
    if(bought[id]>(options.materials[id]??0)+(refunded[id]??0))return;
  const saves={...plan.saves},changes=plan.changes.filter(change=>!updates.has(change.owner));
  for(const [owner,{board}] of updates)saves[owner]=board;
  for(const {change} of replacements)if(change)changes.push(change);
  return {...plan,saves,bought,refunded,resetCount,changes};
}
