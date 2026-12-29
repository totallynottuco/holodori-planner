import {accountManifest,memberLevelProgression} from '../hololive/vendor/shared/account-data';
import {currentAchievementProgress,currentOwnedCards} from './current-account';
import {game,rawCharacterCosts} from './game';

const levelSum='absolute_card_level_sum_by_card_id';
const trainingCount='increment_card_level_limit_break_count';
const bestStage='absolute_card_level_limit_break';

// Keep only member EXP tiers. The shared catalog is immutable and can be reused
// across profiles, but progress, claims and material balances are always local.
export function memberMissions(catalog){
  const groups=new Map();
  for(const category of catalog.categories)for(const group of category.groups){
    if(!group.memberId||group.viewCondition==='cd-hidden-mission')continue;
    const missions=[];
    for(const mission of group.missions){
      if(mission.viewCondition)continue;
      const tiers=[];
      for(const {target,rewards} of mission.tiers){
        const exp=rewards.reduce((n,r)=>n+(r.id==='character-exp'?Number(r.quantity):0),0);
        if(exp>0)tiers.push({target:Number(target),exp});
      }
      if(tiers.length)missions.push({id:mission.id,key:mission.id.split(group.memberId+'-').at(-1),
        title:(mission.title||mission.description).replace(/<[^>]*>/g,''),tiers});
    }
    groups.set(group.memberId,missions);
  }
  return Object.freeze(groups);
}

export function spareMaterials(inventory,supply){
  const available={...inventory};
  // Keep deficits signed until the matching card's reservation is credited.
  // Clamping early could make an underfunded goal appear fully paid.
  const reserve=(key,n)=>{available[key]=(available[key]??0)-n;};
  for(const [key,cost] of Object.entries(supply.costs))reserve(key,cost.need);
  for(const conversion of supply.conversions){
    for(const {key,quantity} of conversion.inputs)reserve(key,quantity);
    reserve(conversion.feeKey,conversion.fee);
  }
  // The Planner may already be supplying a reserved step from jars or a
  // funded exchange. Credit only allocated units, never a pending trade or
  // hypothetical leftovers from a bundle the user has not opened.
  for(const [key,jar] of Object.entries(supply.jars??{})){
    available[key]=(available[key]??0)+jar.covered+(jar.forExchange??0);
  }
  for(const [key,quantity] of Object.entries(supply.exchangeOutput??{})){
    const deficit=Math.max(0,(supply.costs[key]?.need??0)-(inventory[key]??0)-(supply.jars?.[key]?.covered??0));
    available[key]=(available[key]??0)+Math.min(quantity,deficit);
  }
  return available;
}

function ownedByMember(profile,goals,byCard){
  const index=new Map(),current=new Map(goals.filter(g=>g.type==='character').map(g=>[g.character,g.current]));
  for(const {cardId:id,level,levelLimitBreakCount} of currentOwnedCards(profile,goals)){
    const card=game.getCard(id),owner=accountManifest.cardParameterProfiles[id]?.characterId;
    if(!card||!owner||level<1||level>game.rulesFor(id).maxLevel)continue;
    const saved=current.get(id)??profile.cards[id];
    const asc=Math.max(levelLimitBreakCount,game.minimumStage(id,level));
    const item={id,name:card.cardName,level,asc,reserved:byCard?.get(id),expIntoLevel:saved?.level===level?saved.expIntoLevel:0};
    if(!index.has(owner))index.set(owner,[]);
    index.get(owner).push(item);
  }
  return index;
}

// Quote one alternative at a time. Award all crossed tiers for the same
// action, but never use a stale card total to predict an achievement.
function trainingOptions(cards,track,spare){
  if(!cards.length)return [];
  const sum=cards.reduce((n,c)=>n+c.level,0),peak=Math.max(...cards.map(c=>c.asc));
  const levels=track.get(levelSum),stage=track.get(bestStage);
  const totalSP=cards.reduce((n,c)=>n+c.asc,0);
  const count=track.get(trainingCount)?.value===totalSP?track.get(trainingCount):null;
  const gap=levels?.value===sum?levels.tiers[0].target-sum:0;
  const options=[];
  for(const card of cards){
    const rules=game.rulesFor(card.id);
    const cap=rules.trainingStages.find(t=>t.stage===card.asc)?.levelCap??rules.initialLevelCap;
    const next=rules.trainingStages.find(t=>t.stage===card.asc+1);
    const quote=(level,asc)=>{
      const expFrom=(mission,value)=>mission?.tiers.reduce((n,t)=>n+(t.target<=value?t.exp:0),0)??0;
      const exp=(levels?.value===sum?expFrom(levels,sum+level-card.level):0)
        + (count?expFrom(count,count.value+asc-card.asc):0)
        + (stage?.value===peak?expFrom(stage,asc):0);
      if(!exp)return;
      const costs=rawCharacterCosts({},{
        type:'character',character:card.id,current:card,goal:{level,asc},
      },card.asc);
      const entries=Object.entries(costs);
      // Level and SP are sequential. A planned step on this exact card can
      // use its reservation, while all other goals and exchanges remain held.
      const reserved=key=>card.reserved?.[key]?.need??0;
      const funds=key=>(spare[key]??0)+reserved(key);
      if(!entries.length||entries.some(([key,c])=>!(c.need<=funds(key))))return;
      const planned=entries.every(([key,c])=>c.need<=reserved(key));
      const share=entries.reduce((n,[key,c])=>n+c.need/funds(key),0);
      options.push({kind:'train',exp,card,level,asc,cap,costs,share,planned});
    };
    if(gap&&card.level+gap<=(next?.levelCap??cap))quote(card.level+gap,card.asc+Number(card.level+gap>cap));
    if(next&&(count||stage))quote(cap,next.stage);
  }
  return options;
}

