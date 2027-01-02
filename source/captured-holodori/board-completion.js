import {boardPlanningBaseline,boardProtection} from './board-protection';
import {affectsTeam,boardState,boardPointsAtRank,boardReachability} from './unit-score-board-search';
import {referenceBoardNodeValues,referenceBoardSongMatches,referenceBoardTargetMatches,referenceSongBonus} from './reference-rating-math';
import {boardBonusTarget} from './gpu-board-bonus-targets';
import {fund} from './board-refinement-budget';

const empty={nodes:[],cards:{}};

// Use the same eligibility rules for funding a path and for removing dead
// ends after the final lineup, leader or contributing charts have changed.
function applies(node,owner,order,leader,matching){
  if(!node.songTrigger)return affectsTeam(node,owner,order,leader);
  if(!matching(owner,node.songTrigger).length)return false;
  return node.kind==='songBonus'?node.charTrigger!=='SET_LIVE_LEADER'||owner===leader:
    affectsTeam({...node,songTrigger:null},owner,order,leader);
}

// A shorter path may cost more Board Points, cubes or hexas. At each junction
// keep the routes that can afford different continuations. Nonnegative costs
// mean that a cycle can never improve on a route already at the same node.
export function affordableBoardPaths(graph,dreamRank,branches,room,available,restored){
  const routes=new Map(),queue=[],noCost={};
  function noMore(a,b){
    if(a.points>b.points)return false;
    if(a.cost!==b.cost)for(const id in a.cost)if(a.cost[id]>(b.cost[id]??0))return false;
    return true;
  }
  function extend(node,previous){
    if(graph.active.has(node.id)||node===previous?.previous?.node||
      node.lock!=null&&node.lock>dreamRank||node.branch&&!branches.has(node.branch))return;
    const points=(previous?.points??0)+node.pts;
    if(points>room)return;
    const choices=routes.get(node);
    let cost=previous?.cost??noCost;
    if(available&&node.items.length&&!restored?.has(node.id)){
      cost={...cost};
      for(const {id,qty} of node.items){
        const total=(cost[id]??0)+qty;
        if(total>available(id))return;
        cost[id]=total;
      }
    }
    const route={node,previous,points,cost,stale:false};
    if(choices){
      for(const old of choices)if(noMore(old,route))return;
      for(let i=choices.length-1;i>=0;i--)if(noMore(route,choices[i])){
        choices[i].stale=true;
        choices.splice(i,1);
      }
      choices.push(route);
    }else routes.set(node,[route]);
    queue.push(route);
  }
  for(const node of graph.queue)for(const next of graph.neighbors(node))extend(next,null);
  for(const route of queue)if(!route.stale)
    for(const next of graph.neighbors(route.node))extend(next,route);
  return routes;
}

