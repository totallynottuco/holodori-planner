// A donor layout can change without changing what any chart scores. Only
// reuse the winning score, never the donor saves, trade checks or warnings.
// The candidate order matters because it breaks ties between permutations.
export function createPriorityRangeReplay(limit=3*1024*1024){
  let previousData,previousResources,bytes=0;
  const rows=new Map();
  return (context,resources,order,outfit,leader,compute)=>{
    const {data,options}=context;
    if(options.pc||options.scoringMode!=='generic'||options.goal==='next'||
      options.eventPoints||options.eventBonus||options.ratingSearch)return compute();
    if(data!==previousData||resources!==previousResources){
      rows.clear();
      previousData=data;
      previousResources=resources;
      bytes=0;
    }
    const owner=leader||data.costumes[outfit]?.characterId||'';
    const key=JSON.stringify([options.anyDiffMin,options.anyDiffMax,options.anyDiffTypes,options.sortBy,
      leader,outfit,context.memory,context.powerUp,context.globalBoard,context.allSongEffects,
      context.ranks[owner]!==undefined,context.boardLeader.get(owner),
      order.map(card=>[card.id,context.entry.get(card.id),context.stats.get(card.id),context.board.get(card.characterId)])]);
    const prior=rows.get(key);
    if(prior){
      rows.delete(key);
      rows.set(key,prior);
      return structuredClone(prior.score);
    }
    const score=compute();
    // Score rows here are flat aggregates with one breakdown and five IDs.
    // Keep the large chart tables, closures and full plans out of the cache.
    const size=2048+2*key.length+4*JSON.stringify(score).length;
    if(size<=limit){
      while(bytes+size>limit){
        const oldest=rows.keys().next().value;
        bytes-=rows.get(oldest).size;
        rows.delete(oldest);
      }
      rows.set(key,{score:structuredClone(score),size});
      bytes+=size;
    }
    return score;
  };
}
