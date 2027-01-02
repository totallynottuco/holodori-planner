import {it,expect} from 'vitest';
import {sendJob} from './optimizer-job-port.js';

it('shares a busy Board helper without switching response or progress handlers',async()=>{
  const received:number[]=[],ticks:number[]=[];
  const makePort=()=>({
    onmessage:null as any,
    postMessage(id:number){
      received.push(id);
      queueMicrotask(()=>{
        this.onmessage({data:{type:'shard-progress',fraction:id}});
        this.onmessage({data:{type:'shard-result',response:id*2},ports:[]});
      });
    },
  });
  const a=makePort(),b=makePort();
  const work=[a,a,b,a].map((port,i)=>sendJob(port,i,(v:number)=>ticks.push(10*i+v)));
  expect(received).toEqual([0,2]);
  expect(await Promise.all(work)).toEqual([0,2,4,6]);
  expect(ticks).toEqual([0,22,11,33]);
  expect(a.onmessage).toBeNull();
});

it('clears a failed request and returns lent ports to the next caller',async()=>{
  const port={onmessage:null as any,postMessage(value:string){
    if(value==='bad')throw Error('Port failed');
    this.onmessage({data:{type:'shard-result',response:value},ports:['returned']});
  }};
  const helpers=['lent'];
  const first=sendJob(port,'bad',()=>{}),second=sendJob(port,'ok',()=>{},helpers);
  await expect(first).rejects.toThrow('Port failed');
  await expect(second).resolves.toBe('ok');
  expect(helpers).toEqual(['returned']);
});
