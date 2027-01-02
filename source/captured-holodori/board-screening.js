import {affectsTeam,boardFrontierPaths,boardPointsAtRank,boardReachability} from './unit-score-board-search';
import {boardPlanningBaseline,boardProtection,pinsBoardConnects} from './board-protection';
import {eligibleTeamOutfits,isTeamCardEligible} from './team-card-pool';
import {compareSongResults} from './optimizer-score-order';
import {unitScoreContext,evaluateUnitScore} from './unit-score-search';
import {updateReferenceCardEntry} from './reference-rating-math';

const neighborKey=row=>JSON.stringify([row.leaderChar,row.outfitId,row.order.slice().sort()]);

// A substitution can turn on an outfit that was weak for the original
// lineup. Test both moves together, without carrying over its Board spend.
export function chartNeighbors(data,payload,seed,existing=[]){
  const {options,account}=payload;
  const {order,leaderChar}=seed;
  const locked=new Set(options.focusCardIds);
  const pool=data.cards.filter(card=>account.owned[card.id]?.owned&&isTeamCardEligible(card,options));
  const members=new Map(pool.map(c=>[c.id,c.characterId]));
  if(order.some(id=>!members.has(id))||locked.size===5)return [];
  const outfits=eligibleTeamOutfits(data,payload,leaderChar);
  const known=new Set(existing.map(neighborKey));
  const trials=[];
  for(const [slot,id] of order.entries()){
    if(locked.has(id))continue;
    const occupied=new Set(order.filter(other=>other!==id).map(other=>members.get(other)));
    for(const card of pool){
      if(card.id===id||occupied.has(card.characterId)||options.leaderNoOverlap&&card.characterId===leaderChar)continue;
      const team=order.slice();
      team[slot]=card.id;
      // Five rotations of each already-funded team can crowd new teams out
      // of the GPU shortlist before the final distinct-team check.
      const eligible=known.size?outfits.filter(([outfitId])=>!known.has(neighborKey({order:team,leaderChar,outfitId}))):outfits;
      if(!eligible.length)continue;
      for(let i=0;i<team.length;i++){
        const rotated=team.slice(i).concat(team.slice(0,i));
        for(const [outfitId] of eligible)trials.push({order:rotated,leaderChar,outfitId});
      }
    }
  }
  return trials;
}

export function distinctChartNeighbors(ranked,existing,options,limit=2){
  const seen=new Set(existing.map(neighborKey)),picks=[];
  for(const row of ranked.slice().sort((a,b)=>compareSongResults(a,b,options))){
    const id=neighborKey(row);
    if(seen.has(id))continue;
    seen.add(id);
    picks.push({order:row.order,outfitId:row.outfitId,leaderChar:row.leaderChar});
    if(picks.length===limit)break;
  }
  return picks;
}

// Optimistic for screening only. Every selected formation is rescored on
// current progress before it competes for a real, shared-inventory plan.
export function projectedActiveBoards(data,payload,context,cards){
  const {account,boardOpt}=payload;
  if(!boardOpt?.branches?.includes('blue'))return null;
  const board=new Map(context.board);
  const startingBoards=boardPlanningBaseline(account.boards,boardOpt);
  const branches=new Set(boardOpt.branches);
  for(const owner of new Set(cards.map(card=>card.characterId))){
    const protection=boardProtection(boardOpt,owner);
    if(protection==='locked')continue;
    const nodes=data.boards[owner];
    const rank=boardOpt.maxBoardPoints?data.boardPointLadder.length-1:account.ranks[owner]??(boardOpt.allInvited?1:0);
    if(!rank||!nodes)continue;
    let save=startingBoards[owner]??{nodes:[],cards:{}};
    const budget=boardPointsAtRank(data.boardPointLadder,rank);
    const stats={};
    const awarded=new Set(save.nodes);
    const base=board.get(owner);
    if(!base)continue;
    const skillValue=node=>node.kind==='activeChance'?node.value:
      node.kind==='activeFreq'?0.6*node.value:0;
    const parameterValue=node=>node.kind==='param'?node.value*3/30:
      ['performance','technique','sense'].includes(node.kind)?node.value/30:
      node.kind?.endsWith('Permil')?node.value/3:0;
    // Blue Board opportunities are a separate screening lens. New socket
    // locations can amplify connected blue nodes, and the Board planner
    // will choose the actual Connect cards and validate all spending.
    for(;;){
      const frontier=boardFrontierPaths(nodes,save,account.dreamRank,branches,8);
      if(!frontier)break;
      let best;
      for(const move of frontier.paths){
        if(!move.points||move.points+frontier.spent>budget||move.path.some(node=>node.branch&&node.branch!=='blue'))continue;
        const gain=move.path.reduce((sum,node)=>sum+skillValue(node)+parameterValue(node),0)/(1+move.points);
        if(gain>(best?.gain??0))best={move,gain};
      }
      if(!best)break;
      const {move}=best;
      save={...save,nodes:[...save.nodes,...move.path.filter(node=>node.pts).map(node=>node.id)]};
    }
    const sockets=nodes.filter(node=>node.socket&&(node.pts===0||save.nodes.includes(node.id)));
    for(const node of nodes){
      if(awarded.has(node.id)||!save.nodes.includes(node.id)||(!skillValue(node)&&!parameterValue(node)))continue;
      const hasConnectReach=sockets.some(socket=>Math.abs(socket.x-node.x)+Math.abs(socket.y-node.y)<=3);
      const value=node.value*(hasConnectReach?2.25:1);
      stats[node.kind]=(stats[node.kind]??0)+value;
    }
    if(Object.keys(stats).length){
      const projected={...base};
      for(const [kind,gain] of Object.entries(stats))projected[kind]=(projected[kind]??0)+gain;
      board.set(owner,projected);
    }
  }
  return {...context,board};
}

