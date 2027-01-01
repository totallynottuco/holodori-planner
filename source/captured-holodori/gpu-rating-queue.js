import {createGpuDispatcher,OptimizerGpuError} from './gpu-search-kernels';
import {boardPlanningBaseline} from './board-protection';

function serve(port,invoke){
  port.onmessage=async({data:{id,method,args}})=>{
    try{
      const value=await invoke(method,args);
      port.postMessage({id,value},value instanceof Uint32Array?[value.buffer]:[]);
    }catch(error){
      port.postMessage({id,error:error.message,gpu:error.name==='OptimizerGpuError'});
    }
  };
}

function channel(port){
  const pending=new Map();
  let next=0,closed;
  port.onmessage=({data:{id,value,error,gpu}})=>{
    const task=pending.get(id);
    if(!task)return;
    pending.delete(id);
    if(error!==undefined)task.reject(gpu?new OptimizerGpuError(error):Error(error));
    else task.resolve(value);
  };
  function close(error=Error('GPU search closed.')){
    closed=error;
    for(const task of pending.values())task.reject(error);
    pending.clear();
    port.close();
  }
  port.onmessageerror=()=>close(new OptimizerGpuError('A GPU worker returned an unreadable response.'));
  return {close,call(method,args,transfer=[]){
    return new Promise((resolve,reject)=>{
      if(closed){reject(closed);return;}
      const id=next++;
      pending.set(id,{resolve,reject});
      try{port.postMessage({id,method,args},transfer);}
      catch(error){pending.delete(id);reject(error);}
    });
  }};
}

export async function serveRatingDevice(ports){
  const driver=await createGpuDispatcher();
  const pipelines=new Map(),compiled=[];
  for(const port of ports)serve(port,(method,args)=>{
    if(method==='pipeline'){
      const [code,entry]=args,key=entry+'\0'+code;
      if(!pipelines.has(key)){
        pipelines.set(key,compiled.length);
        compiled.push(driver.pipeline(code,entry));
      }
      const id=pipelines.get(key);
      return compiled[id].then(()=>id);
    }
    const [id,...rest]=args;
    return compiled[id].then(pipeline=>driver.dispatch(pipeline,...rest));
  });
}

export function ratingDeviceClient(port){
  const client=channel(port);
  return {pipeline:(...args)=>client.call('pipeline',args),
    dispatch:(pipeline,inputs,words,groups)=>{
      // Packed kernels hand off one-shot input buffers. A timeline can
      // span multiple dispatches, so never detach a slice's backing array.
      const data=inputs.map(input=>input instanceof Uint32Array&&input.buffer instanceof ArrayBuffer&&
        input.byteOffset===0&&input.byteLength===input.buffer.byteLength?input:Uint32Array.from(input));
      return client.call('dispatch',[pipeline,data,words,groups],data.map(input=>input.buffer));
    },close:client.close};
}

export function serveRatingLane(port,engine){
  let accountId,account;
  serve(port,async(method,[id,payload,...args])=>{
    if(payload.account){account=payload.account;accountId=id;}
    if(id!==accountId)throw Error('The shared GPU worker lost the search account.');
    // Another job may replace the lane's cached account during readback.
    const jobAccount=account;
    const value=await engine[method]({...payload,account:jobAccount},...args);
    const {examined,boardMoves,objectiveTrials,kernelTiming,timings,tradeTiming,timelineCache}=engine.metrics();
    const metrics={examined,boardMoves,objectiveTrials,kernelTiming,timings,tradeTiming,timelineCache};
    if(method==='plan'&&value.plan){
      const base=boardPlanningBaseline(jobAccount.boards,payload.boardOpt);
      const {saves}=value.plan;
      const omitted=Object.keys(base).filter(owner=>!Object.hasOwn(saves,owner));
      const changed=Object.fromEntries(Object.entries(saves).filter(([owner,board])=>board!==base[owner]));
      return {value:{plan:{...value.plan,saves:changed}},omitted,metrics};
    }
    return {value,metrics};
  });
}

