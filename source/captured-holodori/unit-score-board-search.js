import {evaluateUnitScore,unitScoreContext} from './unit-score-search';
import {referenceBoardTargetMatches} from './reference-rating-math';
import {boardChanges} from './saved-boards';

const directions=[[1,0],[-1,0],[0,1],[0,-1]];
const statKinds=new Set(['param','performance','technique','sense','paramPermil','performancePermil',
  'techniquePermil','sensePermil','paramGroup']);
const skillKinds=new Set(['activeEffect','activeChance','activeFreq']);
const position=(x,y)=>x+','+y;
const sum=(rows,value)=>rows.reduce((total,row)=>total+value(row),0);
const boardGeometry=new WeakMap();

function samePurchases(ids,nodes){
  if(ids.length!==nodes.length)return false;
  for(let i=0;i<ids.length;i++)if(ids[i]!==nodes[i])return false;
  return true;
}

function geometryFor(nodes,dreamRank) {
  const previous=boardGeometry.get(nodes);
  if(previous&&previous.dreamRank===dreamRank)return previous;
  const visible=nodes.filter(node=>node.hide==null||node.hide<=dreamRank);
  const byId=new Map(visible.map(node=>[node.id,node]));
  const byPosition=new Map(visible.map(node=>[position(node.x,node.y),node]));
  const adjacency=new Map(visible.map(node=>[node,directions.map(([x,y])=>
    byPosition.get(position(node.x+x,node.y+y))).filter(Boolean)]));
  const geometry={dreamRank,byId,byPosition,root:byPosition.get('0,0'),neighbors:node=>adjacency.get(node),states:new WeakMap()};
  boardGeometry.set(nodes,geometry);
  return geometry;
}

function walkBoard({root,neighbors},purchased,dreamRank) {
  const unlocked=node=>purchased.has(node.id)||node.pts===0&&(node.lock==null||node.lock<=dreamRank);
  const active=new Set(),queue=[];
  if(root&&unlocked(root)){active.add(root.id);queue.push(root);}
  for(const node of queue)for(const next of neighbors(node)){
    if(!active.has(next.id)&&unlocked(next)){active.add(next.id);queue.push(next);}
  }
  return {active,queue};
}

export function boardState(nodes,save,dreamRank) {
  const geometry=geometryFor(nodes,dreamRank);
  // Reachability depends on purchases, not socket assignments. Some editors
  // reuse the array, so compare its contents before reusing a traversal.
  const previous=geometry.states.get(save.nodes);
  if(previous&&samePurchases(previous.ids,save.nodes))
    return previous.state;
  const purchased=new Set();
  let spent=0;
  for(const id of save.nodes){
    const node=geometry.byId.get(id);
    if(!node)return null;
    purchased.add(id);
    spent+=node.pts;
  }
  const state={...walkBoard(geometry,purchased,dreamRank),spent,neighbors:geometry.neighbors};
  geometry.states.set(save.nodes,{ids:save.nodes.slice(),state});
  return state;
}

export function boardReachability(nodes,save,dreamRank) {
  const state=boardState(nodes,save,dreamRank);
  return state?{active:state.active,spent:state.spent}:null;
}

