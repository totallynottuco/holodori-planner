import {expect,it,vi} from 'vitest';
import {createGpuPurchaseChecks} from './gpu-team-optimizer';
import {createGpuTradeScorer} from './gpu-trade-scoring';

it('reuses identical GPU purchases without reusing priorities, stale balances or unlimited approvals',async()=>{
  const checkBoardBatch=vi.fn(async(words:Uint32Array,stock:number[],{unlimited}:{unlimited:boolean})=>{
    const result=new Uint32Array(words.length/7);
    for(let i=0;i<result.length;i++){
      const start=i*7;
      if(words[start]<=words[start+1]&&(unlimited||words[start+4]<=stock[2]&&words[start+5]<=stock[3]))
        result[i]=words[start+6];
    }
    return result;
  });
  const check=createGpuPurchaseChecks({checkBoardBatch},['cube','hexa']);
  const move={points:3,spent:9,budget:12,materials:{cube:25,hexa:2},priority:2.125};
  const moves=[move,{...move,priority:5.75},{...move,points:4}];
  const priorities=new Uint32Array(Float32Array.of(2.125,5.75,0).buffer);
  const none=new Uint32Array(3);
  expect(await check(moves,[0,0,0,0],{unlimited:true})).toEqual(priorities);
  expect(checkBoardBatch.mock.calls[0][0]).toHaveLength(14);
  expect(await check(moves,[0,0,0,0])).toEqual(none);
  expect(await check(moves,[0,0,50,3])).toEqual(priorities);
  expect(await check(moves.slice(0,2),[0,0,25,2])).toEqual(priorities.slice(0,2));
  expect(checkBoardBatch).toHaveBeenCalledTimes(3);
  expect(await check(moves,[0,0,24,2])).toEqual(none);
  expect(await check(moves,[0,0,25,1])).toEqual(none);
  await expect(check(moves,[0,0,-1,2])).rejects.toThrow('kernel range');
  await expect(check([{...move,materials:{cube:2**32+25,hexa:2}}],[0,0,25,2])).rejects.toThrow('kernel range');
  await expect(check([{...move,points:2**32+3}],[0,0,25,2],{unlimited:true})).rejects.toThrow('kernel range');
});

it('shares GPU multipliers across repeated chart schedules and preserves trial order and base scaling',async()=>{
  const a={active:[],special:[],curve:[],seconds:10,outfit:0};
  const b={...a,curve:[0,0.25,1],active:[{s:1,e:5,raw:100,eff:0,p:0.5}]};
  const dispatch=vi.fn(async(_:unknown,[words,offsets]:Uint32Array[])=>{
    const output=[];
    const rows=new Float32Array(words.buffer);
    for(const start of offsets){
      if(rows[start]){
        expect(Array.from(rows.subarray(start,start+11))).toEqual([1,0,3,1,2,1,0,0.5,0.25,0.75,0]);
        output.push(1.25,1.5);
      }else output.push(1,1);
    }
    return new Uint32Array(Float32Array.from(output).buffer);
  });
  const score=createGpuTradeScorer({dispatch,pipeline:()=>({})});
  const trials=[[{base:32,schedule:a},{base:80,schedule:b}],[{base:64,schedule:b},{base:20,schedule:a}]];
  const expected=[[[32,32],[100,120]],[[80,96],[20,20]]];
  expect(await score(trials)).toEqual(expected);
  expect(dispatch.mock.calls[0][1][1]).toHaveLength(2);
  expect(await score(trials)).toEqual(expected);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(await score(trials,true)).toEqual(expected);
  expect(dispatch).toHaveBeenCalledTimes(2);
  const plain=[[{...a,base:32},{...b,base:80}]];
  expect(await score(plain)).toEqual(expected.slice(0,1));
  expect(await score(plain)).toEqual(expected.slice(0,1));
  expect(dispatch).toHaveBeenCalledTimes(3);
});
