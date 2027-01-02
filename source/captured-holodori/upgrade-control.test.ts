import {it,expect} from 'vitest';
import {originalFormation,upgradeControl} from './upgrade-control.js';
import {missingSteamCoverage} from './reviewed-mobile-search.js';

it('treats unknown passive recipients as missing coverage while preserving hard failures',()=>{
  const id='live_passive_skill-card-00018-5-uniq-0068-00:1:primary:1';
  expect(missingSteamCoverage(Error('support-recipient:'+id))).toBe(true);
  expect(missingSteamCoverage(Error(id+'; server-board-song-bonus-composition'))).toBe(true);
  expect(missingSteamCoverage(Error('support-recipient:'+id+'; Inventory exceeded'))).toBe(false);
  expect(missingSteamCoverage(Error('GPU queue closed'))).toBe(false);
});

it('replays existing cards at their original progress and drops only newly added Connects',()=>{
  const data={costumes:{old:{isDefault:true},fresh:{cardId:'new'}}};
  const account={boards:{a:{cards:{pinned:'planned'}}},owned:{c:{owned:true,bloom:1,level:71}}};
  const payload={account,options:{}};
  const save={nodes:['s','s2','pinned'],cards:{s:'new',s2:'c',pinned:'planned'}};
  const team={order:['c'],outfitId:'old',leaderChar:'a',plan:{saves:{a:save},ranks:{a:8}},lineup:[{bloom:2}]};
  const result=originalFormation(data,payload,team);
  expect(result?.plan?.saves.a.cards).toEqual({s2:'c',pinned:'planned'});
  expect(result?.lineup).toEqual([account.owned.c]);
  expect(save.cards.s).toBe('new');
  expect(originalFormation(data,payload,{...team,order:['new']})).toBeUndefined();
  expect(originalFormation(data,payload,{...team,outfitId:'fresh'})).toBeUndefined();
});

const data={cards:[{id:'a'},{id:'b'}],songs:[],costumes:{look:{isDefault:true}}};
const account={owned:{a:{owned:true,bloom:2,level:60},b:{owned:true,bloom:1,level:80}},boards:{}};
const team={cardIds:['a','b'],leaderChar:'leader',outfitId:'look'};

it('uses the original progress and the actual verified model for the control',()=>{
  const engine={score:(row:any)=>({average:row.lineup[0].level,maximum:row.lineup[1].level})};
  const measure=upgradeControl(data,{account,options:{}},{objective:'score'},{engine});
  expect(measure({team:{...team,lineup:[{level:80},{level:80}]}})).toMatchObject({score:60,maxScore:80});
  expect(measure({team:{...team,cardIds:['a','unowned']}})).toBeUndefined();
});

it.each([false,true])('compares the same three contributing charts and selected leader for separate teams = %s',split=>{
  const contributors=['x','y','z','extra'].map(songId=>({songId,difficulty:'expert'}));
  const seen:string[]=[];
  const engine={scoreCharts:(row:any,keys:string[])=>keys.map(k=>{
    seen.push(k);
    return {average:10000,maximum:10000+row.lineup[0].bloom*5000};
  })};
  const measure=upgradeControl(data,{account,options:{sortBy:'max'}},{objective:'holomemLb',
    ratingPlacementRows:{leader:[[1,14],[2,12],[3,11]]}},{engine});
  const groups=contributors.map((c,i)=>({...c,results:[i===1?{...team,cardIds:['b','a']}:team]}));
  const result=measure({leaderId:'leader',contributors,team:split?undefined:team,ratingGroups:split?groups:[]});
  expect(result).toMatchObject({value:split?3:2,placeLast:split?4:3,secondary:split?11:12,otherScore:30000});
  expect(seen).toEqual(['x_expert','y_expert','z_expert']);
});