// Find all cuts in one pass over the purchased graph. A DFS child is
// severed only when its subtree has no route above the removed node.
export function boardResetCuts(nodes,save,dreamRank){
  const geometry=geometryFor(nodes,dreamRank);
  // The scorer, donor search and final spending check revisit the same
  // purchases with different Connects. Cuts are read-only. Retain only two
  // layouts per topology and rank since a long branch has many descendants.
  const recent=geometry.recentCuts;
  if(recent&&samePurchases(recent.ids,save.nodes))return recent.cuts;
  const older=geometry.olderCuts;
  if(older&&samePurchases(older.ids,save.nodes)){
    geometry.olderCuts=recent;
    geometry.recentCuts=older;
    return older.cuts;
  }
  const {root,byId,neighbors}=geometry;
  const purchased=new Set(save.nodes);
  if(save.nodes.some(id=>!byId.has(id)))return null;
  const free=node=>node.pts===0&&(node.lock==null||node.lock<=dreamRank);
  const unlocked=node=>purchased.has(node.id)||free(node);
  const visited=new Map();
  function walk(node,parent){
    const enter=visited.size;
    const record={node,parent,enter,low:enter,ancestor:null};
    visited.set(node,record);
    for(const next of neighbors(node)){
      if(next===parent?.node||!unlocked(next))continue;
      const seen=visited.get(next);
      record.low=Math.min(record.low,seen?seen.enter:walk(next,record));
    }
    return record.low;
  }
  if(root&&unlocked(root))walk(root,null);
  const cuts=new Map(save.nodes.map(id=>[id,[]]));
  for(const record of visited.values()){
    const {parent,low}=record;
    if(!parent)continue;
    const separates=low>=parent.enter&&purchased.has(parent.node.id)&&!free(parent.node);
    record.ancestor=separates?parent:parent.ancestor;
  }
  // Emit only affected pairs, in saved order, including any nodes that
  // were unreachable before the reset. Free connectors cannot be cut.
  for(const id of save.nodes){
    const record=visited.get(byId.get(id));
    if(!record){
      for(const removed of cuts.values())removed.push(id);
      continue;
    }
    if(!free(record.node))cuts.get(id).push(id);
    for(let cut=record.ancestor;cut;cut=cut.ancestor)cuts.get(cut.node.id).push(id);
  }
  geometry.olderCuts=recent;
  geometry.recentCuts={ids:save.nodes.slice(),cuts};
  return cuts;
}

export function affectsTeam(node,owner,order,leader) {
  if(node.songTrigger||!statKinds.has(node.kind)&&!skillKinds.has(node.kind))return false;
  if(node.charTrigger==='WORK'||node.charTrigger==='SET_LIVE_LEADER'&&owner!==leader)return false;
  if(node.kind==='paramGroup')return order.some(card=>card.groupingIds.includes(node.targetGrouping));
  return order.some(card=>referenceBoardTargetMatches(node,owner,card));
}

export function boardPointsAtRank(ladder,rank) {
  return sum(ladder.slice(1,Math.max(1,rank)+1),value=>value);
}

// Return legal frontier paths without scoring them. The GPU planner and
// existing Unit Score planner share the same topology interpretation.
export function boardFrontierPaths(nodes,save,dreamRank,branches,maxDepth=3,canEnter){
  const state=boardState(nodes,save,dreamRank);
  if(!state)return null;
  const {queue:connected,active,spent,neighbors}=state;
  const paths=[],sockets=[],seen=new Set(active);
  function expand(node,previous){
    if(seen.has(node.id)||node.lock!=null&&node.lock>dreamRank||node.branch&&!branches.has(node.branch)||
      canEnter&&!canEnter(node))return;
    seen.add(node.id);
    const materials=previous?{...previous.materials}:{};
    for(const {id,qty} of node.items)materials[id]=(materials[id]??0)+qty;
    paths.push({path:previous?[...previous.path,node]:[node],points:(previous?.points??0)+node.pts,materials});
  }
  for(const node of connected){
    if(node.socket&&!save.cards[node.id])sockets.push(node);
    for(const next of neighbors(node))expand(next);
  }
  for(const move of paths){
    if(move.path.length<maxDepth)for(const next of neighbors(move.path.at(-1)))expand(next,move);
  }
  return {paths,sockets,active,spent};
}

function pathCosts(path) {
  const materials={};
  for(const node of path)for(const item of node.items)materials[item.id]=(materials[item.id]??0)+item.qty;
  return {points:sum(path,node=>node.pts),materials};
}

