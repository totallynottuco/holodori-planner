// Translate a subtask's local fraction into its own part of the search.
// The caller owns the boundaries, so finishing a shard can't finish a run.
const clamp=x=>Number.isFinite(x)?Math.max(0,Math.min(1,x)):0;
export const searchStage=(report,start,end,label)=>(done,total,fraction,phase)=>
  report(done,total,start+(end-start)*clamp(fraction??(total>0?done/total:0)),label??phase);

export function searchReporter(send,now=()=>performance.now()){
  let reached=0,start=0,lastTime=-Infinity,phase='Preparing search';
  function report(evaluated,total,fraction,nextPhase){
    const value=start+(1-start)*clamp(fraction);
    if(value<reached-1e-8)return;
    reached=Math.max(reached,value);
    const time=now();
    const startPhase=nextPhase&&nextPhase!==phase;
    phase=nextPhase||phase;
    if(!startPhase&&time-lastTime<100&&reached<1)return;
    lastTime=time;
    send({evaluated,total,fraction:Math.min(.995,reached),phase});
  }
  // If coverage changes the scoring route, allocate the remaining portion to
  // the replacement search. Work already done stays visible.
  report.restart=(label,prepared=0)=>{
    // The replacement reports the same prepared prefix. Map the start
    // of its remaining work to exactly the last observed fraction.
    start=prepared<1?Math.max(0,(reached-prepared)/(1-prepared)):reached;
    lastTime=-Infinity;
    report(0,1,prepared,label);
  };
  return report;
}

const historyKey='holodori.optimizerTimings.v1';
const durations=new Map();
function readTimings(storage){
  if(!storage)return durations;
  try{
    const entries=JSON.parse(storage.getItem(historyKey)??'[]');
    if(Array.isArray(entries))return new Map(entries.slice(-64).filter(row=>
      Array.isArray(row)&&typeof row[0]==='string'&&Number.isFinite(row[1])&&row[1]>0));
  }catch{}
  return new Map();
}

export function runClock(key,now=()=>performance.now(),storage){
  const start=now(),previous=readTimings(storage).get(key);
  let lastAdvance=0,projected=previous;
  let fraction=0,phase='Preparing search';
  const elapsed=()=>Math.max(0,now()-start);
  return Object.freeze({
    update(info){
      if(!Number.isFinite(info.fraction)||info.fraction<fraction)return;
      phase=info.phase||phase;
      const next=Math.min(.99,info.fraction);
      if(next<=fraction)return;
      fraction=next;
      const ms=elapsed();
      if(!ms)return;
      // Even an entire Card Priority trial can be less than 1% of a run.
      // Use the actual fraction, including the first sample. A prior run
      // contributes a quarter-run of evidence until live pace contradicts it.
      const observed=ms/fraction;
      const useHistory=previous&&(fraction<.1||Math.max(observed/previous,previous/observed)<=1.5);
      const target=useHistory?(ms+.25*previous)/(fraction+.25):observed;
      // Smooth in wall time so fast CPU callbacks and sparse GPU batches
      // have comparable influence on the estimate.
      const windowMs=Math.max(300,Math.min(3000,target*.1));
      const weight=1-Math.exp(-(ms-lastAdvance)/windowMs);
      projected=projected==null?target:projected+(target-projected)*weight;
      lastAdvance=ms;
    },
    read(){
      const ms=elapsed();
      // Count down between reports. If a batch takes longer than projected,
      // the time already spent waiting is evidence of a slower pace. Keep
      // the measured percentage fixed until the worker actually advances.
      // Never extrapolate a silent interval across the entire candidate
      // pool. At 0.05% that would add 33 minutes per second of waiting.
      const waiting=ms-lastAdvance;
      const left=fraction>0?Math.max((projected??ms/fraction)-ms,waiting*(1-fraction)):
        previous!=null?previous-ms:null;
      const remaining=left==null?null:Math.max(1,Math.ceil(left/1000));
      return {phase,fraction,elapsed:Math.floor(ms/1000),remaining};
    },
    finish(){
      const ms=elapsed();
      if(ms<=0)return;
      const history=readTimings(storage);
      history.delete(key);
      history.set(key,Math.ceil(ms));
      if(history.size>64)history.delete(history.keys().next().value);
      try{storage?.setItem(historyKey,JSON.stringify([...history]));}catch{}
    },
  });
}

export function clockText(seconds){
  const pad=value=>String(value).padStart(2,'0');
  return (seconds>=3600?Math.floor(seconds/3600)+':':'')+pad(Math.floor(seconds/60)%60)+':'+pad(seconds%60);
}
