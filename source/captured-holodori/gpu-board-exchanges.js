import {boardFrontierPaths,boardResetCuts} from './unit-score-board-search';

import {compareObjectives} from './optimizer-score-order';

const sumCost=(a,b)=>a.map((value,index)=>value+b[index]);
const compare=(a,b)=>compareObjectives(b,a);
const amount=(materials,values)=>materials.map(id=>values[id]??0);

// Keep signed changes in the plan. Only the remaining allowance goes to
// WebGPU, where a negative reset sentinel cannot be represented.
export function remainingBoardResets(limit,used){
  return limit==null||limit<0?0xffffffff:Math.min(0xffffffff,Math.max(0,limit-used));
}

// A Board can offer dozens of overlapping cuts. Keep the preferred
// low-loss sources if they can pay the bill. If none can, continue down
// the list to a usable refund instead of treating the path as impossible.
export function tradeDonors(byMaterial,blocked,receiver,remaining,expand=false){
  const possible=byMaterial.get(blocked[0].id)??[];
  const groups=[],seeds=[],owners=new Set();
  let best;
  for(const [index,row] of possible.entries()){
    if(index>=16&&groups.length)break;
    const {donor,loss}=row;
    if(donor.owner===receiver||donor.resetCost>remaining)continue;
    if(blocked.every(({id,shortfall})=>(donor.refund[id]??0)>=shortfall)){
      if(groups.length<16)groups.push({donors:[donor],loss});
      if(!best||loss<best.loss||loss===best.loss&&donor.resetCost<best.donor.resetCost)best=row;
    }else if(seeds.length<3||seeds.length<6&&!owners.has(donor.owner)){
      owners.add(donor.owner);
      seeds.push(row);
    }
  }
  if(best&&!groups.some(g=>g.donors[0]===best.donor))groups.push({donors:[best.donor],loss:best.loss});
  for(const [index,seed] of seeds.entries()){
    // Retain the inexpensive search route as an incumbent. Widen to
    // distinct sources during refinement, or when the first routes fail.
    if(index>=3&&groups.length&&!expand)break;
    const donors=[seed.donor],used=new Set([receiver,seed.donor.owner]);
    const refund={...seed.donor.refund};
    let loss=seed.loss,left=remaining-seed.donor.resetCost;
    for(;;){
      const missing=blocked.find(({id,shortfall})=>(refund[id]??0)<shortfall);
      if(!missing){
        if(!groups.some(g=>g.donors.length===donors.length&&g.donors.every(d=>donors.includes(d))))
          groups.push({donors,loss});
        break;
      }
      if(donors.length===7)break;
      const next=byMaterial.get(missing.id)?.find(({donor})=>donor.resetCost<=left&&!used.has(donor.owner));
      if(!next)break;
      const {donor}=next;
      left-=donor.resetCost;
      donors.push(donor);
      used.add(donor.owner);
      loss+=next.loss;
      for(const [id,qty] of Object.entries(donor.refund))refund[id]=(refund[id]??0)+qty;
    }
  }
  return groups;
}

