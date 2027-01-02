import {affectsTeam,boardReachability} from './unit-score-board-search';
import {pinsBoardConnects} from './board-protection';
import {retainFundedBoardNodes} from './board-reset-retention';
import {createReferenceScoreContext,evaluateReferenceTeam,referenceBoardNodeValues,referenceBoardSongMatches,
  referenceBoardTargetMatches} from './reference-rating-math';

// Only orders challengers. A trade has to win the actual search objective,
// with both ends funded and scored together, before we change either Board.
const priorities={param:3,paramGroup:3,activeChance:100,activeFreq:90,activeEffect:32,songBonus:150};
function priority(node,owner,order){
  const count=node.kind==='songBonus'?1:order.filter(card=>referenceBoardTargetMatches(node,owner,card)).length;
  return count*node.value*(node.kind.endsWith('Permil')?24:priorities[node.kind]??1);
}

export function refineFundedConnects(data,options,current,order,roster,songs,active,used,improve,beforeConnect){
  // Share coverage calculations between physical copies, keeping Bloom and
  // availability separate. Occupied cards can only move as part of a trade.
  const profiles=new Map(),cards=new Map(),slots=[],offsets=new Map();
  for(const [id,entry] of Object.entries(roster)){
    const card=data.connects[id];
    if(!entry.owned||!card?.extent)continue;
    const power=card.levels[card.level2Bloom&&entry.bloom>=card.level2Bloom?1:0]?.permil;
    if(!(power>0))continue;
    const key=power+':'+card.extent.join('|');
    if(!profiles.has(key)){
      const profile={power,index:profiles.size,free:new Set()};
      profiles.set(key,profile);
      for(const [dx,dy] of card.extent){
        const offset=dx+','+dy;
        if(!offsets.has(offset))offsets.set(offset,[]);
        offsets.get(offset).push(profile);
      }
    }
    const profile=profiles.get(key);
    cards.set(id,profile);
    if(!used.has(id))profile.free.add(id);
  }
  if(!profiles.size)return current;
  const board=info=>current.plan.saves[info.owner]??info.original;
  const leader=current.leaderChar;
  for(const info of active){
    const {nodes,owner,dreamRank}=info;
    const state=boardReachability(nodes,board(info),dreamRank);
    const cells=[];
    for(const node of nodes){
      if(!state.active.has(node.id)||!node.kind)continue;
      if(!affectsTeam(node,owner,order,leader)&&
        !(node.songTrigger&&songs.some(song=>referenceBoardSongMatches(node.songTrigger,owner,{song,data}))))continue;
      cells.push({node,weight:priority(node,owner,order)});
    }
    for(const slot of nodes){
      if(!slot.socket||!state.active.has(slot.id))continue;
      let id=board(info).cards[slot.id];
      if(id&&(!cards.has(id)||info.original.cards[slot.id]&&pinsBoardConnects(options,owner)))continue;
      if(!cells.length&&!id)continue;
      const values=new Float64Array(profiles.size),hits=id?null:[];
      // A Board usually has only a handful of useful cells in range. Look
      // up the footprints hitting each once instead of scanning every card.
      for(const {node,weight} of cells){
        const covering=offsets.get((node.x-slot.x)+','+(node.y-slot.y));
        if(!covering)continue;
        for(const {index,power,free} of covering){
          values[index]+=weight*power;
          if(hits&&free.size)(hits[index]??=[]).push(node);
        }
      }
      // Preserve the independent fill as a baseline. Later slots may need a
      // card used here more than this one does, even if there are no spares.
      if(!id){
        let best=current;
        const prior=board(info),choices=new Map();
        for(const profile of profiles.values()){
          const hit=hits[profile.index];
          if(!hit)continue;
          const key=hit.map(n=>n.id).join(',')+(hit.some(n=>n.kind==='activeFreq')?'/'+profile.power:'');
          if(profile.power>(choices.get(key)?.power??0))choices.set(key,profile);
        }
        for(const {free} of choices.values()){
          const next={...prior,cards:{...prior.cards,[slot.id]:free.values().next().value}};
          best=improve(current,[{info,board:next}],best);
        }
        current=best;
        id=board(info).cards[slot.id];
        if(id)cards.get(id).free.delete(id);
        else if(!values.some(Boolean))continue;
      }
      slots.push({info,socket:slot.id,id,values,filled:!!hits,value:id?values[cards.get(id).index]:0});
    }
  }

  // Keep competing sources until a trade is actually accepted. If two
  // destinations need the same donor, the runner-up can use another card.
  // Only the best still-available challenge per socket needs a full replay.
  const proposals=[];
  const value=(slot,id)=>id?slot.values[cards.get(id).index]:0;
  for(const slot of slots){
    slot.spareValue=0;
    for(const profile of profiles.values()){
      if(!profile.free.size)continue;
      const worth=slot.values[profile.index];
      if(!slot.filled&&worth>slot.value)proposals.push({slot,gain:worth-slot.value,spare:profile});
      if(worth>slot.spareValue){
        slot.spareValue=worth;
        slot.spare=profile;
      }
    }
  }
  for(const slot of slots){
    for(const donor of slots){
      if(!donor.id||donor===slot)continue;
      const added=value(slot,donor.id)-slot.value;
      if(added<=0)continue;
      const swap=added+value(donor,slot.id)-donor.value;
      const backfill=added+donor.spareValue-donor.value;
      if(swap>0)proposals.push({slot,source:donor,gain:swap});
      if(backfill>0&&backfill>swap)proposals.push({slot,source:donor,gain:backfill,spare:donor.spare});
    }
  }
  const baseline=current,moved=new Set(),tried=new Set();
  for(const {slot,source,spare} of proposals.sort((a,b)=>b.gain-a.gain)){
    if(tried.has(slot)||moved.has(slot)||moved.has(source)||spare&&!spare.free.size)continue;
    tried.add(slot);
    const idle=spare?.free.values().next().value;
    const updates=new Map();
    const assign=({info,socket},id)=>{
      const prior=board(info);
      const update=updates.get(info)??{info,board:{...prior,cards:{...prior.cards}}};
      if(id)update.board.cards[socket]=id;
      else delete update.board.cards[socket];
      updates.set(info,update);
    };
    assign(slot,source?.id??idle);
    if(source)assign(source,idle??slot.id);
    const trial=improve(current,[...updates.values()],current);
    if(trial===current)continue;
    current=trial;
    moved.add(slot);
    if(source)moved.add(source);
    spare?.free.delete(idle);
  }
  if(current!==baseline)beforeConnect?.(baseline);
  return current;
}