// Finish the funded layout, independently of the trial limits on expensive
// trades. Only additions (including cancelling a reset) are allowed here.
// Frequency is deliberately left to timed trials: moving a window earlier
// can reduce the score. Non-scoring prerequisites are priced with their path.
export function completeBoardPlan(data,payload,plan,order,leader,roster,songs,context,requireSpare=false){
  const {boardOpt:opt,account:{dreamRank,boards}}=payload;
  if(opt.objective==='unitScore'||context.options.scoringMode==='unit')songs=[];
  const baseline=boardPlanningBaseline(boards,opt);
  const branches=new Set(opt.branches),stock={};
  const available=id=>stock[id]??=(opt.materials[id]??0)+(plan.refunded[id]??0)-(plan.bought[id]??0);
  const groupCap=data.boardLimits?.paramGroup??Infinity,songCap=data.boardLimits?.songBonus??Infinity;
  const groups=order.map(card=>card.groupingIds.reduce((n,id)=>n+(context.globalBoard.group[id]??0),0));
  const totals=songs.map(()=>0),matches=new Map();
  function matching(owner,trigger){
    const key=owner+JSON.stringify(trigger);
    if(!matches.has(key)){
      const indices=[];
      songs.forEach((song,i)=>{if(referenceBoardSongMatches(trigger,owner,{song,data}))indices.push(i);});
      matches.set(key,indices);
    }
    return matches.get(key);
  }
  const songValue=e=>context.options.pc?e.value:10*(e.mobileSongPercent??Math.fround(e.value/10));
  if(songs.length)for(const e of context.allSongEffects){
    if(e.kind!=='songBonus'||e.charTrigger==='SET_LIVE_LEADER'&&e.owner!==leader)continue;
    for(const i of matching(e.owner,e.trigger))totals[i]+=songValue(e);
  }

  const candidates=[];
  for(const [owner,rank] of Object.entries(plan.ranks)){
    const nodes=data.boards[owner];
    if(!nodes||!Number.isInteger(rank)||boardProtection(opt,owner)==='locked')continue;
    const original=baseline[owner]??empty,board=plan.saves[owner]??original;
    const budget=boardPointsAtRank(data.boardPointLadder,rank);
    const graph=boardState(nodes,board,dreamRank);
    if(!graph||graph.spent>=budget)continue;
    const room=budget-graph.spent;
    const routes=affordableBoardPaths(graph,dreamRank,branches,requireSpare?Infinity:room,
      opt.infiniteMaterials?null:available,opt.noRefund?new Set(original.nodes):null);
    const useful=node=>node.kind!=='activeFreq'&&node.kind!=='activeChance'&&applies(node,owner,order,leader,matching);
    const targets=new Set(),reachable=requireSpare?new Set():null;
    let required=0;
    for(const [node,choices] of routes){
      const wanted=useful(node);
      if(wanted&&choices.some(c=>c.points<=room))targets.add(node);
      if(requireSpare&&(wanted||node.socket||affectsTeam(node,owner,order,leader)||
        boardBonusTarget(node,opt.keep?.targets??{}))){
        for(let step=choices[0];step&&!reachable.has(step.node);step=step.previous){
          reachable.add(step.node);
          required+=step.node.pts;
        }
        if(required>room)break;
      }
    }
    if(!targets.size||required>room)continue;
    const info={owner,original,nodes,budget,dreamRank};
    const state={info,board,room,neighbors:graph.neighbors,added:new Set(),effects:new Map()};
    // A newly reached node can already be in the footprint of an occupied slot.
    const effects=Object.keys(board.cards).length?referenceBoardNodeValues(owner,data,{
      [owner]:{cards:board.cards,nodes:board.nodes.concat(Array.from(routes.keys(),n=>n.id))}
    },roster,dreamRank):Array.from(targets,node=>({node,value:node.value}));
    for(const effect of effects){
      const {node,value}=effect;
      if(!targets.has(node))continue;
      if(node.kind==='paramGroup'){
        const indices=order.flatMap((c,i)=>c.groupingIds.includes(node.targetGrouping)?[i]:[]);
        state.effects.set(node,{pool:groups,indices,cap:groupCap,value,multiplier:3});
      }else if(node.kind==='songBonus'){
        state.effects.set(node,{pool:totals,indices:matching(owner,node.songTrigger),cap:songCap,
          value:songValue(effect),multiplier:1/songs.length});
      }else{
        const count=order.filter(card=>referenceBoardTargetMatches(node,owner,card)).length;
        const weight=node.songTrigger?matching(owner,node.songTrigger).length/songs.length:1;
        state.effects.set(node,{gain:value*count*weight*(node.kind.startsWith('param')?3:1)});
      }
    }
    for(const node of targets){
      if(!gain(state.effects.get(node)))continue;
      for(const route of routes.get(node)){
        if(route.points>room)continue;
        let value=0,length=0;
        for(let step=route;step;step=step.previous){
          length++;
          value+=gain(state.effects.get(step.node));
        }
        candidates.push({state,route,length,priority:value/Math.max(1,route.points)});
      }
    }
  }

  function gain(effect){
    if(!effect)return 0;
    if(effect.gain!=null)return effect.gain;
    const {pool,indices,cap,value,multiplier}=effect;
    return multiplier*indices.reduce((sum,i)=>sum+Math.min(value,Math.max(0,cap-pool[i])),0);
  }
  const changes=new Set();
  candidates.sort((a,b)=>b.priority-a.priority||a.length-b.length);
  for(const {state,route} of candidates){
    const {added,effects,info}=state,end=route.node;
    if(added.has(end)||!gain(effects.get(end)))continue;
    // Earlier purchases may now touch the route. Price only the suffix
    // from that junction, even if the new link came from a different path.
    const extra=[];
    let points=0;
    for(let step=route;step;step=step.previous){
      const node=step.node;
      if(node.pts){extra.push(node);points+=node.pts;}
      if(step.previous&&added.size&&state.neighbors(node).some(other=>added.has(other)))break;
    }
    if(!points||points>state.room)continue;
    if(!opt.infiniteMaterials){
      const cost={};
      for(const node of extra){
        if(opt.noRefund&&info.original.nodes.includes(node.id))continue;
        for(const {id,qty} of node.items)cost[id]=(cost[id]??0)+qty;
      }
      if(Object.keys(cost).some(id=>cost[id]>available(id)))continue;
      for(const id in cost)stock[id]-=cost[id];
    }
    for(const node of extra.reverse()){
      added.add(node);
      const effect=effects.get(node);
      if(effect?.pool)for(const i of effect.indices)effect.pool[i]+=effect.value;
    }
    state.room-=points;
    changes.add(state);
  }
  if(!changes.size)return plan;
  const updates=new Map();
  for(const {info,board,added} of changes)if(added.size){
    info.byId=new Map(info.nodes.map(n=>[n.id,n]));
    updates.set(info.owner,{info,board:{...board,nodes:board.nodes.concat([...added].map(n=>n.id))}});
  }
  return updates.size&&fund(plan,updates,opt)||plan;
}

