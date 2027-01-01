// One catalog per worker. Changing stat totals or song bonuses does not
// move skill windows. Slot order, Bloom, support and activation effects do.
// Captured windows and numerical summaries have separate eviction rings.
export function createTimelineMemo(timelineCapacity){
  const timelineOrders=new WeakMap();
  const timelineStates=new Map(), timelineRings=[new Array(timelineCapacity),new Array(timelineCapacity/4)];
  const nextTimeline=[0,0];
  const skillIds=new WeakMap();
  let skillId=0;
  let skillHits=0,skillMisses=0;
  const identity=value=>{
    if(!skillIds.has(value))skillIds.set(value,++skillId);
    return skillIds.get(value);
  };
  function cachedTimeline(order,blooms,outfitSupport,effects,chance,frequency,passive,options){
    let lineup=timelineOrders.get(order);
    if(lineup===undefined){
      lineup=order.map(identity).join('|');
      timelineOrders.set(order,lineup);
    }
    const mode=options.pc?(options.scoringMode==='chart'?'pc-chart':'pc-range'):'mobile';
    const key=[mode,outfitSupport,lineup,...blooms,...effects,...chance,...frequency,...passive].join('|');
    let state;
    return (scenario,capture,compute)=>{
      if(!state||state.evicted){
        state=timelineStates.get(key);
        if(!state)timelineStates.set(key,state=[new Map(),new Map()]);
      }
      const kind=Number(capture),entries=state[kind];
      const existing=entries.get(scenario);
      if(existing){skillHits++;return existing;}
      skillMisses++;
      const value=compute();
      entries.set(scenario,value);
      const ring=timelineRings[kind],index=nextTimeline[kind],oldest=ring[index];
      if(oldest){
        oldest.entries.delete(oldest.scenario);
        if(!oldest.state[0].size&&!oldest.state[1].size){
          oldest.state.evicted=true;
          timelineStates.delete(oldest.key);
        }
      }
      ring[index]={key,state,entries,scenario};
      nextTimeline[kind]=(index+1)%ring.length;
      return value;
    };
  }
  return {forFormation:cachedTimeline,metrics:()=>({skillHits,skillMisses})};
}
