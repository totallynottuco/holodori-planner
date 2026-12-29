import {afterEach,expect,it,vi} from 'vitest';
import {createGpuRatingPool} from './gpu-rating-queue';

const ports:MessagePort[]=[];
afterEach(()=>{
  for(const port of ports.splice(0))port.close();
  vi.useRealTimers();
});

it('releases waiting searches if the device stops after ready but before the lanes start',async()=>{
  const pool=createGpuRatingPool({}, {},2,({type}:{type:string},links:MessagePort[])=>{
    ports.push(...links);
    if(type==='gpu-rating-device'){
      links[0].postMessage({type:'gpu-ready'});
      links[0].postMessage({type:'error',message:'Device stopped'});
    }
  });
  const jobs=await Promise.allSettled([pool.solve({}),pool.plan({})]);
  for(const job of jobs)expect(job).toMatchObject({status:'rejected',reason:{name:'OptimizerGpuError',message:'Device stopped'}});
},1500);

it('cleans up a silent GPU startup and rejects subsequent work on the closed queue',async()=>{
  vi.useFakeTimers();
  const pool=createGpuRatingPool({}, {},2,(_:unknown,links:MessagePort[])=>ports.push(...links));
  const pending=expect(pool.solve({})).rejects.toThrow(/start/i);
  await vi.advanceTimersByTimeAsync(30001);
  await pending;
  await expect(pool.plan({})).rejects.toThrow(/start/i);
  expect(vi.getTimerCount()).toBe(0);
},1500);

it('allows an active search to outlast the startup deadline',async()=>{
  vi.useFakeTimers();
  let signal!:(finish:()=>void)=>void;
  const received=new Promise<()=>void>(resolve=>{signal=resolve;});
  const pool=createGpuRatingPool({}, {},2,({type}:{type:string},links:MessagePort[])=>{
    ports.push(...links);
    links[0].postMessage({type:'gpu-ready'});
    if(type==='gpu-rating-lane'){
      const jobs=links[2];
      jobs.onmessage=({data})=>{
        if(data.method==='solve'){
          signal(()=>jobs.postMessage({id:data.id,value:{value:42,metrics:{}}}));
        }
      };
    }
  });
  const job=pool.solve({account:{}});
  const finish=await received;
  await vi.advanceTimersByTimeAsync(60000);
  finish();
  await expect(job).resolves.toBe(42);
  pool.close();
},2000);
