import {formatNumber} from './regional-formats.js';
import {referenceCardStats} from './reference-rating-math.js';

const attrs={1:'Cute',2:'Pure',3:'Happy'};
const statLabels={performance:'Performance',technique:'Technique',sense:'Sense',all:'All stats',activeChance:'Activation rate'};
const names={passive:'Passive',special:'Special',active:'Active'};
const clean=text=>text?.replace(/\[\/?(?:attribute(?:=[^\]]+)?|highlight)\]/gi,'').trim()??'';
const percent=n=>'+'+formatNumber(n)+'%';

/** Build once alongside the active catalog. Never transfer chart data or the scoring pack to the view. */
export function cardFitIndex(data,resources){
  const groupNames=Object.fromEntries((resources?.account?.groups??[]).map(g=>[g.id,g.name]));
  const leaders={},cards={},outfits={};
  for(const [id,look] of Object.entries(data.costumes)){
    const cardId=look.cardId??look.id?.replace(/^live_leader_skill-/,'');
    if(cardId)outfits[cardId]={id,name:look.name,description:clean(look.description)};
  }
  const raw=resources?.data;
  for(const c of data.cards){
    const {id,characterId,character,attribute,groupingIds=[],maxLevel,maxBloom,baseTotals,weights,bloomBoosts}=c;
    const groups=c.groups??(c.group?[c.group]:[]);
    groupingIds.forEach((key,i)=>{if(groups[i])groupNames[key]??=groups[i].name;});
    leaders[characterId]={characterId,character,groupingIds};
    const gameCard=raw?.cards[id];
    const skills={};
    for(const kind of Object.keys(names)){
      const skill=c[kind];
      if(!skill?.levels?.length)continue;
      // The scoring projection deliberately drops healing and judgement effects.
      // Use the complete game text on those levels instead of showing a zero bonus.
      const original=gameCard&&raw[kind+'Skills'][gameCard[kind+'SkillId']];
      const levels=skill.levels.map((level,i)=>{
        const source=original?.levels[i];
        const useText=source&&(c.unreviewedSkills?.includes(kind)||kind!=='passive'&&
          source.branches.some(b=>raw.activeEffects[b.effectGroupId]?.some(e=>['JUDGEMENT_ENHANCE','LIFE_RECOVERY'].includes(e.type))));
        return useText&&source.description?{...level,fullText:clean(source.description)}:level;
      });
      skills[kind]={bloomUnlock:skill.bloomUnlock,levels};
    }
    cards[id]={characterId,character,attribute,groupingIds,maxLevel,maxBloom,baseTotals,weights,bloomBoosts,
      ...skills,outfit:outfits[id],connect:data.connects?.[id]};
  }
  return {groupNames,leaders,cards};
}

function requirement(index,members,leader,effect,prefix){
  const type=effect[prefix+'Type'],attr=effect[prefix+'Attr'],group=effect[prefix+'Grouping'];
  const threshold=effect[prefix+'Threshold'];
  if(type==='LEADER_GROUPING'){
    return {label:(index.groupNames[group]??'Group')+' leader',matches:leader?[leader]:[],
      met:leader?leader.groupingIds.includes(group):null};
  }
  if(!type||!threshold)return null;
  if(type==='COMBO')return {label:formatNumber(threshold)+'+ combo'};
  if(type==='LIFE_GTE'||type==='LIFE_LTE')return {label:formatNumber(threshold)+' LIFE or '+(type==='LIFE_GTE'?'higher':'lower')};
  if(type!=='GROUPING'&&type!=='ATTRIBUTE')return null;
  const matches=members.filter(c=>group?c.groupingIds.includes(group):c.attribute===attr);
  const label=group?index.groupNames[group]:attrs[attr];
  return {label:`${matches.length} ${label??'matching'} ${matches.length===1?'member':'members'} · ${threshold} required`,
    condition:`${threshold}+ ${label??'matching'} members`,matches,met:matches.length>=threshold};
}

function passiveEffects(level){
  if(!level)return [];
  // Both catalog formats may have multiple effects at the same Bloom stage.
  return [level,...(level.additionalEffects??level.extra??[])].flatMap(effect=>[
    ...(effect.value?[effect]:[]),
    ...(effect.actRateUp?[{...effect,stat:'activeChance',value:effect.actRateUp}]:[]),
  ]);
}

function passiveRows(index,members,card,level,gate){
  if(level?.fullText)return [{text:level.fullText,gate:gate(level,'gate')}];
  return passiveEffects(level).map(p=>{
    const {targetType:type,targetCount:n,targetGrouping:group,targetAttr:attr}=p;
    const targets=members.filter(c=>type==='ALL'||(type==='SELF'&&c===card)||
      (type==='ATTRIBUTE'&&c.attribute===attr)||(type==='CHARACTER_GROUPING'&&c.groupingIds.includes(group)));
    const label=group?index.groupNames[group]:attrs[attr];
    const who=type==='SELF'?card.character:type==='ALL'&&!n?'the team':
      [n??'all',label,n===1?'member':'members'].filter(Boolean).join(' ');
    return {label:statLabels[p.stat]??'Score support',amount:percent(p.value),who,gate:gate(p,'gate'),targets};
  });
}