export async function refineBoardExchanges({boards,owners,topology,allowed,dreamRank,budgets,order,leader,
  materials,stock,maxResets,resetCount,original,protectedNode,canReset,rankLayouts,checkTrades,score,includeSong,pinnedSlot,
  rematchSockets=false,infinite=false,explore=false}){
  const members=new Set(order.map(card=>card.characterId));
  const branches=new Set(includeSong?['blue','green','yellow','red']:['blue','green']);
  const targets=node=>order.some(card=>node.targetType==='ALL'||
    node.targetType==='ATTRIBUTE'&&card.attribute===node.targetAttr||
    node.targetType==='CHARACTER_GROUPING'&&card.groupingIds.includes(node.targetGrouping)||
    node.targetType==='CHARACTER'&&card.characterId===node.targetCharacter);
  const useful=(node,owner)=>node.kind==='songBonus'?!!includeSong?.(node,owner):
    node.kind&&node.charTrigger!=='WORK'&&
    (node.charTrigger!=='SET_LIVE_LEADER'||owner===leader)&&
    (targets(node)||members.has(owner)&&node.targetType==='SKILL_TREE_CHARACTER');
  const indices=new Map(owners.map(owner=>[owner,new Map(topology[owner].map(node=>[node.id,node]))]));
  const frontier=(owner,layout,depth=8)=>boardFrontierPaths(topology[owner],layout,dreamRank,allowed,depth);
  const offsets=new Map(materials.map((id,index)=>[id,index]));
  let uses=Array.isArray(stock)?stock:amount(materials,stock);
  let usedResets=resetCount;
  let current=score(boards);
  const baseline=boards;
  const cached=new WeakMap();
  function variant(owner,board,removed,added,est,receiver,key){
    const byId=indices.get(owner),owned=original.get(owner);
    const delta=materials.map(()=>0);
    let resets=0;
    for(const [ids,sign] of [[added,1],[removed,-1]])for(const id of ids){
      if(owned.has(id))resets-=sign;
      for(const {id:item,qty} of byId.get(id).items){
        const index=offsets.get(item);
        if(index===undefined)return null;
        delta[index]+=sign*qty;
      }
    }
    return {owner,board,delta,resets,est,receiver,key};
  }
  function nodeWeight(node,owner){
    if(!useful(node,owner))return 0;
    if(node.kind==='songBonus')return 24*node.value;
    if(node.kind==='activeChance')return 10*node.value;
    if(node.kind==='activeFreq')return 12*node.value;
    if(node.kind==='activeEffect')return 4*node.value;
    const count=node.targetType==='ALL'?order.length:
      node.targetType==='CHARACTER_GROUPING'?order.filter(card=>card.groupingIds.includes(node.targetGrouping)).length:1;
    return count*node.value*(node.kind.endsWith('Permil')?4:node.kind==='param'||node.kind==='paramGroup'?0.3:0.1);
  }
  function layoutVariants(owner,board){
    const previous=cached.get(board);
    if(previous?.owner===owner)return previous.out;
    const byId=indices.get(owner),pointCap=budgets.get(owner),out=[];
    const preserve=new Set(board.nodes.filter(id=>{
      const node=byId.get(id);
      return Object.hasOwn(board.cards,id)&&(!rematchSockets||pinnedSlot(owner,id))||protectedNode(node)||
        node.branch&&!allowed.has(node.branch);
    }));
    const graph=frontier(owner,board);
    if(!graph||board.nodes.some(id=>!graph.active.has(id)))return out;
    const signatures=new Set();
    const weights=new Map(topology[owner].map(node=>[node.id,nodeWeight(node,owner)]));
    const addPaths=(parent,from,removed,loss,limit)=>{
      const proposal=[];
      for(const move of from.paths){
        if(from.spent+move.points>pointCap||
          !move.path.some(node=>branches.has(node.branch)&&useful(node,owner)))continue;
        const est=move.path.reduce((sum,node)=>sum+weights.get(node.id),0)-loss;
        const added=move.path.filter(node=>node.pts>0).map(node=>node.id);
        const nodes=[...parent.nodes,...added];
        const signature=nodes.slice().sort().join(',');
        if(signatures.has(signature))continue;
        signatures.add(signature);
        const released=removed.filter(id=>!added.includes(id));
        const acquired=added.filter(id=>!removed.includes(id));
        const row=variant(owner,{...parent,nodes},released,acquired,est,move.path.at(-1).id,signature);
        if(row)proposal.push(row);
      }
      proposal.sort((a,b)=>b.est-a.est);
      const blue=proposal.filter(row=>byId.get(row.receiver).branch==='blue');
      const green=proposal.filter(row=>byId.get(row.receiver).branch==='green');
      const timing=blue.filter(row=>byId.get(row.receiver).kind==='activeFreq');
      const others=includeSong?proposal.filter(row=>!['blue','green'].includes(byId.get(row.receiver).branch)):[];
      out.push(...new Set([...blue.slice(0,limit),...green.slice(0,limit),...timing.slice(0,2),...others.slice(0,limit)]));
    };
    addPaths(board,graph,[],0,12);
    if(maxResets===0||!canReset(owner))for(const id of original.get(owner))preserve.add(id);
    if(board.nodes.every(id=>preserve.has(id))){
      cached.set(board,{owner,out});
      return out;
    }
    const cuts=new Set();
    const removals=boardResetCuts(topology[owner],board,dreamRank);
    for(const id of board.nodes){
      if(preserve.has(id)||!branches.has(byId.get(id).branch))continue;
      if(!members.has(owner)&&byId.get(id).branch!=='green'&&
        (!includeSong||byId.get(id).branch!=='yellow'&&owner!==leader))continue;
      const removed=removals?.get(id)??[];
      const key=removed.slice().sort().join('|');
      if(!removed.length||cuts.has(key)||removed.some(other=>preserve.has(other)))continue;
      cuts.add(key);
      const clean={nodes:board.nodes.filter(other=>!removed.includes(other)),
        cards:rematchSockets?Object.fromEntries(Object.entries(board.cards).filter(([socket])=>!removed.includes(socket))):board.cards};
      const loss=removed.reduce((sum,other)=>sum+weights.get(other),0);
      const cut=variant(owner,clean,removed,[],-loss,null,clean.nodes.slice().sort().join(','));
      if(cut)out.push(cut);
      if(members.has(owner)||owner===leader||graph.spent+2>pointCap)addPaths(clean,frontier(owner,clean),removed,loss,3);
    }
    cached.set(board,{owner,out});
    return out;
  }
  let widened=false;
  for(let step=0;step<(explore?8:6);step++){
    const remaining=remainingBoardResets(maxResets,usedResets);
    const wide=widened||step>=6;
    const rows=owners.flatMap(owner=>boards[owner]?layoutVariants(owner,boards[owner]):[]);
    const cuts=rows.filter(row=>!row.receiver);
    const recipients=rows.filter(row=>row.receiver);
    const permitted=delta=>infinite||delta.every((cost,index)=>cost<=uses[index]);
    const single=recipients.filter(row=>permitted(row.delta)&&row.resets<=remaining);
    const candidates=[],seen=new Set();
    const remember=(edits,delta,resets)=>{
      const key=edits.map(({owner,key})=>owner+':'+key).sort().join('|');
      if(seen.has(key))return;
      seen.add(key);
      candidates.push({delta,resets,boards:{...boards,...Object.fromEntries(edits.map(({owner,board})=>[owner,board]))}});
    };
    function diversify(pool,limit){
      pool.sort((a,b)=>b.est-a.est);
      const groups=new Map();
      for(const row of pool){
        const key=row.owner+':'+row.receiver;
        const group=groups.get(key)??[];
        if(group.length<2)group.push(row);
        groups.set(key,group);
      }
      return [...groups.values()].flat().slice(0,limit);
    }
    const direct=single.filter(row=>members.has(row.owner));
    const global=single.filter(row=>!members.has(row.owner));
    for(const row of [...diversify(direct,95),...diversify(global,35)])
      remember([row],row.delta,row.resets);
    const underfunded=recipients.filter(row=>!permitted(row.delta)&&row.resets<=remaining);
    for(const row of diversify(underfunded,34)){
      const donations=[];
      for(const donor of cuts){
        if(donor.owner===row.owner)continue;
        const delta=sumCost(donor.delta,row.delta),resets=donor.resets+row.resets;
        if(resets<=remaining&&permitted(delta))donations.push({donor,delta,resets,est:donor.est+row.est});
      }
      donations.sort((a,b)=>b.est-a.est);
      for(const {donor,delta,resets} of donations.slice(0,4))remember([row,donor],delta,resets);
    }
    const swaps=direct.filter(row=>row.delta.some(qty=>qty<0));
    for(const row of diversify(swaps,8)){
      const neighbors=swaps.filter(other=>other.owner!==row.owner&&other.receiver!==row.receiver);
      for(const other of diversify(neighbors,3)){
        const delta=sumCost(row.delta,other.delta),resets=row.resets+other.resets;
        if(permitted(delta)&&resets<=remaining)remember([row,other],delta,resets);
      }
    }
    for(const row of cuts.filter(row=>members.has(row.owner)&&row.resets<=remaining)
      .sort((a,b)=>b.est-a.est).slice(0,14))remember([row],row.delta,row.resets);
    if(wide){
      // Test combined upgrades even when neither move refunds materials.
      const rivals=diversify(single,18);
      const pairs=[];
      for(const [index,first] of rivals.entries())for(const second of rivals.slice(index+1)){
        if(first.owner===second.owner)continue;
        const delta=sumCost(first.delta,second.delta),resets=first.resets+second.resets;
        if(resets<=remaining&&permitted(delta))pairs.push({first,second,delta,resets,estimate:first.est+second.est});
      }
      pairs.sort((a,b)=>b.estimate-a.estimate);
      for(const {first,second,delta,resets} of pairs.slice(0,60))remember([first,second],delta,resets);
      // One donor may cover only part of a path's material bill.
      for(const row of diversify(underfunded,20)){
        const deficit=row.delta.map((quantity,index)=>Math.max(0,quantity-uses[index]));
        const donors=cuts.flatMap(donor=>{
          if(donor.owner===row.owner||donor.resets+row.resets>remaining)return [];
          const coverage=deficit.reduce((sum,need,index)=>sum+
            (need?Math.min(need,Math.max(0,-donor.delta[index]))/need:0),0);
          return coverage>0?[{donor,coverage}]:[];
        }).sort((a,b)=>b.coverage-a.coverage||b.donor.est-a.donor.est);
        const funded=[];
        for(const [index,{donor:first}] of donors.slice(0,8).entries()){
          const partial=sumCost(row.delta,first.delta);
          for(const {donor:second} of donors.slice(index+1)){
            if(first.owner===second.owner)continue;
            const resets=row.resets+first.resets+second.resets;
            if(resets>remaining)continue;
            const delta=sumCost(partial,second.delta);
            if(permitted(delta))funded.push({first,second,delta,resets,estimate:first.est+second.est});
          }
        }
        funded.sort((a,b)=>b.estimate-a.estimate||a.resets-b.resets);
        for(const {first,second,delta,resets} of funded.slice(0,3))remember([row,first,second],delta,resets);
      }
    }
    if(!candidates.length){
      if(explore&&!wide){widened=true;continue;}
      break;
    }
    const checks=await checkTrades(candidates.map(({delta,resets})=>[0,0,Math.max(0,resets),1,
      ...delta.map(n=>Math.max(0,n)),...delta.map(n=>Math.max(0,-n))]),
    [remaining,...uses.map(count=>Math.min(count,0xffffffff))],{unlimited:infinite});
    const layouts=candidates.filter((_,index)=>checks[index]);
    const ranked=await rankLayouts(layouts,undefined,12);
    let best;
    for(const layout of ranked){
      const row=score(layout.boards);
      if(compare(row,best?.row??current)>0)best={layout,row};
    }
    if(!best){
      if(explore&&!wide){widened=true;continue;}
      break;
    }
    boards=best.layout.boards;
    current=best.row;
    // Unlimited purchases may exceed real stock. The next trade still needs
    // an unsigned stock vector, but only finite budgets consume it.
    if(!infinite)uses=uses.map((stock,index)=>stock-best.layout.delta[index]);
    usedResets+=best.layout.resets;
  }
  return boards===baseline?null:{boards,row:current};
}
