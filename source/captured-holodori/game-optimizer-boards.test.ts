import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import compact from '../hololive/scoring-reviewed/compact/solver-data.json';
import {overlayGameOptimizerBoards} from './game-optimizer-boards';
import {overlayGameOptimizerCards} from './game-optimizer-cards';
import {withCatalogConnects} from './optimizer-connect-catalog';
import {createScoringAccountScope,resolveBoardConnectEffect} from '../hololive/vendor/shared/account-data';

const release=JSON.parse(readFileSync(new URL('../hololive/scoring-reviewed/game-scoring-release.json',import.meta.url),'utf8'));
const {account,scoring}=release;

it('uses a newer Connect assignment only for a matching reviewed footprint, strength and Bloom rule',()=>{
  const [existing,search]=Object.entries(compact.connects).find(([,row])=>row.level2Bloom>0)!;
  const effectId=account.cardConnectEffectIds[existing],id='new-connect';
  const profile={...account.cardParameterProfiles[existing],cardId:id};
  const base={...account,connectLevel2BloomByGroup:{[profile.potentialGroupId]:search.level2Bloom}};
  const link={effectId,profile,level2Bloom:search.level2Bloom,levels:search.levels.map(row=>row.permil),
    extent:search.extent.map(([x,y])=>({x,y})).reverse()};
  const extend=(changes={})=>withCatalogConnects(base,{[id]:{...link,...changes}},{[id]:search});
  const scoped=createScoringAccountScope(extend());
  for(const bloom of [0,search.level2Bloom-1,search.level2Bloom]){
    const result=scoped(()=>resolveBoardConnectEffect(id,bloom));
    expect(result?.effectPermilUp).toBe(search.levels[Number(bloom>=search.level2Bloom)].permil);
  }
  expect(extend({level2Bloom:1+link.level2Bloom})).toBe(base);
  expect(extend({levels:[1,2]})).toBe(base);
  expect(extend({extent:link.extent.slice(1)})).toBe(base);
  expect(extend({effectId:'unreviewed'})).toBe(base);
  expect(withCatalogConnects(base,{[id]:link},{})).toBe(base);
  expect(base.cardConnectEffectIds[id]).toBeUndefined();
  expect(base.cardParameterProfiles[id]).toBeUndefined();
});

it('reproduces every captured owner node, Connect level, cap, rank award and reset cost for the bundled release',()=>{
  const projected=overlayGameOptimizerBoards(compact,scoring,account);
  for(const key of ['boards','connects','boardLimits','boardPointLadder','resetGold'])expect(projected[key]).toEqual(compact[key]);
  expect(projected.boardItems).toBe(compact.boardItems);
});

it('refreshes owner variants, coordinates, rank gates, budgets, caps and new or removed nodes from the selected release',()=>{
  const updated=structuredClone(account);
  const group=updated.nodeGroups['Y-001'];
  const specific=group.variants.find(variant=>variant.characterIds.length);
  const owner=specific.characterIds[0];
  const other=updated.characters.find(member=>!specific.characterIds.includes(member.id));
  specific.effect.value=16;
  specific.unlockPlayerLevel=23;
  specific.boardPointCost=7;
  specific.costs=[{resource:'redStarCube',quantity:3}];
  const template=updated.templates.find(row=>row.id===updated.characters.find(member=>member.id===owner).boardTemplateId);
  template.nodes=template.nodes.filter(row=>row.nodeGroupId!=='B-002');
  template.nodes.push({nodeGroupId:'Y-101',x:12,y:11});
  updated.nodeGroups['Y-101']=group;
  updated.effectValueLimits[Object.keys(updated.effectValueLimits).find(key=>key.endsWith('FOR_CHARACTER_GROUPING'))]=750;
  const levelGroup=Object.values(updated.memberLevelGroups)[0];
  levelGroup[1].boardPointsEarned=8;
  updated.boardReset.hologoldCostPerRemovedNode=450;
  const projected=overlayGameOptimizerBoards(compact,scoring,updated);
  expect(projected.boards[owner].find(row=>row.id==='Y-101')).toMatchObject({kind:'songBonus',x:12,y:11,
    value:16,lock:23,pts:7,items:[{id:'item-skill_tree_leader-3',qty:3}],songTrigger:{singerType:specific.effect.passiveCondition.singerType.toUpperCase()}});
  expect(projected.boards[owner].some(row=>row.id==='B-002')).toBe(false);
  expect(projected.boards[other.id].find(row=>row.id==='Y-001').value).toBe(group.variants.find(row=>!row.characterIds.length).effect.value);
  expect(projected.boardLimits.paramGroup).toBe(750);
  expect(projected.boardPointLadder[2]).toBe(8);
  expect(projected.resetGold).toEqual({...compact.resetGold,perReset:450});
});

it('refreshes existing Connects, Bloom thresholds and group-target membership and removes retired Connect assignments',()=>{
  const updated=structuredClone(account),effects=structuredClone(scoring);
  const [id,retired]=Object.keys(updated.cardConnectEffectIds);
  const card=compact.cards.find(row=>row.id===id)!;
  const connect=updated.connectEffects[updated.cardConnectEffectIds[id]];
  connect.levels[1].effectPermilUp=2160;
  connect.levels[1].description='216%';
  updated.connectExtents[connect.extentGroupId]=[{x:3,y:0}];
  effects.bloomEffects[updated.cardParameterProfiles[id].potentialGroupId].find(row=>row.type==='SKILL_TREE_CONNECT_EFFECT_LEVEL_UP').bloomStage=3;
  delete updated.cardConnectEffectIds[retired];
  const signedGroups=['new-group'];
  updated.characters.find(row=>row.id===card.characterId).groupIds=signedGroups;
  const key=card.groupingIds[0];
  effects.groups[key].characterIds=['new-character'];
  const levelBonus=effects.levelBonuses[card.cardLevelGroupId].find(row=>row.liveDeckPowerPermyriadUp>0);
  levelBonus.liveDeckPowerPermyriadUp=42;
  const projected=overlayGameOptimizerCards(compact,{account:updated,data:effects});
  expect(projected.connects[id]).toMatchObject({extent:[[3,0]],level2Bloom:3});
  expect(projected.connects[id].levels[1]).toEqual({permil:2160,description:'216%'});
  expect(projected.connects[retired]).toBeUndefined();
  expect(projected.cards.find(row=>row.id===id).groupingIds).toEqual(signedGroups);
  expect(projected.groupings[key]).toEqual(['new-character']);
  expect(projected.powerUpLadder[card.cardLevelGroupId]).toContainEqual([levelBonus.level,42]);
});

it('identifies unsupported Board and Connect rules before an optimizer run can score them',()=>{
  const updated=structuredClone(account);
  updated.effectValueLimits.unknown=75;
  expect(()=>overlayGameOptimizerBoards(compact,scoring,updated)).toThrow('Board effect cap');
  delete updated.effectValueLimits.unknown;
  const effect=updated.nodeGroups['B-001'].variants[0].effect;
  const saved=effect.type;
  effect.type='new-effect';
  expect(()=>overlayGameOptimizerBoards(compact,scoring,updated)).toThrow('new-effect');
  effect.type=saved;
  Object.values(updated.connectEffects)[0].levels.push({level:3,effectPermilUp:500});
  expect(()=>overlayGameOptimizerBoards(compact,scoring,updated)).toThrow('Board Connect effect');
});
