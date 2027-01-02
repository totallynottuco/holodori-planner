import {boardPlanningBaseline,boardProtection} from './board-protection';
import {boardFrontierPaths,boardPointsAtRank,boardReachability,boardResetCuts,affectsTeam} from './unit-score-board-search';
import {referenceBoardNodeValues,referenceBoardSongMatches} from './reference-rating-math';
import {protectedBoardBonus} from './gpu-board-bonus-targets';
import {fund} from './board-refinement-budget';
import {boardConnectLocations} from './saved-boards';
import {refineFundedConnects,originalConnectGroups} from './board-connect-retention';

const empty={nodes:[],cards:{}};
const green=new Set(['green']);
const skills=new Set(['activeChance','activeFreq','activeEffect']);
const plus=(board,path)=>({...board,nodes:board.nodes.concat(path.filter(n=>n.pts).map(n=>n.id))});
const minus=(board,ids)=>({...board,nodes:board.nodes.filter(id=>!ids.includes(id))});
const byOwner=updates=>new Map(updates.map(update=>[update.info.owner,update]));

// A refund is a cut, not an isolated node. Nested cuts share descendants,
// so count a descendant at most once and recheck the merged layout in fund.
function coverShortage(cuts,need,room,preferFewer,widest=false){
  const selected=[],removed=new Map(),items=Object.keys(need),shortage={...need};
  let remaining=room;
  while(items.some(id=>shortage[id]>0)){
    let best,priority=-1;
    for(const cut of cuts){
      if(cut.resets>remaining)continue;
      const taken=removed.get(cut.info);
      if(taken&&cut.ids.some(id=>taken.has(id)))continue;
      let coverage=0;
      for(const id of items)if(shortage[id]>0)
        coverage+=Math.min(1,-(cut.cost[id]??0)/shortage[id]);
      if(coverage<=0)continue;
      const newOwner=preferFewer&&cut.resets&&!cut.wasReset&&!taken;
      const value=widest?coverage:coverage/(cut.resets||0.5)/(newOwner?2:1);
      if(value>priority||value===priority&&cut.ids.length<best.ids.length){
        best=cut;
        priority=value;
      }
    }
    // Taking a cheap leaf first can block its larger parent cut. Try the
    // widest coverage first when the efficient cuts couldn't pay the bill.
    if(!best)return !widest&&selected.length?coverShortage(cuts,need,room,preferFewer,true):undefined;
    selected.push(best);
    remaining-=best.resets;
    for(const id of items)shortage[id]+=best.cost[id]??0;
    if(!removed.has(best.info))removed.set(best.info,new Set());
    for(const id of best.ids)removed.get(best.info).add(id);
  }
  return selected;
}

function withDonors(buy,donors){
  const updates=new Map([[buy.info,buy]]);
  for(const {info,ids} of donors){
    const board=updates.get(info)?.board??info.board();
    updates.set(info,{info,board:minus(board,ids)});
  }
  return [...updates.values()];
}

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

