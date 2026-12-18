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
  report.restart=label=>{
    start=reached;
    lastTime=-Infinity;
    report(0,1,0,label);
  };
  return report;
}

const durations=new Map();
export function runClock(key,now=()=>performance.now()){
  const start=now(),previous=durations.get(key);
  let sampled=0,credited=0,deltaTime=0,deltaWork=0,finishAt,samples=0;
  let readyAt=0,prepared=0;
  let fraction=0,phase='Preparing search';
  const elapsed=()=>Math.max(0,now()-start);
  return Object.freeze({
    update(info){
      if(!Number.isFinite(info.fraction)||info.fraction<fraction)return;
      phase=info.phase||phase;
      fraction=Math.min(.99,info.fraction);
      const ms=elapsed();
      // Initial catalog and worker setup is a fixed cost. Don't charge it a
      // second time as part of the rate for every team left to check.
      if(fraction<=.04&&!samples){
        readyAt=sampled=ms;
        prepared=credited=fraction;
        return;
      }
      const dt=ms-sampled,work=fraction-credited;
      if(dt<350||work<=0)return;
      // Smooth time and completed work independently (tqdm). A burst of
      // very short jobs should not make the projected throughput explode.
      const weight=deltaTime ? .3 : 1;
      deltaTime+=weight*(dt-deltaTime);
      deltaWork+=weight*(work-deltaWork);
      sampled=ms;
      credited=fraction;
      samples++;
      if(ms<1400||samples<2||fraction<.12)return;
      const pace=deltaTime/deltaWork;
      const average=(ms-readyAt)/(fraction-prepared);
      const estimate=ms+(1-fraction)*(.5*average+.5*pace);
      const history=previous?Math.max(0,1-2*fraction):0;
      const target=estimate*(1-history)+(previous??0)*history;
      const weightLeft=Math.max(.35,fraction*fraction);
      finishAt=finishAt==null?target:finishAt+weightLeft*(target-finishAt);
    },
    read(){
      const ms=elapsed(),end=finishAt??previous;
      const remaining=end>ms?Math.ceil((end-ms)/1000):null;
      return {phase,fraction,elapsed:Math.floor(ms/1000),remaining};
    },
    finish(){
      const ms=elapsed();
      if(ms>=1200)durations.set(key,previous ? .7*previous+.3*ms : ms);
      if(durations.size>64)durations.delete(durations.keys().next().value);
    },
  });
}

export function clockText(seconds){
  const pad=value=>String(value).padStart(2,'0');
  return (seconds>=3600?Math.floor(seconds/3600)+':':'')+pad(Math.floor(seconds/60)%60)+':'+pad(seconds%60);
}