// Once other Boards and Connects are settled a cap can be reached in more
// than one way. Remove only new purchases, testing each against the remaining
// contributors. A whole branch may include required non-scoring links.
export function trimBoardPurchases(data,payload,plan,order,leader,roster,songs,context){
  const {boardOpt:opt,account:{dreamRank,boards}}=payload;
  if(opt.objective==='unitScore'||context.options.scoringMode==='unit')songs=[];
  const baseline=boardPlanningBaseline(boards,opt),keep=opt.keep?.targets??{};
  const groupCap=data.boardLimits?.paramGroup??Infinity;
  const groups=order.map(card=>card.groupingIds.reduce((n,id)=>n+(context.globalBoard.group[id]??0),0));
  const updates=new Map(),removed=new Set(),bySong=new Map();
  const conditions=new Map();
  function matching(owner,trigger){
    const key=owner+JSON.stringify(trigger);
    if(!conditions.has(key))conditions.set(key,songs.filter(song=>referenceBoardSongMatches(trigger,owner,{song,data})));
    return conditions.get(key);
  }
  function needed({node,value,state,group,source}){
    if(group)return order.some((card,i)=>card.groupingIds.includes(node.targetGrouping)&&groups[i]-value<groupCap);
    if(!source)return false;
    for(const song of matching(state.owner,node.songTrigger)){
      if(!bySong.has(song))bySong.set(song,context.allSongEffects.filter(e=>e.kind==='songBonus'&&
        referenceBoardSongMatches(e.trigger,e.owner,{song,data})));
      const list=bySong.get(song).filter(e=>!removed.has(e));
      if(referenceSongBonus(context,list,leader)!==referenceSongBonus(context,list.filter(e=>e!==source),leader))
        return true;
    }
    return false;
  }

  const links=[],capped=[];
  for(const {owner,buys} of plan.changes){
    if(!buys.length||boardProtection(opt,owner)==='locked')continue;
    const nodes=data.boards[owner],board=plan.saves[owner],rank=plan.ranks[owner];
    if(!nodes||!board||!Number.isInteger(rank))continue;
    const paid=new Set(buys),state={owner,nodes,board,rank};
    function consider(node,value,group,source){
      let hexas=0,cubes=0;
      for(const {id,qty} of node.items){
        if(data.boardItems?.[id]?.kind==='hexa')hexas+=qty;
        else cubes+=qty;
      }
      (group||source?capped:links).push({node,value,group,source,state,hexas,cubes});
    }
    // Sockets have no scoring effect of their own and are absent from the
    // decoded effects below. An empty terminal slot can pin an entire path.
    // Only consider new slots. The reachability check keeps any needed bridge.
    for(const node of nodes){
      if(node.socket&&!node.kind&&paid.has(node.id)&&!Object.hasOwn(board.cards,node.id))
        consider(node);
    }
    const songsForOwner=context.perOwnerSongs?.get(owner)??context.allSongEffects.filter(e=>e.owner===owner);
    for(const {node,value} of referenceBoardNodeValues(owner,data,plan.saves,roster,dreamRank)){
      // Keep-only bonuses preserve existing unlocks, never justify new ones.
      if(!paid.has(node.id)||boardBonusTarget(node,keep))continue;
      if(!applies(node,owner,order,leader,matching))consider(node);
      else if(node.kind==='paramGroup')consider(node,value,true);
      else if(node.kind==='songBonus'){
        const source=songsForOwner.find(e=>e.nodeId===node.id);
        if(source)consider(node,value,false,source);
      }
    }
  }
  function prune(pending){
    pending.sort((a,b)=>b.hexas-a.hexas||b.cubes-a.cubes||b.node.pts-a.node.pts);
    while(pending.length){
      const blocked=[];
      let changed=false;
      for(const effect of pending){
        if(needed(effect))continue;
        const {node,source,value,group,state}=effect;
        const {owner,nodes,board,rank}=state;
        const trial={...board,nodes:board.nodes.filter(id=>id!==node.id)};
        const reach=boardReachability(nodes,trial,dreamRank);
        if(!reach||!trial.nodes.every(id=>reach.active.has(id))||
          !Object.keys(board.cards).every(id=>reach.active.has(id))){
          blocked.push(effect);
          continue;
        }
        if(group)order.forEach((card,i)=>{
          if(card.groupingIds.includes(node.targetGrouping))groups[i]-=value;
        });
        if(source)removed.add(source);
        state.board=trial;
        changed=true;
        if(!updates.has(owner))updates.set(owner,{info:{nodes,original:baseline[owner]??empty,
          budget:boardPointsAtRank(data.boardPointLadder,rank),dreamRank,byId:new Map(nodes.map(n=>[n.id,n]))}});
        updates.get(owner).board=trial;
      }
      pending=blocked;
      if(!changed)break;
    }
    return pending;
  }
  // Clear dead ends first so an unused slot cannot force a costlier choice
  // at a shared cap. Revisit prerequisites as their last child disappears.
  const blocked=prune(links);
  if(capped.length)prune(capped.concat(blocked));
  return updates.size&&fund(plan,updates,opt)||plan;
}
