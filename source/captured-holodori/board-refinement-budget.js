import {boardChanges} from './saved-boards';
import {preservesBoard} from './board-protection';
import {boardReachability} from './unit-score-board-search';

const edits=plan=>plan.changes.reduce((n,c)=>n+c.buys.length+c.connects.length,0);
const resetOwners=plan=>plan.changes.filter(c=>c.resets.length).length;

// Reprice the affected Boards against the search baseline, not the trial layout.
// Cancelling a planned unlock releases its cost but earns no refund or reset.
export function fund(plan,updates,options){
  const bought={...plan.bought},refunded={...plan.refunded},saves={...plan.saves};
  let resetCount=plan.resetCount;
  const changes=plan.changes.filter(change=>!updates.has(change.owner));
  for(const [owner,{info,board}] of updates){
    const {original,byId,nodes,budget,dreamRank}=info;
    if(new Set(board.nodes).size!==board.nodes.length||original.nodes.some(id=>!byId.has(id))||
      !preservesBoard(options,owner,original,board))return;
    const state=boardReachability(nodes,board,dreamRank);
    if(!state||state.spent>budget||[...board.nodes,...Object.keys(board.cards)].some(id=>!state.active.has(id)))return;
    if(Object.keys(board.cards).some(id=>!byId.get(id)?.socket))return;
    const buys=[],resets=[],connects=[];
    for(const {kind,id,card} of boardChanges(original,board)){
      if(kind==='connect')connects.push({socket:id,cardId:card??null});
      else {
        const node=byId.get(id);
        if(kind==='buy'&&((node.lock??0)>dreamRank||node.branch&&!options.branches.includes(node.branch)))return;
        (kind==='buy'?buys:resets).push(id);
      }
    }
    const account=(change,sign)=>{
      resetCount+=sign*change.resets.length;
      for(const [ids,ledger] of [[change.buys,bought],[change.resets,refunded]]){
        if(ledger===refunded&&options.noRefund)continue;
        for(const id of ids)for(const item of byId.get(id).items)
          ledger[item.id]=(ledger[item.id]??0)+sign*item.qty;
      }
    };
    const previous=plan.changes.find(c=>c.owner===owner);
    if(previous)account(previous,-1);
    if(buys.length||resets.length||connects.length){
      const change={owner,buys,resets,connects,ptsBudget:budget,ptsSpent:state.spent};
      changes.push(change);
      account(change,1);
    }
    saves[owner]=board;
  }
  if(options.maxResets>=0&&resetCount>options.maxResets||!options.infiniteMaterials&&
    Object.entries(bought).some(([id,qty])=>qty>(options.materials[id]??0)+(refunded[id]??0)))return;
  return {...plan,saves,bought,refunded,resetCount,changes};
}

export function compareEffort(a,b,options){
  return (options.preferFewerResetBoards?resetOwners(a)-resetOwners(b):0)||
    a.resetCount-b.resetCount||edits(a)-edits(b);
}