// A play, a score threshold and a material purchase aren't interchangeable.
// Keep the raw progress visible and prefer nearby repeatable actions.
function taskPriority(key,value,target){
  const left=target-value;
  if(key.startsWith('increment_live_play_count')||key==='increment_work_finish_count'
    ||key==='absolute_park_talk_free_unique_count')return left<=3?0:1;
  if(key.startsWith('increment_live_clear_count'))return 1;
  if(key==='absolute_skill_tree_release_count'||key.includes('score')||key.includes('evaluation_value'))
    return value/target>=.9?1:2;
  return 2;
}

function opportunities(missions,rows,known,cards,spare){
  const ready=[],tasks=[],track=new Map();
  for(const {id,key,title,tiers} of missions){
    const row=rows[id];
    if(!row&&!known)continue;
    const value=Number(row?.progress??0);
    if(!Number.isSafeInteger(value)||value<0)continue;
    const claimed=new Set((row?.rewardReceivedThresholds??[]).map(Number));
    const future=[];
    for(const tier of tiers){
      if(claimed.has(tier.target))continue;
      if(value>=tier.target)ready.push({...tier,title});
      else future.push(tier);
    }
    if(!future.length)continue;
    if([levelSum,trainingCount,bestStage].includes(key)){
      track.set(key,{value,tiers:future});
      continue;
    }
    if(!title||key==='absolute_character_level'||key==='increment_character_get_count'
      ||key.includes('card_')||key==='absolute_costume_get_count')continue;
    const {target,exp}=future[0];
    tasks.push({kind:'task',key,title,value,target,exp,priority:taskPriority(key,value,target)});
  }
  tasks.sort((a,b)=>a.priority-b.priority||
    (!a.priority?(a.target-a.value)-(b.target-b.value):0)||b.value/b.target-a.value/a.target||a.target-b.target);
  return {ready,claim:ready.reduce((sum,t)=>sum+t.exp,0),tasks,training:trainingOptions(cards,track,spare)};
}

export function memberOpportunities(profile,missions,goals,spare,byCard){
  const cards=ownedByMember(profile,goals,byCard),rows=currentAchievementProgress(profile);
  return new Map(profile.account.unlockedCharacterIds.map(id=>[id,
    opportunities(missions.get(id)??[],rows,profile.achievementProgressKnown,cards.get(id)??[],spare)]));
}

export function levelBuilds(members,ranks,boards,opportunities,roles,selected){
  const targets=[...new Set(roles.flatMap(r=>[r.one,r.all]).filter(Number.isInteger))].sort((a,b)=>a-b);
  const builds=[];
  for(const member of members){
    const rank=ranks.get(member.id);
    if(!rank)continue;
    const target=selected?.level??targets.find(l=>l>rank);
    if(!target||target<=rank)continue;
    const progression=memberLevelProgression(member.id);
    const from=progression[rank-1],to=progression[target-1],next=progression[rank];
    if(!from||!to||!next)continue;
    const current=Number(boards[member.id]?.characterExp);
    const known=Number.isSafeInteger(current)&&current>=from.experience&&current<next.experience;
    const exp=known?current:from.experience;
    const needed=to.experience-exp,nextExp=next.experience-exp;
    const {claim=0,ready=[],tasks=[],training=[]}=opportunities.get(member.id)??{};
    const actions=[];
    if(claim)actions.push({kind:'claim',exp:claim,ready});
    let left=needed-claim;
    const add=action=>{
      if(!action||left<=0||actions.length>=4)return;
      actions.push(action);
      left-=action.exp;
    };
    for(const task of tasks)if(!task.priority)add(task);
    // Price only the EXP still missing after short, no-material tasks. If
    // they already cover the goal, show training as an alternative instead.
    const gap=left>0?left:needed-claim;
    const train=gap>0?[...training].sort((a,b)=>Math.min(gap,b.exp)-Math.min(gap,a.exp)
      ||Number(b.planned)-Number(a.planned)||a.share-b.share)[0]:null;
    const alternative=left<=0&&gap>0?(train??tasks.find(task=>!actions.includes(task)&&task.priority<=1)):null;
    add(train);
    for(const task of tasks)if(task.priority)add(task);
    const nearby=actions.filter(a=>a.kind!=='task'||!a.priority);
    const remaining=Math.max(0,needed-nearby.reduce((n,a)=>n+a.exp,0));
    const effort=nearby.reduce((n,a)=>n+(a.kind==='task'?a.target-a.value:0),0);
    builds.push({member,rank,target,known,needed,nextExp,actions,claim,remaining,effort,alternative,
      share:nearby.find(a=>a.kind==='train')?.share??0,
      points:to.cumulativeBoardPoints-from.cumulativeBoardPoints});
  }
  // Rank by reachable guide goals, then remaining effort. Never project a
  // claim or spend into the account or count a claimed reward again.
  const reach=b=>b.claim>=b.needed?0:b.remaining?3:b.share?2:1;
  return builds.sort((a,b)=>reach(a)-reach(b)||a.remaining-b.remaining
    || Math.max(0,a.nextExp-a.claim)-Math.max(0,b.nextExp-b.claim)
    || a.needed-b.needed||a.effort-b.effort||a.share-b.share
    || b.points-a.points||a.member.name.localeCompare(b.member.name));
}
