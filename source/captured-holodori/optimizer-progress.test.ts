import {expect,it} from 'vitest';
import {clockText,runClock,searchReporter,searchStage} from './optimizer-progress';

it('scales local batches into a monotonic search including a change of scorer',()=>{
  let time=0;
  const received:{fraction:number,phase:string}[]=[];
  const report=searchReporter(row=>received.push(row),()=>time);
  const teams=searchStage(report,.04,.3,'Teams');
  teams(0,10,0);
  time+=30;
  teams(3,10,.3);
  time+=110;
  teams(10,10,1);
  time+=120;
  teams(2,10,.2);
  expect(received.map(row=>row.fraction)).toEqual([.04,.3]);
  report.restart('Fallback');
  time+=120;
  searchStage(report,0,.8,'Boards')(1,2);
  time+=120;
  report(1,1,1,'Checking final teams');
  expect(received[2]).toMatchObject({fraction:.3,phase:'Fallback'});
  expect(received[3].fraction).toBeCloseTo(.58);
  expect(received[4].fraction).toBeLessThan(1);
});

it('only counts preparation once when rerouting an All Leaders run',()=>{
  const setup=.04/54;
  const values:number[]=[];
  const report=searchReporter(row=>values.push(row.fraction),()=>0);
  const jobs=searchStage(report,setup,1);
  jobs(0,54,0,'Preparing teams');
  report.restart('Searching with score estimates',setup);
  jobs(0,54,0,'Screening leaders');
  for(const value of values)expect(value).toBeCloseTo(setup,10);
  jobs(1,54,1/54,'First leader');
  const first=values.at(-1)!;
  report.restart('Switching',setup);
  jobs(0,54,0,'Starting again');
  expect(values.at(-1)).toBeCloseTo(first,10);
  jobs(1,54,1/54,'Next leader');
  expect(values.at(-1)).toBeGreaterThan(first);
});

it('starts on the first measured fraction and keeps time while workers are silent',()=>{
  let time=0;
  const now=()=>time;
  const first=runClock('batch',now);
  expect(first.read().remaining).toBeNull();
  time=800;
  first.update({phase:'Searching',fraction:.04});
  expect(first.read().remaining).toBe(20);
  time=1600;
  first.update({fraction:.14});
  expect(first.read().remaining).toBeGreaterThan(0);
  time=2400;
  first.update({fraction:.24});
  const sample=first.read();
  time=4400;
  first.update({phase:'Previous job',fraction:.16});
  expect(first.read()).toMatchObject({elapsed:4,remaining:sample.remaining!-2,phase:'Searching',fraction:.24});
  expect(runClock('batch',now).read().remaining).toBeNull();
  time=21000;
  first.update({phase:'Checking Boards',fraction:.24});
  expect(first.read().remaining).toBeGreaterThan(0);
  expect(first.read().fraction).toBe(.24);
  first.update({fraction:1});
  time+=3000;
  expect(first.read().remaining).toBeGreaterThan(0);
});

it('estimates a long Card Priority run before one percent, including the baseline',()=>{
  let time=0;
  const clock=runClock('priority',()=>time);
  const report=searchReporter(entry=>clock.update(entry),()=>time);
  report(0,88,0,'Finding current best');
  time=1000;
  report(0,88,.04/88,'Finding current best');
  expect(clock.read().remaining).toBe(2199);
  time=3000;
  report(0,88,.12/88,'Finding current best');
  expect(clock.read().remaining).toBeGreaterThan(2100);
  const remaining=clock.read().remaining!;
  time=8000;
  expect(clock.read().remaining).toBe(remaining-5);
  report(1,88,1/88,'Ranking cards');
  expect(clock.read().remaining).toBeGreaterThan(0);
});

it('stores only finished timings and uses them on the next launch for the matching workload',()=>{
  let time=0,raw='bad data';
  const now=()=>time;
  const storage={getItem:()=>raw,setItem:(_:string,value:string)=>{raw=value;}};
  const first=runClock('saved',now,storage);
  expect(first.read().remaining).toBeNull();
  time=9200;
  first.finish();
  const repeat=runClock('saved',now,storage);
  expect(repeat.read()).toMatchObject({elapsed:0,remaining:10,fraction:0});
  expect(runClock('other',now,storage).read().remaining).toBeNull();
  time+=250;
  repeat.update({fraction:.2});
  expect(runClock('saved',now,storage).read().remaining).toBe(10);
  for(let i=0;i<70;i++){
    const clock=runClock(String(i),now,storage);
    time+=1000;
    clock.finish();
  }
  expect(JSON.parse(raw)).toHaveLength(64);
  expect(runClock('saved',now,storage).read().remaining).toBeNull();
});

it('retains the stage name under throttling and never displays 100% before the result',()=>{
  let time=0;
  const clock=runClock('throttle',()=>time);
  const report=searchReporter(entry=>clock.update(entry),()=>time);
  report(1,20,.05,'Leaders');
  time=25;
  report(4,20,.2,'Checking Boards');
  time=120;
  report(5,20,.25);
  expect(clock.read().phase).toBe('Checking Boards');
  report(20,20,1);
  expect(clock.read().fraction).toBe(.99);
  expect(clockText(9)).toBe('00:09');
  expect(clockText(3599)).toBe('59:59');
  expect(clockText(3604)).toBe('1:00:04');
});
