import {expect,it} from 'vitest';
import {finalistOrders} from './finalist-orders';
import {MobileCoverageError,searchReviewedMobile} from './reviewed-mobile-search';
import {mapRangeJobs,rangeHelperCount} from './reviewed-range-jobs';

it('bounds chart copies independently from the number of solver workers',()=>{
  expect(rangeHelperCount(3100,8)).toBe(0);
  expect(rangeHelperCount(15000,2)).toBe(0);
  expect(rangeHelperCount(5200,8)).toBe(1);
  expect(rangeHelperCount(10000,4)).toBe(1);
  expect(rangeHelperCount(7500,8)).toBe(2);
  expect(rangeHelperCount(undefined,undefined)).toBe(2);
  expect(rangeHelperCount(12000,8)).toBe(3);
});

it('waits for outstanding helpers before reusing their ports after a coverage error',async()=>{
  let release!:()=>void,drained=false;
  const latch=new Promise<void>(resolve=>{release=resolve});
  const failed=mapRangeJobs(['a','b'],[0,1,2,3],async(index:number)=>{
    if(index===0){await latch;drained=true}
    if(index===1)throw Error('Bad chart');
    return index;
  }).catch(error=>({message:error.message,drained}));
  await new Promise(resolve=>setTimeout(resolve,5));
  release();
  expect(await failed).toEqual({message:'Bad chart',drained:true});
});

it('finishes the same seed and substitution rounds before ranking on a broad chart range',async()=>{
  const options={sortBy:'avg',topN:3,focusCardIds:['a']};
  const roster=Array.from('abcdefghijklmnopqrstuvwxyz0123456789');
  const seeds=roster.slice(4).map(id=>({order:['a','b','c','d',id],outfitId:'look',leaderChar:'leader'}));
  const score=({order})=>{
    const value=order.reduce((n,id,i)=>n+roster.indexOf(id)*(5-i),1000);
    return {average:value,maximum:value+200,chartCount:524};
  };
  const run=scoreTeams=>{
    const seen=[],progress=[];
    const result=searchReviewedMobile([{results:[seeds[0],...seeds]}],{
      options,roster,memberOf:id=>id,scoreTeams,chartCount:524,
      score:row=>{seen.push(row.order.join(''));return score(row)},
      buildRow:row=>({...row,score:score(row).average,maxScore:score(row).maximum}),
      progress:(done,count,fraction)=>progress.push(fraction),
    });
    return {seen,progress,result};
  };
  const serial=run(undefined),checked=[],sizes=[];
  const parallel=run((rows,report)=>{
    sizes.push(rows.length);
    checked.push(...rows.map(row=>row.order.join('')));
    return mapRangeJobs(['1','2'],rows,score,report);
  });
  expect(await parallel.result).toEqual(await serial.result);
  expect(sizes.slice(0,3)).toEqual([24,32,32]);
  expect([...checked,...parallel.seen]).toEqual(serial.seen);
  expect(parallel.progress).toEqual(parallel.progress.slice().sort((a,b)=>a-b));
  await expect(run(async rows=>rows.map(()=>({average:NaN,maximum:1}))).result).rejects.toThrow(MobileCoverageError);
});

it('checks both funded orders and all baseline scores before picking a Board refinement',async()=>{
  const seed={order:['a','b','c','d','e'],leaderChar:'leader',outfitId:'look'};
  const plan={before:{},after:{order:[...seed.order].reverse()},saves:{leader:{nodes:['Y-001'],cards:{}}}};
  const score=({order,plan})=>{
    const value=(order[0]==='a'?100:90)+(plan?20:0);
    return {average:value,maximum:value+10,chartCount:524};
  };
  const reports:number[]=[],trials:number[]=[];
  const result=await searchReviewedMobile([{results:[seed]}],{
    options:{topN:1,focusCardIds:[],sortBy:'avg'},memberOf:id=>id,chartCount:524,roster:[],
    planRows:async()=>[{plan}],deepen:async rows=>rows,
    scoreTeams:(rows,report)=>{
      trials.push(rows.length);
      return mapRangeJobs(['one','two'],rows,score,report);
    },
    score,buildRow:row=>({order:row.order}),progress:(done,count,part)=>reports.push(part),
  });
  expect(reports).toEqual(reports.slice().sort((a,b)=>a-b));
  expect(trials.slice(-3)).toEqual([2,2,2]);
  expect(result.rows[0].order[0]).toBe('a');
  expect(result.rows[0].plan.before.reviewedScore.average).toBe(100);
  expect(result.rows[0].plan.after.reviewedScore.average).toBe(120);
});

it.each(['avg','max'])('parallel sweeps retain serial order, Board baselines and stable ties for %s',async sortBy=>{
  const seeds=['a','b','c','d'].map(card=>({
    order:[card,'p','q','r','s'],leaderChar:'leader',outfitId:'outfit',
    plan:{saves:{leader:{nodes:['Y-001'],cards:{}}},before:{},after:{},resetCount:0},
  }));
  const score=({order,plan})=>{
    const shifted=plan?50:0;
    return {chartCount:128,average:shifted+(order[0]==='s'?100:70),maximum:shifted+(order[0]==='p'?170:130)};
  };
  const search=scoreFinalists=>searchReviewedMobile([{results:seeds}],{
    options:{sortBy,topN:4,focusCardIds:[]},chartCount:128,score,scoreFinalists,
    buildRow:({order})=>({order}),roster:[],memberOf:id=>id,progress:()=>{},
    scoreOrders:seed=>row=>score({...seed,order:row.order}),
  });
  const serial=await search(undefined),progress:number[]=[],completed:string[]=[];
  const parallel=await search((rows,report)=>mapRangeJobs(['one','two'],rows,async(row,port)=>{
    if(port==='one')await new Promise(resolve=>setTimeout(resolve,15));
    const orders=Array.from(finalistOrders(row.order));
    expect(orders).toHaveLength(120);
    completed.push(port);
    return {orders,scores:new Map(orders.map(order=>[order,score({...row,order})]))};
  },n=>{progress.push(n);report(n)}));
  expect(completed.length).toBeGreaterThanOrEqual(4);
  expect(progress).toEqual(completed.map((_,i)=>i+1));
  expect(completed.at(0)).not.toBe('one');
  expect(parallel).toEqual(serial);
  expect(parallel.rows).toHaveLength(4);
  for(const row of parallel.rows){
    expect(row.order[0]).toBe(sortBy==='max'?'p':'s');
    expect(row.plan.after.reviewedScore.average-row.plan.before.reviewedScore.average).toBe(50);
  }
});
