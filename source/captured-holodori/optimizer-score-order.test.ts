import {expect,it} from 'vitest';
import {compareEffort} from './board-refinement-budget';
import {boardCostSummary,compareBoardPlans,compareObjectives,compareSongResults} from './optimizer-score-order';
import {compareUnitScore} from './unit-score-search';

const score={score:3123456,maxScore:3312345,displayUnitScore:1800000};
const cube='item-skill_tree_content-1',hexa='item-skill_tree_card-2';
const cheap={bought:{[cube]:160},resetCount:0,after:score};
const costly={bought:{[hexa]:5},resetCount:0,after:score};
const a={...score,order:['z'],outfitId:'z',plan:cheap};
const b={...score,order:['a'],outfitId:'a',plan:costly};

it('preserves each chart bill and counts a shared donor only once across rating songs',()=>{
  const one={...cheap,resetCount:1,changes:[{owner:'a',resets:['a'],buys:['b']}]};
  const total=boardCostSummary([one,one,costly],{});
  expect(total).toMatchObject({resetCount:2,resetMembers:1,editCount:2,bought:{[cube]:320,[hexa]:5}});
  expect(compareEffort(total,boardCostSummary([one,one,cheap],{}))).toBeGreaterThan(0);
});

it('breaks exact CPU, GPU, merged rating and Unit Score ties by gross materials before lexical ordering',()=>{
  for(const sortBy of ['avg','max']){
    for(const ratingSearch of [true,false]){
      expect(compareSongResults(a,b,{sortBy,ratingSearch})).toBeLessThan(0);
      expect(compareBoardPlans(cheap,costly,{sortBy,ratingSearch})).toBeLessThan(0);
    }
  }
  const after={value:2109,tieScore:10500002,otherScore:11200002};
  expect(compareBoardPlans({...cheap,after},{...costly,after},{lbCharts:[{}]})).toBeLessThan(0);
  expect(compareObjectives(a,b)).toBeLessThan(0);
  expect(compareUnitScore(a,b)).toBeLessThan(0);
  expect(compareUnitScore(a,{...b,displayUnitScore:score.displayUnitScore+1})).toBeGreaterThan(0);
  expect(compareSongResults(a,{...b,maxScore:score.maxScore+1},{sortBy:'avg'})).toBeGreaterThan(0);
  expect(compareObjectives({...a,...after},{...b,...after,otherScore:after.otherScore+1})).toBeGreaterThan(0);
});

it('counts new materials and ignores refunds, including a refund far larger than the purchase',()=>{
  const bill={bought:{[cube]:80,'item-skill_tree_leader-3':4,unknown:5},refunded:{[cube]:9000}};
  expect(compareEffort(bill,{bought:{[cube]:88}})).toBeGreaterThan(0);
  expect(compareEffort(bill,{bought:{[cube]:89}})).toBe(0);
  expect(compareEffort(bill,{bought:{[cube]:90}})).toBeLessThan(0);
  expect(compareEffort({...bill,bought:{hexa:1}},{bought:{[hexa]:1,cube:1}})).toBeLessThan(0);
  expect(compareEffort(null,{bought:{cube:0}})).toBe(0);
  expect(compareEffort(undefined,bill)).toBeLessThan(0);
});

it('honors reset limits, optional owner priority and explicit score-only comparisons',()=>{
  const clustered={...costly,resetCount:3,changes:[{resets:['a','b','c']}]};
  const split={...cheap,resetCount:2,changes:[{resets:['a']},{resets:['b']}]};
  const prefer={preferFewerResetBoards:true};
  expect(compareEffort(clustered,split)).toBeGreaterThan(0);
  expect(compareEffort(clustered,split,prefer)).toBeLessThan(0);
  expect(compareBoardPlans(clustered,split,{sortBy:'max'},prefer)).toBeLessThan(0);
  expect(compareUnitScore({...b,plan:clustered},{...a,plan:split},prefer)).toBeLessThan(0);
  expect(compareEffort(costly,{resetCount:1})).toBeLessThan(0);
  expect(compareSongResults(a,b,{sortBy:'avg'},0,0)).toBe(0);
  expect(compareObjectives(a,b,0,0)).toBe(0);
  expect(compareObjectives(a,b,4,1)).toBeGreaterThan(0);
});

it('compares only newly purchased Board Points after edit counts tie',()=>{
  const data={boards:{first:[{id:'new',pts:1}],second:[{id:'new',pts:5}]}};
  const first={changes:[{owner:'first',buys:['new'],ptsSpent:200}]};
  const second={changes:[{owner:'second',buys:['new'],ptsSpent:5}]};
  expect(compareEffort(first,second)).toBe(0);
  expect(compareEffort(first,second,{},data)).toBeLessThan(0);
  expect(compareEffort(first,{...first,changes:[{...first.changes[0],connects:['slot']}]},{},data)).toBeLessThan(0);
  expect(compareUnitScore({...a,plan:first},{...b,plan:second},{},data)).toBeLessThan(0);
});