// Treat a transfer chain as one edit. Yield lazily so that two chains
// sharing a Board see the latest accepted assignments on that Board.
export function* originalConnectGroups(plan,details,read){
  const slots=[],byCard=new Map();
  for(const {owner,connects} of plan.changes)for(const {socket} of connects){
    const info=details(owner);
    if(!info||info.locked)continue;
    const before=info.original.cards[socket],after=read(owner).cards[socket];
    if(before===after)continue;
    const slot={owner,info,socket,before,after};
    slots.push(slot);
    for(const id of [before,after])if(id){
      if(!byCard.has(id))byCard.set(id,[]);
      byCard.get(id).push(slot);
    }
  }
  const seen=new Set();
  for(const first of slots){
    if(seen.has(first))continue;
    const linked=new Set([first]),updates=new Map();
    for(const slot of linked){
      seen.add(slot);
      for(const id of [slot.before,slot.after])for(const other of byCard.get(id)??[])linked.add(other);
      const {owner,info,socket,before}=slot;
      if(!updates.has(owner)){
        const board=read(owner);
        updates.set(owner,{info,board:{...board,cards:{...board.cards}}});
      }
      const {cards}=updates.get(owner).board;
      if(before)cards[socket]=before;
      else delete cards[socket];
    }
    yield updates;
  }
}

