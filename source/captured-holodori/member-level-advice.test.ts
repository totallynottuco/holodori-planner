import {describe,expect,it} from 'vitest';
import {accountCharactersById,accountManifest,memberLevelProgression} from '../hololive/vendor/shared/account-data';
import {game,manifest,plannerSupply} from './game';
import {levelBuilds,memberMissions,memberOpportunities,spareMaterials} from './member-level-advice';

const owner='chr-00001',other='chr-00018',members=[owner,other].map(id=>accountCharactersById.get(id)!);
const progression=memberLevelProgression(owner);
const guide=[{one:13,all:19}];
const missionId=(key:string)=>'mission-achievement-'+owner+'-'+key;
const mission=(key:string,targets:number[])=>({
  id:missionId(key),title:'Earn {0}',tiers:targets.map(target=>({target:String(target),rewards:[
    {id:'character-exp',quantity:'1'},{id:'diamond',quantity:'10'},
  ]})),
});
const levels='absolute_card_level_sum_by_card_id',stage='absolute_card_level_limit_break',
  count='increment_card_level_limit_break_count',work='increment_work_finish_count';
const index=memberMissions({categories:[{groups:[{memberId:owner,missions:[
  mission(levels,[10,20,30]),mission(stage,[1,2]),mission(count,[1,2]),mission(work,[1,5,10,30]),
  mission('absolute_character_level',[10,20]),
  {...mission('secret',[1]),viewCondition:'cd-hidden-mission'},
]}]}]});
const card=manifest.cards.find(c=>accountManifest.cardParameterProfiles[c.id]?.characterId===owner&&c.rarity===3)!;
function data(level=19){
  return {currentDataVersion:1,account:{unlockedCharacterIds:[owner]},achievementProgressKnown:false,
    achievementProgress:{} as Record<string,{progress:string,rewardReceivedThresholds:string[]}>,
    cardOwnership:{[card.id]:true},cards:{[card.id]:{level,trainingStage:0,expIntoLevel:13}}};
}
const row=(progress:number,...claims:number[])=>({progress:String(progress),rewardReceivedThresholds:claims.map(String)});
const advice=(profile:ReturnType<typeof data>,stock={})=>memberOpportunities(profile,index,[],stock).get(owner);
const allStock=Object.fromEntries(game.resourceKeys.map(k=>[k,1e8]));

