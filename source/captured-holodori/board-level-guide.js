import {accountCharactersById,amplifyBoardEffectValue,boardConnectAffectedNodeIds,boardEffectValueLimit,
  boardPointsForMemberLevel,boardTopology,minimumMemberLevelForBoardPoints,resolveBoardConnectEffect,
  resolveBoardNodes,shortestBoardActivationPath} from '../hololive/vendor/shared/account-data';
import {boardEffectKind,boardSongTrigger} from './game-optimizer-boards';
import {mobileBoardSongPercent,referenceBoardSongMatches,referenceSongBonus} from './reference-rating-math';

const scoring=new Set(['param','performance','technique','sense','paramPermil','performancePermil',
  'techniquePermil','sensePermil','paramGroup','activeEffect','activeChance','activeFreq','songBonus']);
const colors={leader:'red',card:'blue',support:'green',content:'yellow'};
const targetCache=new WeakMap();

function targets(owner){
  const nodes=resolveBoardNodes(owner);
  if(!targetCache.has(nodes))targetCache.set(nodes,nodes.flatMap(node=>{
    const kind=boardEffectKind(node.effect);
    return scoring.has(kind)?[{node,kind,branch:colors[node.type],group:node.effect.target?.groupId,
      trigger:boardSongTrigger(node.effect.passiveCondition)}]:[];
  }));
  return targetCache.get(nodes);
}

// Only price paths when a guide is visible. Include required sockets and non-scoring
// steps once, even if several bonuses or songs share the same route.
function scoringPath(owner,target){
  if(!target.steps){
    const nodes=resolveBoardNodes(owner),{byId}=boardTopology(nodes);
    const path=shortestBoardActivationPath(nodes,[],target.node.groupId,Infinity);
    target.steps=path?.nodeIds.map(id=>byId.get(id))??[];
  }
  return target.steps;
}

export function levelForPoints(owner,points){
  if(!accountCharactersById.has(owner)||!Number.isFinite(points)||points<0)return null;
  const level=minimumMemberLevelForBoardPoints(owner,points);
  return boardPointsForMemberLevel(owner,level)>=points?level:null;
}

function capacity(owner,include){
  const seen=new Set(),costs=new Map();
  let points=0,dreamRank=0;
  for(const path of targets(owner)){
    if(!include(path))continue;
    for(const step of scoringPath(owner,path)){
      if(seen.has(step))continue;
      seen.add(step);
      dreamRank=Math.max(dreamRank,step.unlockPlayerLevel??0,step.viewPlayerLevel??0);
      const color=colors[step.type]??path.branch;
      costs.set(color,(costs.get(color)??0)+step.boardPointCost);
      points+=step.boardPointCost;
    }
  }
  return {points,level:points?levelForPoints(owner,points):null,costs,dreamRank};
}

export function boardLevelGuide(owner){
  const roles=[
    ['Leader + own card','Leader + card','red',['red','blue','green','yellow']],
    ['Leader only','Leader only','red',['red','green','yellow']],
    ['Team member','On team','blue',['blue','green','yellow']],
    ['Off team · singer','Off-team singer','yellow',['green','yellow']],
    ['Off team · support','Off-team support','green',['green']],
  ];
  return roles.map(([label,heading,color,branches])=>{
    const full=path=>branches.includes(path.branch);
    const solo=path=>full(path)&&(!path.trigger?.singerType||path.trigger.singerType==='SOLO');
    return {label,heading,color,one:capacity(owner,solo).level,all:capacity(owner,full).level};
  });
}

// The roster shares four layouts. Price each layout and level ladder once,
// keeping the level that covers the role on any of them.
export function overviewBoardLevels(){
  const layouts=new Set(),roles=[];
  for(const {id,boardTemplateId,levelGroupId} of accountCharactersById.values()){
    const key=boardTemplateId+'/'+levelGroupId;
    if(layouts.has(key))continue;
    layouts.add(key);
    boardLevelGuide(id).forEach((row,i)=>{
      if(!roles[i])roles[i]=row;
      else for(const field of ['one','all']){
        roles[i][field]=roles[i][field]==null||row[field]==null?null:Math.max(roles[i][field],row[field]);
      }
    });
  }
  return roles;
}

// Resolve the original result's charts, never the song currently in the form.
// Separate rating and Challenge rows take precedence over a merged search.
function guideSongs(team,group,context,songs){
  if(context.objective==='unitScore')return [];
  const charts=group?.songId?[group]:team.scoringCharts?.length?team.scoringCharts:
    team.ratingSongs?.length?team.ratingSongs:context.charts;
  if(charts?.length){
    const ids=new Set(charts.map(c=>c.songId));
    return songs.filter(song=>ids.has(song.id));
  }
  if(context.objective!=='score')return [];
  return songs.filter(song=>song.charts.some(chart=>chart.seconds>0&&
    (!context.pc||!chart.gameOnly||chart.pcEstimate)&&
    (!context.anyDiffTypes?.length||context.anyDiffTypes.includes(chart.difficulty))&&
    chart.difficultyLevel>=(context.anyDiffMin??0)&&chart.difficultyLevel<=(context.anyDiffMax??Infinity)));
}

function formation(team,group,context,index,songs,branches){
  const cards=team.cardIds.map(id=>index.cards[id]).filter(Boolean);
  const groups=new Set(cards.flatMap(c=>c.groupingIds));
  const selected=guideSongs(team,group,context,songs);
  const data={};
  const matches=new Map(),leader=team.leaderChar,members=new Set(cards.map(c=>c.characterId));
  const matching=(owner,trigger)=>{
    if(trigger.type==='MUSIC_CHARACTER_GROUPING')data.cards??=Object.values(index.cards);
    const key=owner+JSON.stringify(trigger);
    if(!matches.has(key))matches.set(key,selected.filter(song=>referenceBoardSongMatches(trigger,owner,{song,data})));
    return matches.get(key);
  };
  const applies=(owner,{branch,group,trigger})=>{
    if(!branches.includes(branch)||branch==='red'&&leader!==owner||branch==='blue'&&!members.has(owner)||group&&!groups.has(group))return false;
    return !trigger||matching(owner,trigger).length>0;
  };
  return {cards,leader,members,applies,matching};
}

