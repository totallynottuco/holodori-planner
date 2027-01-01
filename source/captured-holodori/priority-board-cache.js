// Charge for the cloned object graph as well as the key. The size of a
// single job varies from a null plan to several complete donor layouts.
// Use conservative string, object and property costs. Unsupported data
// and unusually large results can always be recomputed instead.
const textBytes=text=>64+2*text.length;
function valueBytes(value,remaining,depth=0){
  if(typeof value==='string')return textBytes(value);
  if(value==null||typeof value==='boolean'||typeof value==='number')return 16;
  if(depth>32||typeof value!=='object')return Infinity;
  const array=Array.isArray(value);
  if(!array&&Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)return Infinity;
  let bytes=96+(array?value.length*8:0);
  for(const name in value){
    bytes+=(array?8:32+2*name.length)+valueBytes(value[name],remaining-bytes,depth+1);
    if(bytes>remaining)return Infinity;
  }
  return bytes;
}

// Board layouts contain thousands of short node IDs. Retaining every ID
// as a separate string quickly evicts even the immediately preceding trial.
// Encode just the plain saves, keeping optional scoring fields lossless.
function compactPlan(value){
  const saves=value.plan?.saves;
  if(!saves||typeof saves!=='object'||Array.isArray(saves))return value;
  for(const save of Object.values(saves)){
    if(!save||Object.keys(save).length!==2||!Array.isArray(save.nodes)||
      !save.nodes.every(node=>typeof node==='string')||!save.cards||Array.isArray(save.cards)||
      typeof save.cards!=='object'||!Object.values(save.cards).every(card=>typeof card==='string'))return value;
  }
  return {...value,plan:{...value.plan,saves:JSON.stringify(saves)}};
}

