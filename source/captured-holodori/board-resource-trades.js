import {boardPlanningBaseline,boardProtection} from './board-protection';
import {boardFrontierPaths,boardPointsAtRank,boardReachability,boardResetCuts,affectsTeam} from './unit-score-board-search';
import {referenceBoardNodeValues,referenceBoardSongMatches} from './reference-rating-math';
import {protectedBoardBonus} from './gpu-board-bonus-targets';
import {fund} from './board-refinement-budget';
import {boardConnectLocations} from './saved-boards';

const empty={nodes:[],cards:{}};
const green=new Set(['green']);
const skills=new Set(['activeChance','activeFreq','activeEffect']);
const plus=(board,path)=>({...board,nodes:board.nodes.concat(path.filter(n=>n.pts).map(n=>n.id))});
const minus=(board,ids)=>({...board,nodes:board.nodes.filter(id=>!ids.includes(id))});
const byOwner=updates=>new Map(updates.map(update=>[update.info.owner,update]));

// A capped generation node has no marginal value to a member who's already
// at the limit. Count all of that member's groups together, as in scoring.
export function greenValue(base,limit,first,second){
  let delta=0;
  for(let i=0;i<base.length;i++){
    const amount=base[i]+first.group[i]+(second?.group[i]??0);
    delta+=Math.min(limit,amount)-Math.min(limit,base[i]);
  }
  return 3*delta+base.length*(first.flat+(second?.flat??0));
}