function liveSkill(level,special,gate){
  if(!level)return null;
  const timer=!special&&level.cooldown?`${formatNumber(level.prob)}% base chance every ${formatNumber(level.cooldown)}s`:null;
  if(level.fullText)return {text:timer?level.fullText.replace(/ Every [\d.]+s with .*?chance\./,''):level.fullText,
    timer,condition:gate(level,'gate'),upgrade:gate(level,'support')};
  const duration=level.duration?' for '+formatNumber(level.duration)+'s':'';
  const condition=gate(level,'gate');
  const upgrade=gate(level,'up');
  const clauses=[];
  const conditional=(label,value,rule)=>{
    const when=rule?.condition??rule?.label;
    return label+' '+percent(value)+(when?' with '+when:'');
  };
  const main=special?'Score support':'Score';
  if(level.scoreUp)clauses.push(conditional(main,level.scoreUp,condition)+duration);
  if(level.upScoreUp)clauses.push(conditional(clauses.length?'or':main,level.upScoreUp,upgrade)+(clauses.length?'':duration));
  if(level.actRateUp)clauses.push(conditional('Activation rate',level.actRateUp,gate(level,'actRateUp')));
  if(level.support)clauses.push(conditional('Score support',level.support,gate(level,'support')));
  const text=clauses.join('. ').replace('. or ', ', or ');
  // A gated skill with no base score is inactive when the requirement fails.
  return {text:text?text+'.':'Effect unavailable',timer,condition:condition??(!level.scoreUp?upgrade:null),
    upgrade:upgrade??gate(level,'actRateUp')??gate(level,'support')};
}

function skillAt(skill,bloom){
  return skill?.levels[skill.bloomUnlock&&bloom>=skill.bloomUnlock?skill.levels.length-1:0];
}
const connectAt=(connect,bloom)=>connect?.levels[connect.level2Bloom&&bloom>=connect.level2Bloom?1:0]?.permil;

function nextBloom(card,bloom,stats,level,gate){
  const stage=bloom+1;
  if(stage>card.maxBloom)return null;
  const changes=[];
  const delta=(name,from,to,fmt=percent)=>{
    if(from!==to&&Number.isFinite(from)&&Number.isFinite(to))changes.push(name+' '+fmt(from)+' → '+fmt(to));
  };
  if(card.bloomBoosts[stage]!==card.bloomBoosts[bloom]){
    const after=referenceCardStats(card,level,stage);
    const total=obj=>obj.performance+obj.sense+obj.technique;
    delta('Card total',total(stats),total(after),formatNumber);
  }
  for(const [key,label] of Object.entries(names)){
    if(card[key]?.bloomUnlock!==stage)continue;
    const from=skillAt(card[key],bloom),to=skillAt(card[key],stage);
    if(!to||!from)continue;
    if(to.fullText){changes.push(label+' · '+to.fullText);continue;}
    if(key==='passive'){
      const previous=passiveEffects(from);
      passiveEffects(to).forEach((effect,i)=>delta('Passive · '+(statLabels[effect.stat]??'Score support'),previous[i]?.value,effect.value));
    }else{
      const start=changes.length;
      for(const [k,title] of [['scoreUp',key==='active'?'Score':'Score support'],['upScoreUp','Conditional boost'],
        ['actRateUp','Activation rate'],['support','Score support'],['prob','Base chance'],['duration','Duration'],['cooldown','Interval']]){
        const unit=k==='duration'||k==='cooldown'?v=>formatNumber(v)+'s':percent;
        delta(label+' · '+title,from[k],to[k],unit);
      }
      if(start===changes.length)changes.push(label+' · '+liveSkill(to,key==='special',gate).text);
    }
  }
  delta('Connect',connectAt(card.connect,bloom),connectAt(card.connect,stage),v=>percent(v/10));
  return changes.length?{stage,changes}:null;
}

/** Only the clicked result supplies training, teammates, leader and outfit. */
export function teamCardFit(index,team,slot){
  const card=index?.cards[team.cardIds[slot]],entry=team.lineup?.[slot];
  if(!card||!Number.isInteger(entry?.level)||!Number.isInteger(entry.bloom))return null;
  const {level,bloom}=entry;
  const members=team.cardIds.map(id=>index.cards[id]).filter(Boolean);
  const gate=(effect,key)=>requirement(index,members,index.leaders[team.leaderChar],effect,key);
  const stats=referenceCardStats(card,level,bloom);
  const bonus=connectAt(card.connect,bloom);
  const passive=passiveRows(index,members,card,skillAt(card.passive,bloom),gate);
  const special=liveSkill(skillAt(card.special,bloom),true,gate);
  const active=liveSkill(skillAt(card.active,bloom),false,gate);
  const next=nextBloom(card,bloom,stats,level,gate);
  const outfit=card.outfit&&{...card.outfit,equipped:team.outfitId===card.outfit.id};
  const connect=Number.isFinite(bonus)?{amount:percent(bonus/10),extent:card.connect.extent}:null;
  return {stats,passive,special,active,next,outfit,connect};
}