// One Card Priority run owns this cache. The lineup, eligible outfits,
// levels, resources, protection and earlier refinements must match.
export function createPriorityBoardCache(data,capacity=640,baseline,maxBytes=12*1024*1024){
  const saved=new Map(),scenarios=new Map();
  const scenarioLimit=maxBytes/8,planLimit=maxBytes-scenarioLimit;
  let retained=0,scenarioBytes=0,nextIndex=0;
  function remove(id){
    retained-=saved.get(id).bytes;
    saved.delete(id);
  }
  function remember(id,record){
    if(capacity<1||record.bytes>planLimit)return;
    if(saved.has(id))remove(id);
    while(saved.size>=capacity||retained+record.bytes>planLimit)remove(saved.keys().next().value);
    saved.set(id,record);
    retained+=record.bytes;
  }
  function identify(scenario,index=nextIndex){
    const previous=scenarios.get(scenario);
    if(previous!==undefined){
      scenarios.delete(scenario);
      scenarios.set(scenario,previous);
      return previous;
    }
    const bytes=textBytes(scenario);
    if(capacity<1||bytes>scenarioLimit)return;
    while(scenarios.size>=32||scenarioBytes+bytes>scenarioLimit){
      const [old,number]=scenarios.entries().next().value;
      scenarios.delete(old);
      scenarioBytes-=textBytes(old);
      for(const [id,record] of saved)if(record.index===number)remove(id);
    }
    // Never reuse an evicted ID. A pending worker can finish after eviction.
    nextIndex=Math.max(nextIndex,index+1);
    scenarios.set(scenario,index);
    scenarioBytes+=bytes;
    return index;
  }
  if(baseline){
    for(const [key,index] of baseline.scenarios)identify(key,index);
    const live=new Set(scenarios.values());
    for(const [id,record] of baseline.saved)if(live.has(record.index))remember(id,record);
  }
  const trial=(payload,reward,route)=>{
    const {account,boardOpt,options}=payload;
    const roster={...options.boardConnectEntries,...account.owned};
    // Never exchange a card already occupying a slot (including protected
    // layouts). Only a newly appended, unused Connect is interchangeable.
    const fresh=reward?.isNew&&!Object.values(account.boards).some(save=>
      Object.values(save.cards).includes(reward.id))?reward.id:null;
    const connections=[];
    for(const [id,entry] of Object.entries(roster)){
      const card=data.connects[id];
      if(!entry.owned||!card)continue;
      const tier=card.level2Bloom&&entry.bloom>=card.level2Bloom?1:0;
      const permil=card.levels[tier]?.permil??0;
      connections.push(id===fresh?[null,card.extent,permil]:[id,permil]);
    }
    // Keep the original insertion order. It breaks ties between identical
    // Connect cards, and overlapping sockets depend on their placement order.
    const index=identify(JSON.stringify([route,account.boards,account.ranks,account.dreamRank,boardOpt,
      options,connections]));
    const token=fresh&&JSON.stringify(fresh);
    const key=(stage,order,leader,outfit,details)=>{
      if(index===undefined)return;
      const fixed=JSON.stringify([index,stage,leader,outfit,order.map(id=>[id,account.owned[id]])]);
      const state=JSON.stringify(details);
      return fixed+(fresh&&!order.includes(fresh)?state.replaceAll(token,'"$new-connect"'):state);
    };
    const get=id=>{
      const record=saved.get(id);
      if(!record)return;
      saved.delete(id);
      saved.set(id,record);
      const value=structuredClone(record.value);
      if(record.packed)value.plan.saves=JSON.parse(value.plan.saves);
      if(record.card&&record.card!==fresh&&value.plan){
        for(const layout of Object.values(value.plan.saves)){
          for(const [slot,card] of Object.entries(layout.cards))if(card===record.card)layout.cards[slot]=fresh;
        }
        for(const change of value.plan.changes)
          for(const slot of change.connects)if(slot.cardId===record.card)slot.cardId=fresh;
      }
      return value;
    };
    const put=(id,value)=>{
      if(!id||!value)return value;
      const cost=128+textBytes(id)+(fresh?textBytes(fresh):0);
      if(cost>planLimit)return value;
      const stored=compactPlan(value);
      const bytes=cost+valueBytes(stored,planLimit-cost);
      if(bytes<=planLimit)remember(id,{value:structuredClone(stored),packed:stored!==value,card:fresh,index,bytes});
      return value;
    };
    const outfits=new Map();
    function eligibleOutfits(leader){
      if(!outfits.has(leader))outfits.set(leader,Object.keys(data.costumes).filter(id=>{
        const outfit=data.costumes[id];
        return outfit.characterId===leader&&(outfit.isDefault||account.owned[outfit.cardId]?.owned||
          account.ownedCostumeIds?.includes(id));
      }));
      return outfits.get(leader);
    }
    function planKey({operation,payload:job}){
      if(index===undefined||operation&&operation!=='_hd_plan')return;
      const {account:jobAccount,team,leaderChar,outfitId,...settings}=job;
      if(jobAccount&&jobAccount!==account||!Array.isArray(team)||!settings.boardOpt)return;
      const selected=settings.options??options;
      const fixed=selected.leaderMode==='fixed'&&outfitId;
      const mobileRange=selected.scoringMode==='generic'&&!selected.pc&&!selected.lbCharts?.length&&
        settings.boardOpt.objective==='score';
      const verified=operation==='_hd_plan'&&jobAccount===account&&selected.goal!=='next'&&
        Number.isFinite(selected.powerUpOverride)&&selected.powerUpOverride>=0;
      if(operation&&!fixed&&(!verified||!mobileRange||!leaderChar||!data.costumes))return;
      // planBoards reads team levels from account.owned and the Connect
      // tiers above. extras.accountOwned is a preview of the entire roster,
      // including the trial's off-team Bloom. Keep all other job inputs.
      if(verified&&(route?.[0]===true||mobileRange)&&settings.extras?.accountOwned){
        const {accountOwned,...rest}=settings.extras;
        settings.extras=rest;
      }
      const outfitsKey=operation&&!fixed?eligibleOutfits(leaderChar):outfitId;
      return key('plan',team,leaderChar,outfitsKey,settings);
    }
    function savePlan(id,value){
      // Worker errors can arrive as {plan:null}. A later independent job
      // must be allowed to retry them.
      return value?.plan?.saves&&Array.isArray(value.plan.changes)?put(id,value):value;
    }
    return {
      async job(job,dispatch){
        if(job.operation!=='_hd_plan'||!job.payload?.account)return dispatch();
        const id=planKey(job);
        if(!id||textBytes(id)>planLimit)return dispatch();
        return get(id)??savePlan(id,await dispatch());
      },
      async jobs(jobs,dispatch,report){
        const keys=[],results=[],missing=[],positions=[];
        let pendingBytes=0;
        for(const [i,job] of jobs.entries()){
          // A single Rating trial spans different songs, difficulties,
          // merged charts and reset-free alternatives. Keep the actual job
          // settings in the key, even when the five members are identical.
          const id=planKey(job);
          results[i]=get(id);
          if(!results[i]){
            // A batch of seeded Board jobs can have very large keys. Do
            // not retain all of them through the asynchronous dispatch.
            if(id&&pendingBytes+textBytes(id)<=planLimit){
              pendingBytes+=textBytes(id);
              keys[i]=id;
            }
            positions.push(i);
            missing.push(jobs[i]);
          }
        }
        const reused=jobs.length-missing.length;
        if(reused)report(reused,jobs.length,reused/jobs.length);
        if(missing.length){
          const computed=await dispatch(missing,(done,total,fraction,phase)=>
            report(reused+done,jobs.length,(reused+missing.length*(fraction??done/total))/jobs.length,phase));
          for(const [i,pos] of positions.entries())results[pos]=keys[pos]?savePlan(keys[pos],computed[i]):computed[i];
        }
        return results;
      },
      direct(row,compute){
        const id=key('direct',row.order,row.leaderChar,row.outfitId,row);
        return get(id)??put(id,compute());
      },
      // The per-note range scorer replays all 120 orders, then checks
      // funded trades. Reuse only the original scenario, with a known
      // Power-Up bonus, the same seed, and the exact same Connect IDs.
      async range(stage,query,row,compute){
        if(index===undefined||query!==payload||!Number.isFinite(options.powerUpOverride))return compute();
        const id=JSON.stringify([index,stage,fresh,row.order.map(id=>account.owned[id]),row]);
        return get(id)??put(id,await compute());
      },
      async finish(row,compute){
        const id=key('finish',row.order,row.leaderChar,row.outfitId,row);
        return get(id)??put(id,await compute());
      },
    };
  };
  // Every receiving worker gets a separate copy. Send the most recent
  // entries that fit into a quarter of the budget and only their scenarios.
  trial.snapshot=()=>{
    const entries=[],indices=new Set(),names=new Map([...scenarios].map(([name,id])=>[id,name]));
    let remaining=maxBytes/4;
    for(const entry of [...saved].reverse()){
      const {index,bytes}=entry[1];
      if(!names.has(index))continue;
      const cost=bytes+(indices.has(index)?0:textBytes(names.get(index)));
      if(cost>remaining)continue;
      remaining-=cost;
      indices.add(index);
      entries.push(entry);
    }
    return {saved:new Map(entries.reverse()),scenarios:new Map([...scenarios].filter(([,id])=>indices.has(id)))};
  };
  return trial;
}