const songLabels={SOLO:'Solo song',GROUP:'Unit song',ALL:'Group song'};
export function lineupBoardGuide(owner,team,group,context,index,songs,branches){
  const lineup=formation(team,group,context,index,songs,branches);
  const leader=lineup.leader===owner,onTeam=lineup.members.has(owner);
  const matches=new Set();
  const result=capacity(owner,path=>{
    if(!lineup.applies(owner,path))return false;
    if(path.trigger?.singerType)matches.add(path.trigger.singerType);
    return true;
  });
  const types=Object.keys(songLabels).filter(key=>matches.has(key));
  const role=leader?(onTeam?'Leader + own card':'Leader only'):onTeam?'Team member':'Off team';
  return {...result,role,songLabels:types.map(key=>songLabels[key])};
}

// Include unchanged Boards and Connect boosts when checking the two shared limits.
// As in the scorer, the last socket covering a node takes precedence.
function bonusRoom(lineup,boards,team,context){
  const grouped=new Map(),bySong=new Map();
  for(const [owner,board] of Object.entries(boards)){
    if(!board?.nodes.length||!accountCharactersById.has(owner))continue;
    const active=new Set(board.nodes),nodes=resolveBoardNodes(owner),coverage=new Map();
    for(const [slot,id] of Object.entries(board.cards)){
      const connect=resolveBoardConnectEffect(id,team.boardCards?.[id]??context.connectPool?.[id]??0);
      if(connect)for(const key of boardConnectAffectedNodeIds(nodes,slot,connect))coverage.set(key,connect.effectPermilUp);
    }
    for(const {node,kind,group,trigger} of targets(owner)){
      if(!active.has(node.groupId))continue;
      const boost=coverage.get(node.groupId)??0;
      if(kind==='paramGroup'){
        grouped.set(group,(grouped.get(group)??0)+amplifyBoardEffectValue(node.effect.value,boost));
      }else if(kind==='songBonus'){
        const value=node.effect.value;
        const effect={kind,value:value*(1+boost/1000),mobileSongPercent:mobileBoardSongPercent(value,boost)};
        for(const song of lineup.matching(owner,trigger)){
          if(!bySong.has(song))bySong.set(song,[]);
          bySong.get(song).push(effect);
        }
      }
    }
  }
  const totals=lineup.cards.map(card=>card.groupingIds.reduce((n,id)=>n+(grouped.get(id)??0),0));
  return (owner,{kind,node,group,trigger})=>{
    const cap=boardEffectValueLimit(node.effect.type)??Infinity;
    if(kind==='paramGroup')return lineup.cards.some((c,i)=>c.groupingIds.includes(group)&&totals[i]<cap);
    const ctx={options:context,data:{boardLimits:{songBonus:cap}}};
    return lineup.matching(owner,trigger).some(song=>referenceSongBonus(ctx,bySong.get(song)??[],lineup.leader)<cap);
  };
}

// The selected plan takes priority. Otherwise quote the nearest useful addition
// in isolation, with no new resets or changes to the selected layout.
export function boardLevelSteps(team,group,context,index,guide,boards,quote,dreamRank){
  const {limits,imported,refundResets}=context.boardBudget;
  let lineup,hasRoom;
  return (owner,current,spent,allowMore=true)=>{
    if(!Number.isInteger(current)||current<1||!Number.isFinite(spent)||!accountCharactersById.has(owner))return null;
    const needed=levelForPoints(owner,spent);
    if(needed>current)return {required:true,level:needed,delta:needed-current,points:spent};
    const board=boards[owner];
    if(!needed||!allowMore||!quote?.fits||!board||context.boardProtection?.[owner]==='locked')return null;
    const available=boardPointsForMemberLevel(owner,current);
    if(available>=boardPointsForMemberLevel(owner,Infinity))return null;
    lineup??=formation(team,group,context,index,guide.songs,guide.branches);
    const nodes=resolveBoardNodes(owner),{byId}=boardTopology(nodes),active=new Set(board.nodes);
    let next=null;
    for(const target of targets(owner)){
      const {node,kind,branch}=target;
      // Extra timing or probability alone is not proof of a better skill window.
      if(active.has(node.groupId)||kind==='activeFreq'||kind==='activeChance'||!lineup.applies(owner,target))continue;
      const path=shortestBoardActivationPath(nodes,active,node.groupId,dreamRank);
      if(!path)continue;
      const points=spent+path.boardPointCost;
      if(points<=available||next&&points>=next.points)continue;
      const level=levelForPoints(owner,points);
      if(!level)continue;
      if(!limits.infiniteMaterials){
        const cost={};
        for(const id of path.nodeIds){
          if(!refundResets&&imported[owner]?.nodes.includes(id))continue;
          for(const {resource,quantity} of byId.get(id).costs)cost[resource]=(cost[resource]??0)+quantity;
        }
        if(Object.keys(cost).some(key=>cost[key]>(quote.remaining[key]??0)))continue;
      }
      if(kind==='paramGroup'||kind==='songBonus'){
        hasRoom??=bonusRoom(lineup,boards,team,context);
        if(!hasRoom(owner,target))continue;
      }
      next={required:false,level,delta:level-current,points,branch};
    }
    return next;
  };
}
