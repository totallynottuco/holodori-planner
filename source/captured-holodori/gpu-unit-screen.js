// A one-card trial leaves most five-slot formations unchanged. Intern the
// actual scoring inputs once per sweep, including Connect-derived effects.
function createFormationCache(maxScores){
  let state;
  // The current and projected sweeps revisit the same large set of lineups.
  // Keep the first set resident while one-off alternatives rotate separately.
  const resident=Math.floor(maxScores*.6);
  const capacity=Math.max(1,Math.floor((maxScores-resident)/2));
  return (context,direct,settings)=>{
    const {data,entry,stats,board,boardLeader,globalBoard,ranks,options}=context;
    // The ordinals below are one UTF-16 code unit each. Start a new dictionary
    // before one would overflow, including during very large catalog searches.
    const room=1+2*data.cards.length+Object.keys(data.costumes).length;
    if(room>65535)return direct;
    // Board and chart descriptors can be much larger than card IDs. Rotate
    // the entire dictionary together with the scores that use its ordinals.
    if(state?.power!==context.powerUp||state?.catalog!==data||state.cards!==data.cards||state.costumes!==data.costumes||
      state.ids.size+room>65535||state.chars>1024*1024){
      state={power:context.powerUp,base:new Map(),catalog:data,cards:data.cards,costumes:data.costumes,ids:new Map(),chars:0,recent:new Map(),previous:new Map()};
    }
    const cache=state;
    const intern=values=>{
      const key=JSON.stringify(values);
      if(!cache.ids.has(key)){
        cache.chars+=key.length;
        cache.ids.set(key,cache.ids.size);
      }
      return cache.ids.get(key);
    };
    const shared=intern(['shared',context.powerUp,context.memory,globalBoard,context.songEffects,
      data.boardLimits,options.pc,settings]);
    const members=new Map(),cards=new Map(),outfits=new Map();
    for(const {id,characterId} of data.cards){
      if(!members.has(characterId))members.set(characterId,intern(['member',board.get(characterId)]));
      const profile=entry.get(id);
      cards.set(id,intern(['card',id,profile?.level,profile?.bloom,stats.get(id),members.get(characterId)]));
    }
    for(const [id,{characterId}] of Object.entries(data.costumes)){
      const effect=ranks[characterId]===undefined?null:boardLeader.get(characterId);
      outfits.set(id,intern(['outfit',id,effect]));
    }
    // One immutable order is screened against several outfits in succession.
    // Resolve its card inputs once, retaining the position of each recipient.
    let previous,first,second,third,fourth,fifth;
    return (order,outfitId,leader)=>{
      if(previous!==order){
        previous=order;
        if(order.length===5){
          first=cards.get(order[0].id);
          second=cards.get(order[1].id);
          third=cards.get(order[2].id);
          fourth=cards.get(order[3].id);
          fifth=cards.get(order[4].id);
        }else first=undefined;
      }
      const outfit=outfits.get(outfitId);
      if(first===undefined||second===undefined||third===undefined||fourth===undefined||fifth===undefined||
        outfit===undefined||data.costumes[outfitId].characterId!==leader)return direct(order,outfitId,leader);
      // Preserve slot order even when the members are identical. Passive
      // targeting may resolve a tied stat in favor of the earlier slot.
      const key=String.fromCharCode(shared,outfit,first,second,third,fourth,fifth);
      const hit=cache.base.get(key)??cache.recent.get(key)??cache.previous.get(key);
      if(hit!==undefined)return hit;
      const value=direct(order,outfitId,leader);
      if(cache.base.size<resident){
        cache.base.set(key,value);
        return value;
      }
      if(cache.recent.size>=capacity){
        cache.previous=cache.recent;
        cache.recent=new Map();
      }
      cache.recent.set(key,value);
      return value;
    };
  };
}

// Only the integer Unit Score is retained. Finalists get full fresh rows.
export function createUnitScreenCache(maxScores=400000){
  const memo=createFormationCache(maxScores);
  return (context,evaluate)=>{
    const direct=(order,outfitId,leader)=>{
      const result=evaluate(context,order,outfitId,leader);
      return typeof result==='number'?result:result.displayUnitScore;
    };
    const {options}=context;
    if(options.scoringMode!=='unit'||options.eventBonus||options.eventPoints)return direct;
    return memo(context,direct);
  };
}

// Repeated Card Priority trials screen against the same immutable catalog.
// Chart identity and the exact ordered range are part of the key. A merged
// Rating trial also observes conditional effects outside the first song.
// Only comparison fields are cached, never mutable rows or funded plans.
export function createSongScreenCache(maxScores=80000){
  const memo=createFormationCache(maxScores);
  return (context,score,payload)=>{
    const {options}=context;
    if(payload.rangeCharts||options.scoringMode==='unit')return score;
    const settings=[options.scoringMode,options.songId,options.difficulty,
      options.anyDiffMin,options.anyDiffMax,options.anyDiffTypes,options.sortBy,
      options.ratingSearch,options.lbCharts,payload.targetCharts,
      options.lbCharts?.length?context.allSongEffects:null,
      options.eventBonus,options.eventPoints,context.eventBonusEntries,
      options.eventPoints?context.data.epBonus:null,options.challengeStage];
    const summary=memo(context,(order,outfit,leader)=>{
      const result=score(order,outfit,leader);
      return {score:result.score,value:result.value,tieScore:result.tieScore,otherScore:result.otherScore};
    },settings);
    let previous,ids;
    return (order,outfitId,leaderChar)=>{
      if(previous!==order){
        previous=order;
        ids=order.map(card=>card.id);
      }
      const row=summary(order,outfitId,leaderChar);
      return {order:ids,outfitId,leaderChar,value:row.value,score:row.score,
        tieScore:row.tieScore,otherScore:row.otherScore};
    };
  };
}
