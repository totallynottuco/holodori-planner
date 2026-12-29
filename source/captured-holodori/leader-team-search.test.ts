import {describe,expect,it} from 'vitest';
import {rankLeaderTeams,searchLeaderTeams} from './leader-team-search';
import {loadOptimizerPreferences,saveOptimizerPreferences} from './optimizer-preferences';

const row=(leaderChar:string,score:number,last='e',maxScore=score+10,resets=0)=>({
  leaderChar,outfitId:leaderChar+'-one',score,maxScore,order:['a','b','c','d',last],
  plan:{resetCount:resets,changes:[]},
});
const payload={teamsPerLeader:2,objective:'score',options:{topN:4,sortBy:'avg',goal:'best'}};

describe('Teams per leader',()=>{
  it('groups by member, keeps shared lineups across leaders, and counts reordered cards only once',()=>{
    const best=row('A',30);
    const duplicate={...row('A',29),order:best.order.slice().reverse(),outfitId:'A-two'};
    const second=row('A',28,'f'),other=row('B',27),last=row('C',22);
    const ranked=rankLeaderTeams([row('D',20),duplicate,second,last,row('A',26,'g'),other,best],payload,null);
    expect(ranked).toEqual([best,second,other,last]);
  });

  it('uses the secondary song score before Board cost and honors max sorting',()=>{
    const cheap=row('C',21,'e',45),expensive=row('C',21,'e',45,3),highMax=row('B',19,'e',47);
    const rows=[expensive,row('A',21,'e',44),highMax,cheap];
    expect(rankLeaderTeams(rows,payload,null)[0]).toBe(cheap);
    expect(rankLeaderTeams(rows,{...payload,options:{...payload.options,sortBy:'max'}},null)[0]).toBe(highMax);
  });

  it('orders by paid event points and keeps only Unit Score upgrades over the shared best',()=>{
    const a={...row('A',30),eventPointsAvg:22,eventPointsMax:35,displayUnitScore:80};
    const b={...row('B',28),eventPointsAvg:24,eventPointsMax:33,displayUnitScore:100};
    const options={...payload.options,eventPoints:true};
    expect(rankLeaderTeams([a,b],{...payload,objective:'eventPoints',options},null)).toEqual([b,a]);
    expect(rankLeaderTeams([a,b],{...payload,objective:'eventPoints',options:{...options,sortBy:'max'}},null)).toEqual([a,b]);
    expect(rankLeaderTeams([a,b],{...payload,objective:'unitScore',options:{...payload.options,goal:'next'}},81)).toEqual([b]);
  });

  it('leaves unrestricted, fixed, and rating searches on their own paths',async()=>{
    for(const override of [{teamsPerLeader:0},{objective:'holomemLb'},{options:{...payload.options,leaderChar:'A'}},
      {options:{...payload.options,leaderMode:'fixed'}}]){
      const expected={results:[row('A',30),row('A',29),row('A',28)]};
      const request={...payload,...override};
      let runs=0;
      const result=await searchLeaderTeams({},request,()=>{},async(query:unknown)=>{
        runs++;
        expect(query).toBe(request);
        return expected;
      });
      expect(result).toBe(expected);
      expect(runs).toBe(1);
    }
  });

  it('persists valid choices per profile and defaults existing profiles to Unlimited',()=>{
    const data=new Map([['optimizer_preferences',JSON.stringify({main:{topN:5},bad:{teamsPerLeader:4}})]]);
    const storage={getItem:(key:string)=>data.get(key)??null,setItem:(key:string,value:string)=>data.set(key,value)};
    const main=loadOptimizerPreferences(storage,'main');
    expect(main.teamsPerLeader).toBe(0);
    saveOptimizerPreferences(storage,'main',{...main,teamsPerLeader:3});
    expect(loadOptimizerPreferences(storage,'main')).toMatchObject({teamsPerLeader:3,topN:5});
    expect(loadOptimizerPreferences(storage,'bad').teamsPerLeader).toBe(0);
    expect(loadOptimizerPreferences(storage,'other').teamsPerLeader).toBe(0);
  });
});