describe('Overview level guide',()=>{
  it('uses only invited members below the target and never changes ranks or progress',()=>{
    const ranks=new Map([[owner,12]]),boards={[owner]:{characterExp:String(progression[12].experience-1)}};
    const [build]=levelBuilds(members,ranks,boards,new Map(),guide,null);
    expect(build).toMatchObject({rank:12,target:13,known:true,needed:1,nextExp:1,
      points:progression[12].cumulativeBoardPoints-progression[11].cumulativeBoardPoints});
    expect(levelBuilds(members,ranks,boards,new Map(),guide,{level:12})).toEqual([]);
    expect(levelBuilds(members,ranks,boards,new Map(),guide,{level:19})).toHaveLength(1);
    expect([...ranks]).toEqual([[owner,12]]);
    expect(boards[owner].characterExp).toBe(String(progression[12].experience-1));
  });
  it('labels missing or stale EXP after a manual rank change as an upper bound',()=>{
    for(const board of [{},{characterExp:'0'},{characterExp:'999'}]){
      const [b]=levelBuilds(members,new Map([[owner,12]]),{[owner]:board},new Map(),guide,null);
      expect(b.known).toBe(false);
      expect(b.needed).toBe(progression[12].experience-progression[11].experience);
    }
  });
  it('counts each unclaimed EXP reward once, skips unknown, hidden and circular tasks',()=>{
    const p=data();
    expect(advice(p)).toMatchObject({tasks:[],training:[],claim:0});
    p.achievementProgress[missionId(work)]=row(10,1);
    p.achievementProgress[missionId('secret')]=row(9);
    p.achievementProgress[missionId('absolute_character_level')]=row(9);
    const a=advice(p);
    expect(a.claim).toBe(2);
    expect(a.tasks).toHaveLength(1);
    expect(a.tasks[0]).toMatchObject({target:30,value:10});
    const ranks=new Map([[other,12],[owner,12]]);
    const [best]=levelBuilds(members,ranks,{[owner]:{characterExp:'31'},[other]:{characterExp:'32'}},
      new Map([[owner,a]]),guide,null);
    expect(best.member.id).toBe(owner);
    expect(best.actions).toHaveLength(1);
    expect(best.actions[0].kind).toBe('claim');
    expect(best.alternative).toBeFalsy();
  });
  it('prices partial card EXP and holds back Planner materials and exchange inputs',()=>{
    const p=data(),price=manifest.cumulativeExperience[19]-manifest.cumulativeExperience[18]-13;
    p.achievementProgress[missionId(levels)]=row(19,10);
    const stock={lessonPoints:price+100,cuteBeads:130,megaSphereCoin:300};
    const supply={costs:{lessonPoints:{need:100},cuteBeads:{need:50}},
      conversions:[{inputs:[{key:'cuteBeads',quantity:30}],feeKey:'megaSphereCoin',fee:200}]};
    const spare=spareMaterials(stock,supply);
    expect(spare).toMatchObject({lessonPoints:price,cuteBeads:50,megaSphereCoin:100});
    expect(advice(p,spare).training[0]).toMatchObject({level:20,exp:1,costs:{lessonPoints:{need:price}}});
    expect(advice(p,{lessonPoints:price-1}).training).toEqual([]);
    expect(stock.lessonPoints).toBe(price+100);
    p.achievementProgress[missionId(levels)]=row(18,10);
    expect(advice(p,allStock).training).toEqual([]);
  });
  it('counts only funded exchanges and the allocated part of a jar toward reserved steps',()=>{
    const jar='item-selectable_reward_box-item-card_limit_break-attribute_1-100';
    const row=(item:string,value:number)=>({item,type:item,tier:0,value});
    const budget=(coins:number)=>{
      const stock={cuteBeads:0,cuteCrystals:0,megaSphereCoin:coins};
      const supply=plannerSupply({inventory:[row(jar,1),row('megaSphereCoin',coins)],
        custom_items:[row('cuteBeads',40),row('cuteCrystals',9)]});
      return spareMaterials(stock,supply);
    };
    expect(budget(200)).toMatchObject({cuteBeads:0,cuteCrystals:0,megaSphereCoin:0});
    expect(budget(199).cuteCrystals).toBe(-9);
  });
  it('quotes the level cap and both SP achievements for the same training exactly once',()=>{
    const p=data(20);
    p.achievementProgress[missionId(stage)]=row(0);
    p.achievementProgress[missionId(count)]=row(0);
    p.achievementProgress[missionId(levels)]=row(20,10,20);
    const before=JSON.stringify(p);
    const {training}=advice(p,allStock);
    expect(training).toContainEqual(expect.objectContaining({level:20,asc:1,exp:2}));
    expect(training).toContainEqual(expect.objectContaining({level:30,asc:1,exp:3}));
    expect(advice(p,{...allStock,hologold:0}).training).toEqual([]);
    expect(JSON.stringify(p)).toBe(before);
  });
  it('uses the card’s own Level and SP reservation once, without borrowing from other goals',()=>{
    const p=data();
    p.achievementProgress[missionId(levels)]=row(19,10);
    p.achievementProgress[missionId(count)]=row(0);
    const price=manifest.cumulativeExperience[19]-manifest.cumulativeExperience[18]-13;
    const goals=[{type:'character' as const,character:card.id,current:{level:19,asc:0,expIntoLevel:13},goal:{level:20,asc:0}},
      {type:'trace' as const,character:card.id,sp:{current:0,goal:1}}];
    const quote=(lessons:number,gold:number)=>{
      const stock={...allStock,lessonPoints:lessons,hologold:gold};
      const inventory=Object.entries(stock).map(([item,value])=>({type:item,item,tier:0,value}));
      const planned=new Map();
      const supply=plannerSupply({goals,inventory,custom_items:[{item:'lessonPoints',type:'lessonPoints',tier:0,value:3}]},planned);
      return memberOpportunities(p,index,goals,spareMaterials(stock,supply),planned).get(owner).training;
    };
    const fee=game.rulesFor(card.id).trainingStages[0].cost.hologold;
    expect(quote(price+3,fee)).toContainEqual(expect.objectContaining({level:20,asc:1,planned:true,exp:2}));
    expect(quote(price+3,fee-1).map((a:{asc:number})=>a.asc)).toEqual([0]);
    expect(quote(price+2,fee)).toEqual([]);
  });
  it('avoids excess training after a nearby achievement and leaves paid alternatives optional',()=>{
    const p=data(20);
    p.achievementProgress[missionId(count)]=row(0);
    p.achievementProgress[missionId(levels)]=row(20,10,20);
    p.achievementProgress[missionId(work)]=row(4,1);
    const recommend=(exp:number)=>levelBuilds(members,new Map([[owner,12]]),{[owner]:{characterExp:String(exp)}},
      new Map([[owner,advice(p,allStock)]]),guide,null)[0];
    const two=recommend(31);
    expect(two.actions.map((a:{kind:string})=>a.kind)).toEqual(['task','train']);
    expect(two.actions[1]).toMatchObject({asc:1,level:20,exp:1});
    const one=recommend(32);
    expect(one.actions).toHaveLength(1);
    expect(one.alternative.kind).toBe('train');
  });
});