// A trial changes at most a few immutable Boards. Reuse the decoded effects
// only within this formation, where rank and all Connect strengths are fixed.
export function boardTrialData(data){
  const cache=new WeakMap();
  const boardOwners=Object.keys(data.boards);
  const boardOwnerIndices=new Map(boardOwners.map((id,index)=>[id,index]));
  return {...data,boardOwners,boardOwnerIndices,boardEffects(owner,save,roster,rank,read){
    const previous=save&&cache.get(save);
    if(previous?.owner===owner)return previous.effects;
    const effects=[read('always'),read('leader'),read('song')];
    if(save)cache.set(save,{owner,effects});
    return effects;
  }};
}

export function improveUnitScoreBoards(data,payload,team) {
  const {account,boardOpt}=payload;
  if(!boardOpt)return team;
  const order=team.order.map(id=>data.cards.find(card=>card.id===id));
  if(order.some(card=>!card))return team;
  const ranks={...account.ranks};
  if(boardOpt.allInvited)for(const id of Object.keys(data.boards))ranks[id]??=1;
  if(boardOpt.maxBoardPoints)for(const id of Object.keys(ranks))ranks[id]=data.boardPointLadder.length-1;
  const allowed=new Set(boardOpt.branches);
  const owners=Object.keys(ranks).filter(id=>data.boards[id]).map(owner=>({
    owner,budget:boardPointsAtRank(data.boardPointLadder,ranks[owner]),
    sockets:new WeakMap(),
  }));
  let saves=boardOpt.ignoreExisting?{}:account.boards;
  let current=team;
  const starting=saves,bought={},empty={nodes:[],cards:{}};
  const local=boardTrialData(data);
  let base=unitScoreContext(local,payload,saves,ranks);
  const connectRoster={...payload.options.boardConnectEntries,...account.owned};
  const ownedConnects=[],patterns=new Map();
  for(const [cardId,entry] of Object.entries(connectRoster)){
    const card=data.connects[cardId];
    if(!entry?.owned||!card)continue;
    const strength=card.levels[card.level2Bloom&&entry.bloom>=card.level2Bloom?1:0]?.permil;
    if(!strength)continue;
    const key=strength+':'+card.extent.join('|');
    if(!patterns.has(key))patterns.set(key,{strength,offsets:card.extent.map(([x,y])=>position(x,y))});
    ownedConnects.push({cardId,pattern:patterns.get(key)});
  }
  // Coverage only changes on a node purchase. Keep every physical card in
  // roster order and recheck where it is placed after every successful move.
  function coverage({owner,sockets},{active,queue},node){
    let slots=sockets.get(active);
    if(!slots)sockets.set(active,slots=new Map());
    if(slots.has(node))return slots.get(node);
    const cells=new Map(),weights=new Map(),moves=[];
    for(const other of queue)if(affectsTeam(other,owner,order,team.leaderChar))
      cells.set(position(other.x-node.x,other.y-node.y),other);
    if(cells.size){
      for(const pattern of patterns.values()){
        const affected=pattern.offsets.map(key=>cells.get(key)).filter(Boolean);
        if(!affected.length)continue;
        const key=pattern.strength+':'+affected.map(other=>other.id).sort().join(',');
        const value=pattern.strength*sum(affected,other=>other.value*(skillKinds.has(other.kind)?8:1))/1000;
        weights.set(pattern,{key,value});
      }
      for(const {cardId,pattern} of ownedConnects){
        const effect=weights.get(pattern);
        if(effect)moves.push({cardId,...effect});
      }
    }
    slots.set(node,moves);
    return moves;
  }
  function affordable(materials) {
    return boardOpt.infiniteMaterials||Object.entries(materials).every(([id,cost])=>
      (bought[id]??0)+cost<=(boardOpt.materials[id]??0));
  }

  // A bounded greedy search evaluates legal moves with the exact Unit Score
  // formula. Short paths can cross a neutral node to reach a useful effect.
  for(let step=0;step<10;step++){
    const candidates=[];
    const placed=new Map(Object.entries(saves).flatMap(([owner,board])=>
      Object.entries(board.cards).map(([socket,id])=>[id,{owner,socket}])));
    for(const info of owners){
      const {owner,budget}=info;
      const save=saves[owner]??empty;
      const graph=boardState(data.boards[owner],save,account.dreamRank);
      if(!graph)continue;
      const {spent}=graph;
      const frontier=[],visited=new Set(graph.active);
      for(const node of graph.queue){
        if(node.socket){
          const seen=new Set();
          for(const {cardId,key,value} of coverage(info,graph,node)){
            if(cardId===save.cards[node.id])continue;
            const prior=placed.get(cardId);
            if(prior&&!Object.hasOwn(ranks,prior.owner))continue;
            if(!prior&&seen.has(key))continue;
            if(!prior)seen.add(key);
            candidates.push({owner,save,path:[],materials:{},socket:node.id,cardId,prior,value});
          }
        }
        for(const next of graph.neighbors(node))if(!visited.has(next.id))frontier.push([next]);
      }
      for(const path of frontier){
        const node=path.at(-1);
        if(visited.has(node.id)||node.lock!=null&&node.lock>account.dreamRank||
          node.branch&&!allowed.has(node.branch))continue;
        const costs=pathCosts(path);
        if(spent+costs.points>budget||!affordable(costs.materials))continue;
        visited.add(node.id);
        if(affectsTeam(node,owner,order,team.leaderChar)){
          const priority=sum(path,item=>affectsTeam(item,owner,order,team.leaderChar)
            ? item.value*(skillKinds.has(item.kind)?8:item.kind.endsWith('Permil')?12:1):0);
          const value=priority/(1+costs.points+sum(Object.values(costs.materials),amount=>amount)/20);
          candidates.push({owner,save,path,materials:costs.materials,value});
        }
        if(path.length<3)for(const next of graph.neighbors(node))if(!visited.has(next.id))frontier.push([...path,next]);
      }
    }
    candidates.sort((a,b)=>b.value-a.value||Number(!!a.prior)-Number(!!b.prior));
    let best;
    for(const move of candidates.slice(0,32)){
      const next={nodes:move.socket?move.save.nodes:[...move.save.nodes,...move.path.filter(node=>node.pts>0).map(node=>node.id)],
        cards:move.socket?{...move.save.cards,[move.socket]:move.cardId}:move.save.cards};
      const boards={...saves,[move.owner]:next};
      if(move.prior){
        const {owner,socket}=move.prior,source=boards[owner];
        const cards={...source.cards},displaced=move.save.cards[move.socket];
        if(displaced)cards[socket]=displaced;
        else delete cards[socket];
        boards[owner]={...source,cards};
      }
      // A Connect swap can change two Boards, so compare the full set of
      // save identities against the previous winner in that case.
      const context=unitScoreContext(local,payload,boards,ranks,base,move.prior?undefined:move.owner);
      const result=evaluateUnitScore(context,order,team.outfitId,team.leaderChar);
      if(result.displayUnitScore>(best?.result.displayUnitScore??current.displayUnitScore))best={move,boards,result,context};
    }
    if(!best)break;
    const {move,boards,result}=best;
    saves=boards;
    base=best.context;
    current=result;
    for(const [id,amount] of Object.entries(move.materials))bought[id]=(bought[id]??0)+amount;
  }
  if(current===team)return team;
  const changes=Object.entries(saves).flatMap(([owner,board])=>{
    if(board===starting[owner])return [];
    const edits=boardChanges(starting[owner],board);
    return edits.length?[{owner,buys:edits.filter(e=>e.kind==='buy').map(e=>e.id),resets:[],
      connects:edits.filter(e=>e.kind==='connect').map(e=>({socket:e.id,cardId:e.card??null})),
      ptsBudget:boardPointsAtRank(data.boardPointLadder,ranks[owner]),
      ptsSpent:boardReachability(data.boards[owner],board,account.dreamRank).spent}]:[];
  });
  return {...current,plan:{changes,resetCount:0,bought,refunded:{},saves,ranks,
    ignoredExisting:boardOpt.ignoreExisting,before:team,after:current,leaderChar:team.leaderChar,outfitId:team.outfitId}};
}