// Put an otherwise unused card back only in its own still-open slot. Place it
// before the optimizer's assignments so their overlapping coverage wins.
export function restoreUnusedConnects(data,account,boards,accept){
  const used=new Set(Object.values(boards).flatMap(board=>Object.values(board.cards)));
  for(const [owner,board] of Object.entries(account.boards))if(!Object.hasOwn(boards,owner))
    for(const id of Object.values(board.cards))used.add(id);
  let result=boards;
  for(const [owner,original] of Object.entries(account.boards)){
    let board=result[owner];
    if(!board||board===original||!data.boards[owner])continue;
    let reachable;
    for(const [slot,id] of Object.entries(original.cards)){
      if(!id||board.cards[slot]||used.has(id)||!data.connects[id])continue;
      reachable??=boardReachability(data.boards[owner],board,account.dreamRank)?.active??new Set();
      if(!reachable.has(slot))continue;
      const next={...board,cards:{[slot]:id,...board.cards}};
      const candidate={...result,[owner]:next};
      if(!accept(candidate,owner,result))continue;
      used.add(id);
      result=candidate;
      board=next;
    }
  }
  return result;
}

// Native jobs can return either one Board plan or lineups with embedded
// plans. Reconcile at this boundary, before downstream chart/rating scoring.
export function retainReferenceConnects(data,payload,response){
  if(!payload.boardOpt||payload.boardOpt.ignoreExisting||!response.plan&&!response.results?.some(row=>row.plan))return response;
  const {account,options}=payload;
  const cardById=new Map(data.cards.map(card=>[card.id,card]));
  const reconcile=(plan,parent)=>{
    if(!plan?.saves||!plan.after?.order)return;
    const order=plan.after.order.map(id=>cardById.get(id));
    if(!order.every(Boolean))return;
    const leader=plan.after.leaderChar??plan.leaderChar;
    const owned={...account.owned};
    for(const pull of parent?.pulls??[]){
      const card=cardById.get(pull.id);
      if(card)owned[pull.id]={...owned[pull.id],owned:true,level:pull.level>0?pull.level:
        Math.min(payload.extras?.nextLevel>0?payload.extras.nextLevel:card.maxLevel,card.maxLevel),
        bloom:pull.bloom>=0?pull.bloom:payload.extras?.nextBloom??0};
    }
    const roster={...options.boardConnectEntries,...owned};
    const score=boards=>evaluateReferenceTeam(createReferenceScoreContext(data,owned,boards,plan.ranks??account.ranks,
      options,account.dreamRank),order,plan.after.outfitId,leader);
    const acceptScoredLayout=(candidate,previous)=>{
      // Only use this replay when it reproduces the native scenario.
      if(options.lbCharts?.length||parent?.candidateId||parent?.pulls?.length)return false;
      const before=score(previous),after=score(candidate);
      for(const key of ['score','maxScore']){
        if(!(Math.abs(before[key]-plan.after[key])<=0.01)||!(after[key]>=Math.max(before[key],plan.after[key])))return false;
      }
      Object.assign(plan.after,after);
      if(parent)Object.assign(parent,after);
      return true;
    };
    const restored=restoreUnusedConnects(data,account,plan.saves,(candidate,owner,previous)=>{
      const effects=boards=>referenceBoardNodeValues(owner,data,boards,roster,account.dreamRank);
      const old=effects(previous);
      const relevant=effects(candidate).some(({node,value},index)=>old[index].value!==value&&
        node.charTrigger!=='WORK'&&(node.charTrigger!=='SET_LIVE_LEADER'||leader===owner)&&
        (node.songTrigger||node.kind==='paramGroup'||node.kind.startsWith('leaderActive')||
          order.some(card=>referenceBoardTargetMatches(node,owner,card))));
      if(!relevant)return true;
      return acceptScoredLayout(candidate,previous);
    });
    if(restored!==plan.saves){
      plan.saves=restored;
      plan.changes=plan.changes.filter(change=>{
        change.connects=change.connects.filter(({socket})=>
          account.boards[change.owner]?.cards[socket]!==restored[change.owner]?.cards[socket]);
        return change.connects.length||change.buys.length||change.resets.length;
      });
    }
    if(!payload.boardOpt.litePlan&&plan.resetCount)
      Object.assign(plan,retainFundedBoardNodes(data,{...payload,account:{...account,owned}},plan,
        order.map(card=>card.characterId),leader,acceptScoredLayout));
  };
  reconcile(response.plan);
  for(const row of response.results??[])reconcile(row.plan,row);
  return response;
}