// A reward can improve a socket without ever entering the five-card lineup.
// Probe its footprint on the funded team. These weights only choose a few
// challengers. Reassignment, trade costs and final scores use full planning.
export function connectChallengers(data,payload,team,order,rewards){
  const {account,options,boardOpt}=payload;
  const boards=team.plan?.saves;
  if(!boards||!data.connects)return [];
  const roster={...options.boardConnectEntries,...account.owned};
  const effect=(shape,bloom)=>shape?.levels?.[shape.level2Bloom&&bloom>=shape.level2Bloom?1:0]?.permil??0;
  const candidates=rewards.flatMap(row=>{
    const shape=data.connects[row.id],power=effect(shape,row.bloom);
    const gain=power-(row.isNew?0:effect(shape,row.previousBloom));
    return gain>0?[{id:row.id,shape,power,gain}]:[];
  });
  if(!candidates.length)return [];
  const best=new Map();
  for(const [owner,board] of Object.entries(boards)){
    if(!board.nodes.length)continue;
    const nodes=data.boards[owner];
    const reachable=nodes&&boardReachability(nodes,board,account.dreamRank);
    if(!reachable)continue;
    const active=nodes.filter(n=>reachable.active.has(n.id));
    const cells=new Set(active.filter(n=>affectsTeam(n,owner,order,team.leaderChar)).map(n=>n.x+','+n.y));
    if(!cells.size)continue;
    for(const slot of active){
      if(!slot.socket)continue;
      const old=board.cards[slot.id];
      const fixed=boardProtection(boardOpt,owner)==='locked'||pinsBoardConnects(boardOpt,owner)&&account.boards[owner]?.cards[slot.id];
      const hits=shape=>shape?.extent?.reduce((sum,[x,y])=>sum+Number(cells.has((slot.x+x)+','+(slot.y+y))),0)??0;
      const incumbent=data.connects[old];
      const value=hits(incumbent)*effect(incumbent,roster[old]?.bloom);
      for(const {id,shape,power,gain} of candidates){
        if(fixed&&id!==old)continue;
        const score=id===old?hits(shape)*gain:hits(shape)*power-value;
        if(score>(best.get(id)??0))best.set(id,score);
      }
    }
  }
  return [...best.keys()].sort((a,b)=>best.get(b)-best.get(a));
}

// Current Boards favor the five members already built. Test single swaps
// against the optimized baseline, giving benched members the same blue-path
// forecast used in team search. These estimates only select additional trials.
export function priorityChallengers(data,payload,teams,rewards){
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const locked=new Set(payload.options.focusCardIds);
  const candidates=rewards.map(row=>cards.get(row.id));
  const best=new Map();
  let connects;
  for(const team of teams.slice(0,5)){
    const order=team.cardIds.map(id=>cards.get(id));
    if(order.length!==5||order.some(card=>!card))continue;
    const {leaderChar,outfitId}=team;
    connects??=connectChallengers(data,payload,team,order,rewards);
    const starting=team.plan?.saves??payload.account.boards;
    const query={...payload,account:{...payload.account,boards:starting},
      boardOpt:{...payload.boardOpt,ignoreExisting:false}};
    const base=unitScoreContext(data,query,starting,team.plan?.ranks);
    const projected=projectedActiveBoards(data,query,base,candidates)??base;
    const score=(context,order)=>evaluateUnitScore(context,order,outfitId,leaderChar).displayUnitScore;
    const current=score(projected,order);
    for(const row of rewards){
      const card=cards.get(row.id);
      const slot=order.findIndex(other=>other.characterId===card.characterId);
      const context={...projected,entry:new Map(projected.entry),stats:new Map(projected.stats)};
      updateReferenceCardEntry(context,card,{level:row.level,bloom:row.bloom});
      for(const [i,other] of order.entries()){
        if(slot>=0&&i!==slot||other.id!==card.id&&locked.has(other.id))continue;
        const trial=order.slice();
        trial[i]=card;
        const gain=score(context,trial)-current;
        if(gain>(best.get(row.id)??0))best.set(row.id,gain);
      }
    }
  }
  const swaps=[...best.keys()].sort((a,b)=>best.get(b)-best.get(a));
  return [...new Set([...swaps.slice(0,2),...(connects??[]).slice(0,2),...swaps,...(connects??[])])];
}