export function createGpuRatingPool(selection,catalog,leaderConcurrency,host,planBoards=true){
  const threads=navigator.hardwareConcurrency||4;
  const memory=navigator.deviceMemory;
  // Board paths and Connect candidates are prepared independently for
  // one shared device. Bound the number of resident catalog copies.
  // Each lane can hold two in-flight Board searches. Extra logical CPU
  // cores don't increase the renderer's memory budget.
  const limit=!planBoards?leaderConcurrency:memory<=2?2:4;
  const count=Math.min(limit,Math.max(1,threads-1),selection.priority?3:Infinity);
  const workers=[],clients=[],free=[],scores=[],lineups=[],boards=[];
  const waiting=new Set();
  const active=new Uint8Array(count);
  const starting=new Set();
  const accountIds=new WeakMap(),accountsByLane=[];
  let nextAccount=0;
  let ready,closed;
  function close(error=new OptimizerGpuError('The shared GPU queue closed.')){
    if(closed)return;
    closed=error;
    // A worker can fail after its own ready signal while the other lanes
    // are still starting. Terminating those lanes cancels their signals.
    for(const reject of starting)reject(error);
    starting.clear();
    for(const worker of workers)worker.terminate();
    for(const client of clients)client.close(error);
    for(const job of [...lineups,...boards])job.reject(error);
    lineups.length=boards.length=0;
  }
  const spawn=(message,ports)=>new Promise((resolve,reject)=>{
    if(closed){reject(closed);return;}
    starting.add(reject);
    const stopped=()=>close(new OptimizerGpuError('A shared GPU worker stopped.'));
    const receive=({data})=>{
      if(data?.type!=='gpu-ready'){
        close(new OptimizerGpuError(data?.message??'The shared GPU queue could not start.'));
        return;
      }
      starting.delete(reject);
      resolve();
    };
    if(host){
      const {port1,port2}=new MessageChannel();
      workers.push({terminate(){port1.postMessage(null);port1.close();}});
      port1.onmessage=receive;
      port1.onmessageerror=stopped;
      host(message,[port2,...ports]);
      return;
    }
    const worker=new Worker('/app/team-optimizer-worker.js',{type:'module'});
    workers.push(worker);
    worker.onerror=worker.onmessageerror=stopped;
    worker.onmessage=receive;
    worker.postMessage(message,ports);
  });
  async function start(){
    const devicePorts=[],lanes=[];
    const encoded=new TextEncoder().encode(JSON.stringify(catalog));
    for(let index=0;index<count;index++){
      const device=new MessageChannel(),jobs=new MessageChannel();
      devicePorts.push(device.port1);
      clients.push(channel(jobs.port1));
      // The first message on each lane is the already selected scoring
      // catalog. No catalog fetch or large payload relayed by the UI.
      const bytes=index===count-1?encoded:encoded.slice();
      jobs.port1.postMessage(bytes,[bytes.buffer]);
      lanes.push([device.port2,jobs.port2]);
    }
    // Only bound worker startup. A full leader or Board search has no time limit.
    const timeout=setTimeout(()=>close(new OptimizerGpuError('GPU workers did not start in time. Try again.')),30000);
    try{
      await Promise.all([spawn({type:'gpu-rating-device'},devicePorts),
        ...lanes.map(ports=>spawn({type:'gpu-rating-lane',selection},ports))]);
    }finally{clearTimeout(timeout);}
    free.push(...clients.keys());
  }
  function pump(){
    while(!closed&&(lineups.length||boards.length)){
      // Use idle lanes first. Only independent Board plans can overlap,
      // and only two at a time while one waits for a GPU response.
      const idle=free.length>0;
      if(!idle&&(lineups.length||!boards.length||!waiting.size))break;
      const index=idle?free.shift():waiting.values().next().value;
      const job=(idle&&lineups.length?lineups:boards).shift();
      active[index]++;
      if(!idle)waiting.delete(index);
      else if(job.method==='plan')waiting.add(index);
      const [payload,...args]=job.args;
      const {account,...query}=payload;
      if(query.seedBoards){
        // planBoards overlays a partial seed on the identical baseline.
        // Keep explicit empty Boards, including any Connect removals.
        const base=boardPlanningBaseline(account.boards,query.boardOpt);
        query.seedBoards=Object.fromEntries(Object.entries(query.seedBoards).filter(([id,board])=>board!==base[id]));
      }
      if(!accountIds.has(account))accountIds.set(account,nextAccount++);
      const id=accountIds.get(account);
      if(accountsByLane[index]!==id){query.account=account;accountsByLane[index]=id;}
      clients[index].call(job.method,[id,query,...args]).then(({value,omitted,metrics})=>{
        if(omitted){
          const saves={...boardPlanningBaseline(account.boards,query.boardOpt),...value.plan.saves};
          for(const owner of omitted)delete saves[owner];
          value.plan.saves=saves;
        }
        scores[index]=metrics;
        job.resolve(value);
      },error=>{job.reject(error);close(error);}).finally(()=>{
        if(--active[index]===0){waiting.delete(index);free.push(index);}
        else waiting.add(index);
        pump();
      });
    }
  }
  async function enqueue(method,args){
    if(closed)throw closed;
    ready??=start().catch(error=>{close(error);throw error;});
    await ready;
    if(closed)throw closed;
    return new Promise((resolve,reject)=>{
      (method==='plan'?boards:lineups).push({method,args,resolve,reject});
      pump();
    });
  }
  const sum=(key)=>scores.reduce((value,lane)=>value+(lane?.[key]??0),0);
  const phaseTotals=key=>Object.fromEntries(Object.keys(scores.find(Boolean)?.[key]??{})
    .map(phase=>[phase,scores.reduce((total,lane)=>total+(lane?.[key]?.[phase]??0),0)]));
  return {shared:true,leaderConcurrency,scoutConcurrency:leaderConcurrency===4?count:leaderConcurrency,
    close,solve:(...args)=>enqueue('solve',args),
    plan:(...args)=>enqueue('plan',args),rankResults:(...args)=>enqueue('rankResults',args),
    finishRating:(query,row)=>enqueue('finishRating',[query,row]).then(updated=>updated??row),
    rankFundedTeams:(...args)=>enqueue('rankFundedTeams',args),
    metrics:()=>({leaderConcurrency,hostWorkers:count,examined:sum('examined'),boardMoves:sum('boardMoves'),
      objectiveTrials:sum('objectiveTrials'),kernelTiming:phaseTotals('kernelTiming'),timings:phaseTotals('timings'),
      tradeTiming:phaseTotals('tradeTiming'),timelineCache:phaseTotals('timelineCache')})};
}