export function refineResources(data,payload,row,order,roster,songs,evaluate,compare,{statsOnly=false,complete}={}){
  const {account,boardOpt:options}=payload;
  const {dreamRank}=account,leader=row.leaderChar;
  const baseline=boardPlanningBaseline(account.boards,options);
  const keep=options.keep?.targets??{},enabled=new Set(options.branches);
  const members=new Set(order.map(card=>card.characterId));
  const personal=new Set(['red','blue'].filter(branch=>enabled.has(branch)));
  const swappable=new Set([...personal,...(enabled.has('green')?green:[])]);
  const owners=new Map();
  let current=row;
  for(const [owner,rank] of Object.entries(row.plan.ranks)){
    const nodes=data.boards[owner],original=baseline[owner]??empty;
    if(!nodes||!Number.isInteger(rank))continue;
    const byId=new Map(nodes.map(n=>[n.id,n]));
    const mode=boardProtection(options,owner);
    const board=()=>current.plan.saves[owner]??original;
    if(!boardReachability(nodes,board(),dreamRank))continue;
    const budget=boardPointsAtRank(data.boardPointLadder,rank);
    const removable=id=>{
      const n=byId.get(id);
      return !board().cards[id]&&!protectedBoardBonus(n,keep)&&
        (!original.nodes.includes(id)||mode==='flexible'&&options.maxResets!==0);
    };
    owners.set(owner,{owner,nodes,byId,original,dreamRank,budget,board,removable,locked:mode==='locked'});
  }
  const active=[...owners.values()].filter(o=>!o.locked);
  const protectedTargets=Object.keys(keep).length>0;
  const improve=(base,updates,best)=>{
    if(protectedTargets)for(const {info,board} of updates){
      const previous=base.plan.saves[info.owner]??info.original;
      if(board.cards===previous.cards)continue;
      const coverage=save=>new Map(referenceBoardNodeValues(info.owner,data,{[info.owner]:save},roster,dreamRank)
        .filter(({node})=>protectedBoardBonus(node,keep)).map(({node,value})=>[node.id,value]));
      const after=coverage(board);
      for(const [id,value] of coverage(previous))if(!after.has(id)||after.get(id)<value)return best;
    }
    const plan=fund(base.plan,byOwner(updates),options);
    if(!plan)return best;
    const result=evaluate(plan);
    return compare(result,best)<0?result:best;
  };

  // Test frequency cuts separately: an earlier trigger can move the entire
  // skill window off a dense passage. Test capped chance against a replacement
  // in the same transaction so a neutral cut needn't win on its own.
  const skillOwners=statsOnly?[]:active.filter(({owner})=>personal.size&&(owner===leader||members.has(owner)));
  function bestPersonal(info,addOnly=false){
    const {owner,nodes,byId}=info;
    const useful=node=>affectsTeam(node,owner,order,leader)||
      node.songTrigger&&node.kind!=='songBonus'&&(owner===leader||node.charTrigger!=='SET_LIVE_LEADER')&&
        songs.some(song=>referenceBoardSongMatches(node.songTrigger,owner,{song,data}));
    const targets=new Set(nodes.filter(n=>personal.has(n.branch)&&useful(n)));
    if(!targets.size)return current;
    const board=info.board(),cuts=addOnly?[]:boardResetCuts(nodes,board,dreamRank);
    let best=current;
    const variants=[[]];
    const spare=info.budget-boardReachability(nodes,board,dreamRank).spent;
    const refunds=addOnly?[]:current.plan.changes.find(c=>c.owner===owner)?.resets??[];
    for(const id of refunds){
      const n=byId.get(id);
      if(n&&personal.has(n.branch))best=improve(current,[{info,board:plus(board,[n])}],best);
    }
    for(const [id,cut] of cuts){
      if(!cut.length||!cut.every(key=>swappable.has(byId.get(key).branch)&&info.removable(key)))continue;
      const root=byId.get(id);
      if(root.branch==='green'){
        // A capped green effect may be sitting on the last Board Points
        // needed for a better personal path, even with plenty of blue stock.
        if(cut.some(key=>byId.get(key).kind==='paramGroup'))variants.push(cut);
      }else if(cut.some(key=>skills.has(byId.get(key).kind))||!targets.has(root))variants.push(cut);
    }
    const full=boardFrontierPaths(nodes,board,dreamRank,personal,nodes.length);
    for(const cut of variants){
      const reduced=cut.length?minus(board,cut):board;
      const fromGreen=cut.length&&byId.get(cut[0]).branch==='green';
      if(cut.length&&!fromGreen)best=improve(current,[{info,board:reduced}],best);
      // Green and personal paths intersect only at the root. Share the
      // frontier between green cuts instead of traversing it again.
      const graph=!cut.length||fromGreen?full:boardFrontierPaths(nodes,reduced,dreamRank,swappable,nodes.length);
      const room=fromGreen?spare+cut.reduce((s,id)=>s+byId.get(id).pts,0):info.budget-graph.spent;
      for(const {path,points} of graph.paths){
        if(points>room||fromGreen&&points<=spare)continue;
        const end=path.at(-1);
        if(addOnly&&end.kind!=='activeFreq'&&end.kind!=='activeChance')continue;
        if(end.branch==='green'?points<=spare||!useful(end):!targets.has(end))continue;
        if(path.some(n=>cut.includes(n.id)))continue;
        best=improve(current,[{info,board:plus(reduced,path)}],best);
      }
    }
    return best;
  }
  // Try all singers against the same incumbent before changing anyone's
  // timing. Otherwise account order decides which competing window wins.
  const first=skillOwners.map(info=>({info,result:bestPersonal(info)}))
    .sort((a,b)=>compare(a.result,b.result));
  const starting=current;
  for(const {info,result} of first){
    let trial=current===starting?result:bestPersonal(info);
    // Bound expensive replacements, never the number of beneficial skill
    // purchases. Each additional trial must grow the Board and win on score.
    for(let pass=1;trial!==current;pass++){
      current=trial;
      trial=bestPersonal(info,pass>=3);
    }
  }

  // Green changes share the same item pool across all Boards. Rank complete
  // buy/refund pairs by effective stat gain before replaying the leading ones.
  if(enabled.has('green'))for(let pass=0;pass<4;pass++){
    const limit=data.boardLimits?.paramGroup??Infinity;
    const base=order.map(()=>0),buys=[],cuts=[];
    for(const info of owners.values()){
      const {owner,nodes,byId}=info,board=info.board();
      const effects=referenceBoardNodeValues(owner,data,{[owner]:board},roster,dreamRank);
      const values=new Map(effects.map(e=>[e.node.id,e.value]));
      const groupOf=n=>order.map(c=>c.groupingIds.includes(n.targetGrouping));
      for(const {node,value} of effects)if(node.kind==='paramGroup')
        groupOf(node).forEach((eligible,i)=>{if(eligible)base[i]+=value;});
      if(info.locked)continue;
      const graph=boardFrontierPaths(nodes,board,dreamRank,green,nodes.length);
      const proposal=(path,buy)=>{
        const sign=buy?1:-1,group=order.map(()=>0),cost={};
        let flat=0;
        const next=buy?plus(board,path):minus(board,path.map(n=>n.id));
        // A Connect already in place may boost a newly reached node.
        const amounts=buy&&Object.keys(board.cards).length?
          new Map(referenceBoardNodeValues(owner,data,{[owner]:next},roster,dreamRank).map(e=>[e.node.id,e.value])):values;
        for(const n of path){
          const value=sign*(amounts.get(n.id)??n.value);
          if(n.kind==='paramGroup')groupOf(n).forEach((match,i)=>{if(match)group[i]+=value;});
          else if(n.targetType==='ALL'&&['param','technique','performance','sense'].includes(n.kind))
            flat+=value*(n.kind==='param'?3:1);
          for(const item of n.items)cost[item.id]=(cost[item.id]??0)+sign*item.qty;
        }
        const change=current.plan.changes.find(c=>c.owner===owner);
        const resets=path.filter(n=>info.original.nodes.includes(n.id)).length*-sign;
        const points=path.reduce((sum,n)=>sum+n.pts,0);
        return {info,board:next,buy,flat,group,cost,resets,points,room:info.budget-graph.spent,wasReset:!!change?.resets.length};
      };
      for(const {path,points} of graph.paths){
        if(points>info.budget||!path.every(n=>n.branch==='green')||
          !affectsTeam(path.at(-1),owner,order,leader))continue;
        buys.push(proposal(path,true));
      }
      for(const cut of boardResetCuts(nodes,board,dreamRank).values()){
        if(!cut.length||!cut.every(id=>byId.get(id).branch==='green'&&info.removable(id)))continue;
        cuts.push(proposal(cut.map(id=>byId.get(id)),false));
      }
    }
    const {bought,refunded,resetCount}=current.plan;
    const candidates=[];
    const offer=(a,b)=>{
      const same=a.info===b?.info;
      if(a.points>a.room+(same?b.points:0)&&a.buy)return;
      const resets=a.resets+(b?.resets??0);
      if(options.maxResets>=0&&resetCount+resets>options.maxResets)return;
      if(!options.infiniteMaterials&&Object.keys(a.cost).some(id=>
        a.cost[id]+(b?.cost[id]??0)>(options.materials[id]??0)+(refunded[id]??0)-(bought[id]??0)))return;
      const gain=greenValue(base,limit,a,b);
      if(gain<0||!gain&&(resets>0||b))return;
      candidates.push({a,b,gain,resets,newOwner:b&&!b.wasReset&&b.resets>0?1:0});
    };
    for(const cut of cuts)if(!cut.resets)offer(cut);
    for(const buy of buys){
      if(greenValue(base,limit,buy)<=0&&buy.resets>=0)continue;
      offer(buy);
      // If the path already fits, removing a positive stat on another Board
      // cannot improve its gain. Neutral cuts are considered independently.
      if(buy.points<=buy.room&&(options.infiniteMaterials||Object.keys(buy.cost).every(id=>
        buy.cost[id]<=(options.materials[id]??0)+(refunded[id]??0)-(bought[id]??0))))continue;
      for(const cut of cuts)offer(buy,cut);
    }
    candidates.sort((a,b)=>b.gain-a.gain||(options.preferFewerResetBoards?a.newOwner-b.newOwner:0)||
      a.resets-b.resets||Number(!!a.b)-Number(!!b.b));
    let best=current;
    let checked=0;
    for(const {a,b} of candidates){
      if(a.info===b?.info){
        const removed=a.info.board().nodes.filter(id=>!b.board.nodes.includes(id));
        const board=minus(a.board,removed);
        const state=boardReachability(a.info.nodes,board,dreamRank);
        if(!board.nodes.every(id=>state.active.has(id)))continue;
        best=improve(current,[{info:a.info,board}],best);
      }else best=improve(current,b?[a,b]:[a],best);
      if(++checked>=12&&best!==current)break;
    }
    if(best===current)break;
    current=best;
  }

  // Return redundant intermediate swaps even if the two ends of a chain
  // are valuable. Move the displaced card back in the same transaction.
  const locationsOf=()=>boardConnectLocations({...baseline,...current.plan.saves});
  let used=locationsOf();
  for(const info of active){
    for(const [socket,id] of Object.entries(info.original.cards)){
      const board=info.board(),displaced=board.cards[socket];
      if(displaced===id)continue;
      const source=used.get(id),from=source&&owners.get(source.owner);
      if(source&&(!displaced||!from||from.locked||!roster[displaced]?.owned))continue;
      const cardMap={...board.cards,[socket]:id};
      const updates=[{info,board:{...board,cards:cardMap}}];
      if(from===info)cardMap[source.slot]=displaced;
      else if(from){
        const old=from.board();
        updates.push({info:from,board:{...old,cards:{...old.cards,[source.slot]:displaced}}});
      }
      const next=improve(current,updates,current);
      if(next!==current){current=next;used=locationsOf();}
    }
  }

  // Unwind whole Connect transfer chains. Restoring a single slot from a
  // cycle in isolation would duplicate the card and conceal an equivalent plan.
  const locations=new Map(),changes=new Map();
  for(const change of current.plan.changes){
    const info=owners.get(change.owner);
    if(!info||info.locked)continue;
    for(const {socket} of change.connects){
      const before=info.original.cards[socket],after=info.board().cards[socket];
      const entry={info,socket,before,after};
      changes.set(entry,[]);
      if(after)locations.set(after,entry);
    }
  }
  for(const [entry,links] of changes){
    const next=locations.get(entry.before);
    if(next){links.push(next);changes.get(next).push(entry);}
  }
  const visited=new Set();
  for(const entry of changes.keys()){
    if(visited.has(entry))continue;
    const queue=new Set([entry]),updates=new Map();
    for(const slot of queue){
      visited.add(slot);
      for(const adjacent of changes.get(slot))queue.add(adjacent);
      const {info,before,socket}=slot;
      const next=updates.get(info)??{info,board:{...info.board(),cards:{...info.board().cards}}};
      if(before)next.board.cards[socket]=before;
      else delete next.board.cards[socket];
      updates.set(info,next);
    }
    current=improve(current,[...updates.values()],current);
  }
  // An empty slot may now reach a funded node. Group interchangeable
  // footprints at their actual Bloom, then replay before claiming a card.
  if(complete)current=complete(current);
  used=locationsOf();
  const available=Object.keys(roster).filter(id=>roster[id].owned&&!used.has(id)&&data.connects[id]?.extent);
  for(const info of active){
    if(!available.length)break;
    const state=boardReachability(info.nodes,info.board(),dreamRank);
    const targets=info.nodes.filter(node=>state.active.has(node.id)&&(affectsTeam(node,info.owner,order,leader)||
      node.songTrigger&&songs.some(song=>referenceBoardSongMatches(node.songTrigger,info.owner,{song,data}))));
    for(const slot of info.nodes){
      if(!slot.socket||!state.active.has(slot.id)||info.board().cards[slot.id])continue;
      const choices=new Map();
      for(const id of available){
        const card=data.connects[id];
        const hit=targets.filter(n=>card.extent.some(([x,y])=>slot.x+x===n.x&&slot.y+y===n.y));
        if(!hit.length)continue;
        const power=card.levels[card.level2Bloom&&roster[id].bloom>=card.level2Bloom?1:0]?.permil;
        const key=hit.map(n=>n.id).join(',')+(hit.some(n=>n.kind==='activeFreq')?'/'+power:'');
        if(power>(choices.get(key)?.power??0))choices.set(key,{power,id});
      }
      let best=current;
      const board=info.board();
      for(const {id} of choices.values())
        best=improve(current,[{info,board:{...board,cards:{...board.cards,[slot.id]:id}}}],best);
      if(best===current)continue;
      current=best;
      available.splice(available.indexOf(info.board().cards[slot.id]),1);
    }
  }
  return current;
}
