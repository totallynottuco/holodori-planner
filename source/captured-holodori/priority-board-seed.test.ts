import {expect,it} from 'vitest';
import data from '../hololive/scoring-reviewed/compact/solver-data.json';
import {createCpuBoardPlanner} from './gpu-team-optimizer';
import {createPriorityBoardCache} from './priority-board-cache';
import {prepareReferenceSearch} from './reference-team-solver';

it('refines cached seeds with unchanged unranked Boards while rejecting edits to those Boards',async()=>{
  // Exercise the shared CPU/GPU planner without requiring a GPU device.
  const planner=await createCpuBoardPlanner(data,'unitScore');
  const team=data.cards.slice(0,5).map(card=>card.id);
  const [outfitId,{characterId:leaderChar}]=Object.entries(data.costumes).find(([,outfit])=>outfit.isDefault)!;
  const owner='chr-00006';
  const search=prepareReferenceSearch(data,{
    objective:'unitScore',dreamRank:20,members:[{characterId:leaderChar,level:1}],
    cards:team.map(cardId=>({cardId,level:60,potentialUpgradeCount:0})),
    boards:[{characterId:owner,releasedSkillTreeNodeGroupIds:['R-001','R-002','R-005','R-006','R-007','R-008','S-002'],
      connectedSkillTreeNodeGroupIds:['S-001','S-002'],connectedSkillTreeNodeCardIds:team.slice(0,2)}],
    boardOpt:{branches:['blue'],materials:{},maxResets:0,infiniteMaterials:true},
    options:{leaderMode:'fixed',outfitId,leaderChar},
  });
  const payload={...search,team,outfitId,leaderChar};
  const memo=createPriorityBoardCache(data)(payload,null);
  const [original]=await memo.jobs([{payload}],async()=>[await planner.plan(payload)],()=>{});
  const [cached]=await memo.jobs([{payload}],async()=>{throw Error('Expected a cache hit')},()=>{});
  const refine=(seedBoards:object)=>planner.plan({...payload,seedBoards,generalist:true,qualityRefine:true});
  const reference=await refine(original.plan.saves);
  expect(reference.plan).toBeTruthy();
  const saves=cached.plan.saves;
  expect(saves[owner]).not.toBe(payload.account.boards[owner]);
  expect(await refine(saves)).toEqual(reference);

  const {nodes,cards}=saves[owner];
  for(const edit of [
    {nodes:[...nodes].reverse(),cards},
    {nodes,cards:Object.fromEntries(Object.entries(cards).reverse())},
    {nodes,cards:{...cards,'S-001':team[2]}},
  ])expect((await refine({...saves,[owner]:edit})).plan).toBeNull();
});