export function refineResources(data,payload,row,order,roster,songs,evaluate,compare,{statsOnly=false,complete,beforeConnect}={}){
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
  const available=id=>(options.materials[id]??0)+(current.plan.refunded[id]??0)-(current.plan.bought[id]??0);
  const resetRoom=()=>options.maxResets>=0?options.maxResets-current.plan.resetCount:Infinity;
  function shortage(cost){
    if(options.infiniteMaterials)return;
    let missing;
    for(const id in cost){
      const need=cost[id]-available(id);
      if(need>0)(missing??={})[id]=need;
    }
    return missing;
  }
  // Cancelling a purchase always releases its cost. Keeping a previously
  // reset node only uses up stock if a refund had actually been credited.
  function price(info,path,sign){
    const cost={};
    let resets=0;
    for(const n of path){
      if(info.original.nodes.includes(n.id)){
        resets-=sign;
        if(options.noRefund)continue;
      }
      for(const item of n.items)cost[item.id]=(cost[item.id]??0)+sign*item.qty;
    }
    return {cost,resets};
  }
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
  const donorCache=new Map();
  function idleDonors(branch){
    const cached=donorCache.get(branch);
    if(cached?.plan===current.plan)return cached;
    const cuts=[];
    for(const info of active){
      const {owner,byId,nodes}=info,board=info.board();
      if(branch==='red'?owner===leader:members.has(owner))continue;
      if(!board.nodes.some(id=>byId.get(id).branch===branch))continue;
      const change=current.plan.changes.find(c=>c.owner===owner);
      if(options.noRefund&&!change?.buys.length)continue;
      const wasReset=!!change?.resets.length;
      for(const ids of boardResetCuts(nodes,board,dreamRank).values()){
        if(!ids.length||!ids.every(id=>{
          const n=byId.get(id);
          // A leader's song condition cannot activate on a non-leader.
          // Blue personal effects apply only while the member is in play.
          return n.branch===branch&&info.removable(id)&&
            (branch==='red'?n.charTrigger==='SET_LIVE_LEADER':n.targetType==='SKILL_TREE_CHARACTER');
        }))continue;
        const {cost,resets}=price(info,ids.map(id=>byId.get(id)),-1);
        if(Object.keys(cost).length)cuts.push({info,ids,cost,resets,wasReset});
      }
    }
    const pool={plan:current.plan,cuts,bundles:new Map()};
    donorCache.set(branch,pool);
    return pool;
  }
  function bundle({cuts,bundles},need,room){
    const key=JSON.stringify([need,room]);
    if(!bundles.has(key))bundles.set(key,coverShortage(cuts,need,room,options.preferFewerResetBoards));
    return bundles.get(key);
  }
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
      for(const {path,points,materials} of graph.paths){
        if(points>room||fromGreen&&points<=spare)continue;
        const end=path.at(-1);
        if(addOnly&&end.kind!=='activeFreq'&&end.kind!=='activeChance')continue;
        if(end.branch==='green'?points<=spare||!useful(end):!targets.has(end))continue;
        if(path.some(n=>cut.includes(n.id)))continue;
        if(!cut.length&&!options.infiniteMaterials){
          const {cost,resets}=refunds.length||addOnly?price(info,path,1):{cost:materials,resets:0};
          const need=shortage(cost);
          if(need){
            const roomLeft=resetRoom()-resets;
            if((options.noRefund||roomLeft<=0)&&!current.plan.changes.some(c=>c.buys.length))continue;
            const donors=bundle(idleDonors(end.branch),need,roomLeft);
            if(donors)best=improve(current,withDonors({info,board:plus(board,path)},donors),best);
            continue;
          }
        }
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
  const greenCache=new Map();
  if(enabled.has('green'))for(let pass=0;pass<4;pass++){
    const limit=data.boardLimits?.paramGroup??Infinity;
    const base=order.map(()=>0),allBuys=[],allCuts=[];
    for(const info of owners.values()){
      const {owner,nodes,byId}=info,board=info.board();
      // Each accepted trade changes only a few Boards. Reuse all other
      // frontiers, but recompute every marginal gain against the new cap.
      const offers=greenCache.get(info);
      if(offers?.board===board){
        offers.contribution.forEach((value,i)=>base[i]+=value);
        allBuys.push(...offers.buys);
        allCuts.push(...offers.cuts);
        continue;
      }
      const buys=[],cuts=[],contribution=order.map(()=>0);
      greenCache.set(info,{board,buys,cuts,contribution});
      const effects=referenceBoardNodeValues(owner,data,{[owner]:board},roster,dreamRank);
      const values=new Map(effects.map(e=>[e.node.id,e.value]));
      const groupOf=n=>order.map(c=>c.groupingIds.includes(n.targetGrouping));
      for(const {node,value} of effects)if(node.kind==='paramGroup')
        groupOf(node).forEach((eligible,i)=>{if(eligible)contribution[i]+=value;});
      contribution.forEach((value,i)=>base[i]+=value);
      if(info.locked)continue;
      const graph=boardFrontierPaths(nodes,board,dreamRank,green,nodes.length);
      // A fixed Connect footprint prices every potential green unlock in
      // one pass. Funding still uses only the actual proposed paths.
      const preview=Object.keys(board.cards).length&&graph.paths.length?
        plus(board,graph.paths.map(p=>p.path.at(-1))):null;
      const additions=preview?new Map(referenceBoardNodeValues(owner,data,{[owner]:preview},roster,dreamRank)
        .map(e=>[e.node.id,e.value])):values;
      const resets=current.plan.changes.find(c=>c.owner===owner)?.resets??[];
      const wasReset=resets.length>0;
      const proposal=(path,buy)=>{
        const sign=buy?1:-1,group=order.map(()=>0),amounts=buy?additions:values;
        let flat=0;
        const ids=path.map(n=>n.id),next=buy?plus(board,path):minus(board,ids);
        for(const n of path){
          const value=sign*(amounts.get(n.id)??n.value);
          if(n.kind==='paramGroup')groupOf(n).forEach((match,i)=>{if(match)group[i]+=value;});
          else if(n.targetType==='ALL'&&['param','technique','performance','sense'].includes(n.kind))
            flat+=value*(n.kind==='param'?3:1);
        }
        const {cost,resets}=price(info,path,sign);
        const points=path.reduce((sum,n)=>sum+n.pts,0);
        return {info,board:next,buy,ids,flat,group,cost,resets,points,room:info.budget-graph.spent,wasReset};
      };
      for(const {path,points} of graph.paths){
        if(points>info.budget||!path.every(n=>n.branch==='green')||
          !affectsTeam(path.at(-1),owner,order,leader))continue;
        buys.push(proposal(path,true));
      }
      // Single paths cannot put back a whole fork. Price the original
      // branch as one alternative to paying for its replacement elsewhere.
      const restore=resets.map(id=>byId.get(id)).filter(n=>n?.branch==='green');
      if(restore.length>1&&!buys.some(b=>b.ids.length===restore.length&&b.resets===-restore.length))
        buys.push(proposal(restore,true));
      for(const cut of boardResetCuts(nodes,board,dreamRank).values()){
        if(!cut.length||!cut.every(id=>byId.get(id).branch==='green'&&info.removable(id)))continue;
        cuts.push(proposal(cut.map(id=>byId.get(id)),false));
      }
      allBuys.push(...buys);
      allCuts.push(...cuts);
    }
    const {resetCount}=current.plan;
    const candidates=[];
    const offer=(a,b,need)=>{
      const same=a.info===b?.info;
      if(a.points>a.room+(same?b.points:0)&&a.buy)return;
      const resets=a.resets+(b?.resets??0);
      if(options.maxResets>=0&&resetCount+resets>options.maxResets)return;
      if(need)for(const id in need)if(need[id]+(b?.cost[id]??0)>0)return;
      const gain=greenValue(base,limit,a,b);
      // A tied swap can save resets. The full scorer still has to accept it.
      if(gain<0||!gain&&(resets>0||b&&resets===0))return;
      candidates.push({a,b,gain,resets,newOwner:b&&!b.wasReset&&b.resets>0?1:0});
    };
    for(const cut of allCuts)if(!cut.resets)offer(cut);
    const neutral={cuts:allCuts.filter(cut=>greenValue(base,limit,cut)===0),bundles:new Map()};
    const offerBundle=(buy,donors)=>{
      if(!donors||donors.length<2)return;
      // Price the whole trade together. Even individually capped bonuses
      // may drop below the cap when several Boards change at once.
      const group=base.map((_,i)=>donors.reduce((s,d)=>s+d.group[i],0));
      const flat=donors.reduce((s,d)=>s+d.flat,0);
      const gain=greenValue(base,limit,buy,{group,flat});
      const resets=buy.resets+donors.reduce((s,d)=>s+d.resets,0);
      if(gain<0||!gain&&resets>=0)return;
      const newOwner=new Set(donors.filter(d=>d.resets&&!d.wasReset).map(d=>d.info)).size;
      candidates.push({a:buy,donors,gain,resets,newOwner});
    };
    let purchases;
    for(const buy of allBuys){
      if(greenValue(base,limit,buy)<=0&&buy.resets>=0)continue;
      const need=shortage(buy.cost);
      if(!need&&buy.points<=buy.room){offer(buy);continue;}
      for(const cut of buy.points>buy.room?greenCache.get(buy.info).cuts:allCuts)offer(buy,cut,need);
      if(!need||buy.points>buy.room)continue;
      if(neutral.cuts.length>=2)offerBundle(buy,bundle(neutral,need,resetRoom()-buy.resets));
      // The same green branch can be repurchased in pieces across Boards.
      // Node IDs suggest a reversal only. Funding and scoring verify it.
      if(buy.resets<=-2&&buy.resets===-buy.ids.length){
        purchases??=allCuts.filter(c=>!c.resets).sort((a,b)=>b.ids.length-a.ids.length);
        const pending=new Set(buy.ids),matches=[];
        for(const cut of purchases){
          if(cut.info===buy.info||!cut.ids.every(id=>pending.has(id)))continue;
          matches.push(cut);
          for(const id of cut.ids)pending.delete(id);
          if(!pending.size){offerBundle(buy,matches);break;}
        }
      }
    }
    candidates.sort((a,b)=>b.gain-a.gain||(options.preferFewerResetBoards?a.newOwner-b.newOwner:0)||
      a.resets-b.resets||Number(!!a.b)-Number(!!b.b));
    let best=current;
    let checked=0;
    for(const {a,b,donors} of candidates){
      const updates=donors?withDonors(a,donors):b?withDonors(a,[b]):[a];
      best=improve(current,updates,best);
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

  for(const group of originalConnectGroups(current.plan,id=>owners.get(id),id=>owners.get(id).board()))
    current=improve(current,[...group.values()],current);
  // Re-evaluate Connects on the actual funded paths, including any new slots.
  if(complete)current=complete(current);
  return refineFundedConnects(data,options,current,order,roster,songs,active,locationsOf(),improve,beforeConnect);
}
