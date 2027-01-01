import {afterEach,expect,it,vi} from 'vitest';
import {createGpuRatingPool,ratingDeviceClient,serveRatingLane} from './gpu-rating-queue';

const ports:MessagePort[]=[];
afterEach(()=>{
  for(const port of ports.splice(0))port.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('bounds the number of resident Board workers independently of CPU core count',()=>{
  for(const [deviceMemory,priority,expected] of [[16,false,4],[8,true,3],[2,false,2]] as const){
    vi.stubGlobal('navigator',{hardwareConcurrency:32,deviceMemory});
    const pool=createGpuRatingPool({priority},{},4,undefined,true);
    expect(pool.metrics()).toMatchObject({hostWorkers:expected,leaderConcurrency:4});
    pool.close();
  }
});

it('keeps overlapping Board requests isolated when another account finishes first',async()=>{
  vi.stubGlobal('navigator',{hardwareConcurrency:2});
  let resume!:()=>void;
  const pending=new Promise<void>(resolve=>{resume=resolve;});
  const calls:string[]=[];
  const pool=createGpuRatingPool({}, {},2,({type}:{type:string},links:MessagePort[])=>{
    ports.push(...links);
    if(type==='gpu-rating-device'){links[0].postMessage({type:'gpu-ready'});return;}
    const jobs=links[2];
    jobs.onmessage=()=>{
      serveRatingLane(jobs,{
        metrics:()=>({}),
        async plan({account,seedBoards}:{account:{name:string,boards:object},seedBoards:object}){
          calls.push(account.name);
          if(account.name==='A')await pending;
          const saves={...account.boards,...seedBoards} as Record<string,unknown>;
          if(account.name==='A')delete saves.retired;
          return {plan:{saves}};
        },
      });
      links[0].postMessage({type:'gpu-ready'});
    };
  });
  const board=(id:string)=>({nodes:[id],cards:{}});
  const a={name:'A',boards:{first:board('1'),second:board('2'),retired:board('0')}};
  const b={name:'B',boards:{first:board('3'),second:board('4')}};
  const clear={nodes:[],cards:{}};
  try{
    const first=pool.plan({account:a,seedBoards:{first:a.boards.first,second:clear}});
    const second=await pool.plan({account:b});
    expect(calls).toEqual(['A','B']);
    expect(second.plan.saves).toEqual(b.boards);
    resume();
    expect((await first).plan.saves).toEqual({first:a.boards.first,second:clear});
  }finally{resume();pool.close();}
},2000);

it('transfers whole dispatch buffers without detaching later timeline chunks',async()=>{
  const {port1,port2}=new MessageChannel();
  ports.push(port1,port2);
  const device=ratingDeviceClient(port1);
  port2.onmessage=({data})=>port2.postMessage({id:data.id,value:data.args[1][0]});
  const packed=new Uint32Array([1,2,3,4]);
  try{
    for(const offset of [0,2]){
      const part=packed.subarray(offset,offset+2);
      expect(await device.dispatch(0,[part],2,[1])).toEqual(part);
    }
    expect(packed.byteLength).toBe(16);
    expect(await device.dispatch(0,[packed],4,[1])).toEqual(new Uint32Array([1,2,3,4]));
    expect(packed.byteLength).toBe(0);
  }finally{device.close();}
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
