import {expect,it} from 'vitest';
import {scoreMobileWindows} from './mobile-range-notes';
import {createGpuTradeScorer} from './gpu-trade-scoring';
import {averageChartRows} from './mobile-chart-average';

const notes={
  count:8,notesBefore:(time:number)=>time,
  classes:new Uint8Array(8),ties:[],stride:1,
};
const awards=(strength:number)=>[Math.round(100*(1+strength))];
const empty={active:[],special:[],outfit:0,uptime:0};
const skill=(s:number,e:number,raw:number,p:number)=>({s,e,raw,eff:0,p});

it('scores overlapping and adjacent windows, including a support change and a nested preview',()=>{
  const windows={...empty,active:[skill(0,4,100,.5),skill(2,6,50,.5),skill(4,6,50,1),skill(5,5,120,1)],
    special:[{s:2,e:4,sup:1}]};
  const seen:number[][]=[];
  const totals=scoreMobileWindows(notes,windows,awards,(base:number,items:{score:number}[])=>{
    seen.push([base,...items.map(row=>row.score)]);
    expect(scoreMobileWindows(notes,empty,awards).score).toBe(800);
  });
  expect(seen).toEqual([[200,400],[200,600,400],[200,300,300],[200]]);
  expect(totals.score).toBe(300+450+300+200);
  expect(totals.maxScore).toBe(400+600+300+200);
  expect(scoreMobileWindows(notes,empty,awards).score).toBe(800);
  expect(scoreMobileWindows(notes,windows,awards)).toEqual(totals);
});

it('reuses exact spans across slot sweeps without mixing charts, collisions or changed boundaries',()=>{
  const tables=[3,7,11,5].map(width=>({...notes,count:640,stride:width,
    classes:Uint8Array.from({length:640},(_,i)=>(i*5+Math.floor(i/3))%width)}));
  const points=(strength:number)=>Array.from({length:11},(_,i)=>Math.ceil((100+17*i)*(1+strength)));
  for(const table of tables)for(const end of [259,259,260,258,260]){
    const windows={...empty,active:[skill(0,3,70,.31),skill(256,end,105,.45),skill(255,601,90,.31)],
      special:[{s:2,e:4,sup:1},{s:311,e:404,sup:.33}]};
    const expected=scoreMobileWindows(table,windows,points);
    expect(scoreMobileWindows(table,windows,points,undefined,true)).toEqual(expected);
  }
});

it('discards an interrupted sweep before evaluating the next lineup',()=>{
  const windows={...empty,active:[skill(0,4,100,1),skill(2,8,50,1)]};
  expect(()=>scoreMobileWindows(notes,windows,(strength:number)=>{
    if(strength===.5)throw Error('interrupted');
    return awards(strength);
  })).toThrow('interrupted');
  expect(scoreMobileWindows(notes,empty,awards).score).toBe(800);
});

it('counts each class in first-seen order and applies simultaneous note corrections once per boundary',()=>{
  const table={...notes,classes:Uint8Array.of(0,1,0,0,3,2,2,3),stride:2,
    ties:[{start:3,end:5,first:0,highSlots:1}]};
  const points=()=>[100,200,110,230];
  const segments:number[]=[];
  const collect=(base:number)=>{segments.push(base);};
  const windows={...empty,special:[{s:2,e:6,sup:1}]};
  const stats=scoreMobileWindows(table,windows,points,collect);
  expect(segments).toEqual([300,540,340]);
  // The stored tie goes to class 3 (+30), the other legal order to class 2 (+10).
  expect(stats.maxScore).toBe(1180);
  expect(stats.score).toBe(1170);
  expect(scoreMobileWindows(table,empty,points)).toEqual(stats);
  expect(()=>scoreMobileWindows(table,windows,points,()=>{throw Error('cancelled');})).toThrow('cancelled');
  expect(scoreMobileWindows(table,windows,points)).toEqual(stats);
});

it('reuses only identical GPU schedules, reweights power, and keeps max-only work separate',async()=>{
  let count=0;
  const score=createGpuTradeScorer({pipeline:()=>null,dispatch:async(_:unknown,inputs:unknown[],size:number)=>{
    count+=size/2;
    return new Uint32Array(new Float32Array(size).fill(count).buffer);
  }});
  const schedule={seconds:10,curve:[],...empty};
  const trial=(base:number,key=schedule)=>({...key,schedule:key,base});
  expect(await score([[trial(150)],[trial(200)]])).toEqual([[[150,150]],[[200,200]]]);
  expect(await score([[trial(300)]])).toEqual([[[300,300]]]);
  expect(await score([[trial(150)]],true)).toEqual([[[300,300]]]);
  expect(await score([[trial(150,{...schedule,seconds:20})]])).toEqual([[[450,450]]]);
  expect(count).toBe(3);
});

it('keeps each weighted field and breakdown in chart order',()=>{
  const fields=['score','maxScore','unitScore','deckPower','scoreUpPermil','activeUptime'];
  const breakdown=['parameters','board','passive','memory','powerUp','leader','active','special','songBonus','eventBonus'];
  const values=(keys:string[],i:number)=>Object.fromEntries(keys.map((key,j)=>[key,(i+1)*(j+1)/7]));
  const rows=[0,1,2].map(i=>({...values(fields,i),breakdown:values(breakdown,i)}));
  for(const weights of [undefined,[.12,.55,.33]]){
    const totals=averageChartRows(rows,weights);
    const expected=(key:string,parts:boolean)=>rows.reduce((sum,row,i)=>
      sum+(parts?row.breakdown:row)[key]*(weights?.[i]??1),0)/(weights?1:rows.length);
    for(const key of fields)expect(totals[key]).toBe(expected(key,false));
    for(const key of breakdown)expect(totals.breakdown[key]).toBe(expected(key,true));
  }
});

it('preserves window boundaries at word boundaries and reuses the sweep on shorter charts',()=>{
  const length=2315;
  const large={...notes,count:length,classes:new Uint8Array(length)};
  const windows={...empty,active:[skill(31,32,100,1),skill(32,63,50,1),skill(63,64,100,1),
    skill(64,65,50,1),skill(2047,2049,100,1),skill(2314,length,100,1)]};
  for(let i=0;i<3;i++){
    const result=scoreMobileWindows(large,windows,awards);
    expect(result.maxScore).toBe(100*length+5*100+32*50);
    expect(result.score).toBe(result.maxScore);
    expect(scoreMobileWindows(notes,empty,awards).score).toBe(800);
  }
});
