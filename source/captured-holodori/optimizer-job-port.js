import {MobileCoverageError} from './reviewed-mobile-search.js';

// Each helper reports progress and one terminal message without a request ID.
// Never let a second producer replace a pending job's listener. Independent
// ports stay parallel, including when a priority trial lends its own helpers.
const pending=new WeakMap();

export function sendJob(port,job,onProgress,helpers){
  const run=()=>new Promise((resolve,reject)=>{
    port.onmessage=({data,ports})=>{
      if(data.type==='shard-progress'){onProgress(data.fraction,data.phase);return;}
      if(data.type==='shard-result'){
        if(helpers)helpers.splice(0,helpers.length,...ports);
        resolve(data.response);
      }else if(data.type==='error'||data.type==='worker-error'){
        const error=data.code==='mobile-coverage'?new MobileCoverageError(data.message):Error(data.message);
        if(data.code==='gpu')error.name='OptimizerGpuError';
        reject(error);
      }
    };
    port.onmessageerror=()=>reject(Error('A solver worker returned an unreadable response. Try again.'));
    port.postMessage(job,helpers??[]);
  }).finally(()=>{
    port.onmessage=port.onmessageerror=null;
    if(pending.get(port)===result)pending.delete(port);
  });
  const last=pending.get(port);
  const result=last?last.then(run,run):run();
  pending.set(port,result);
  return result;
}
