import {evaluateReferenceTeam,referenceBoardSongMatches,referenceChartBatch,referenceChartMatcher,referenceFormationKey,referenceRangeCharts,referenceSongBonus,withReferenceChart} from './reference-rating-math.js';
import {createTimelineMemo} from './reference-timeline-cache.js';
import {mobileRangeNotes,scoreMobileWindows} from './mobile-range-notes';

/** Preserve the frequency of each distinct Board trigger in the planning range.
 * Finalists are scored separately on every eligible chart. */
export function boardRangeCharts(data,{options,account,boardOpt}){
  const charts=referenceRangeCharts(data,options);
  const chartBudget=12;
  if(charts.length<=chartBudget)return charts.map(row=>({...row,weight:1/charts.length}));
  const owners=boardOpt.allInvited?Object.keys(data.boards):new Set([...Object.keys(account.ranks),...Object.keys(account.boards)]);
  const triggers=new Map();
  for(const owner of owners){
    const purchased=new Set(account.boards[owner]?.nodes);
    for(const node of data.boards[owner]??[]){
      if(!node.songTrigger||!purchased.has(node.id)&&(!boardOpt.branches.includes(node.branch)||
        (node.hide??0)>account.dreamRank||(node.lock??0)>account.dreamRank))continue;
      triggers.set(JSON.stringify([owner,node.songTrigger]),{owner,trigger:node.songTrigger});
    }
  }
  const conditions=[...triggers.values()],groups=new Map(),songKeys=new Map();
  for(const entry of charts){
    const {song}=entry;
    if(!songKeys.has(song)){
      const key=conditions.map(({owner,trigger})=>referenceBoardSongMatches(trigger,owner,{song,data})?'1':'0').join('');
      songKeys.set(song,key);
    }
    const key=songKeys.get(song);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(entry);
  }
  const representatives=[];
  for(const group of groups.values()){
    group.sort((a,b)=>a.chart.seconds-b.chart.seconds);
    const samples=Math.max(1,Math.round(chartBudget*group.length/charts.length));
    const stride=Math.ceil(group.length/samples);
    for(let i=0;i<group.length;i+=stride){
      const count=Math.min(stride,group.length-i);
      representatives.push({...group[i+Math.floor(count/2)],weight:count/charts.length});
    }
  }
  return representatives;
}

// All chart rows come from the same reference scorer. Accumulate the fields
// together, preserving chart order and division after the final sum.
export function averageChartRows(rows,weights){
  let score=0,maxScore=0,unitScore=0,deckPower=0,scoreUpPermil=0,activeUptime=0;
  let parameters=0,board=0,passive=0,memory=0,powerUp=0,leader=0,active=0,special=0,songBonus=0,eventBonus=0;
  for(let i=0;i<rows.length;i++){
    const row=rows[i],b=row.breakdown,w=weights?.[i]??1;
    score+=row.score*w; maxScore+=row.maxScore*w;
    unitScore+=row.unitScore*w; deckPower+=row.deckPower*w;
    scoreUpPermil+=row.scoreUpPermil*w; activeUptime+=row.activeUptime*w;
    parameters+=b.parameters*w; board+=b.board*w;
    passive+=b.passive*w; memory+=b.memory*w; powerUp+=b.powerUp*w;
    leader+=b.leader*w; active+=b.active*w; special+=b.special*w;
    songBonus+=b.songBonus*w; eventBonus+=b.eventBonus*w;
  }
  const n=weights?1:rows.length;
  return {...rows[0],score:score/n,maxScore:maxScore/n,unitScore:unitScore/n,deckPower:deckPower/n,
    scoreUpPermil:scoreUpPermil/n,activeUptime:activeUptime/n,
    breakdown:{parameters:parameters/n,board:board/n,passive:passive/n,memory:memory/n,powerUp:powerUp/n,
      leader:leader/n,active:active/n,special:special/n,songBonus:songBonus/n,eventBonus:eventBonus/n}};
}

function noteScenario(context,table){
  return {...context.scenarios[0],seconds:table.seconds,slots:table.slots,notesBefore:table.notesBefore};
}

/** Use the same schedule and awards in a finalist's single-song drilldown.
 * One roll per Active check is shared by all note segments in its window. */
export function mobileRangeChartPreview(context,song,chart,order,outfit,leader,resources,towerBonusPermil=0){
  const table=mobileRangeNotes(resources,song,chart);
  if(!table)return null;
  const scenarios=[noteScenario(context,table)];
  let windows;
  const row=evaluateReferenceTeam({...context,scenarios},order,outfit,leader,false,null,value=>{windows=value;});
  const checks=new Map(windows.active.map((window,index)=>[window,index])),segments=[];
  const totals=scoreMobileWindows(table,windows,table.awards(row.deckPower,row.breakdown.songBonus,towerBonusPermil),(base,outcomes)=>{
    segments.push({base,outcomes:outcomes.map(({window,score})=>({check:checks.get(window),score}))});
  });
  const minimum=segments.reduce((sum,segment)=>sum+(segment.outcomes.find(({check})=>windows.active[check].p===1)?.score??segment.base),0);
  return {windows,...totals,sampler:{minimum,maximum:totals.maxScore,timeline:[],sample(runs,seed){
    const hits=new Uint8Array(windows.active.length);
    return Array.from({length:runs},()=>{
      for(let i=0;i<hits.length;i++){
        seed=(Math.imul(seed,1664525)+1013904223)>>>0;
        hits[i]=seed/4294967296<windows.active[i].p;
      }
      const score=segments.reduce((sum,segment)=>sum+(segment.outcomes.find(row=>hits[row.check])?.score??segment.base),0);
      return {score,count:1};
    });
  }}};
}

/** Apply the same range weights to projected per-note scores and any chart
 * available only as a reference curve. Screening never needs the note tables. */
function chartViews(context,charts,resources,towerBonusPermil,template=false){
  return charts.map(({song,chart})=>{
    const ctx=withReferenceChart(context,song,chart,template?[]:undefined),table=mobileRangeNotes(resources,song,chart);
    if(!table)return ctx;
    const scenarios=[noteScenario(ctx,table)];
    // A single order needs one award table per chart. For a sweep, hold
    // several power variants only for the current chart, then release them.
    const scores=new Map();
    let lastBonus,lastPower,awards,powers;
    return {...ctx,scenarios,screenScenarios:scenarios,
      beginOrders(){powers=new Map();},
      releaseAwards(){powers=awards=null;scores.clear();},
      noteTotals(key,power,bonus,windows){
        // The schedule key includes power, skill recipients and occupied SP
        // slots. A changed leader bonus invalidates both scores and awards.
        if(lastBonus!==bonus){
          lastBonus=bonus;
          scores.clear();
          awards=null;
          powers?.clear();
        }
        if(key!==null&&scores.has(key))return scores.get(key);
        if(!awards||lastPower!==power){
          lastPower=power;
          awards=powers?.get(power);
          if(!awards){
            awards=table.awards(power,bonus,towerBonusPermil);
            if(powers?.size<16)powers.set(power,awards);
          }
        }
        const result=scoreMobileWindows(table,windows(),awards,undefined,!!powers);
        if(template||key===null)return result;
        if(scores.size>=120)scores.clear();
        scores.set(key,result);
        return result;
      },
    };
  });
}

export function mobileChartEvaluator(context,charts,resources,towerBonusPermil=0){
  if(!charts)return (order,outfit,leader)=>evaluateReferenceTeam(context,order,outfit,leader);
  if(!charts.length)throw Error('No Mobile charts match this range.');
  const contexts=chartViews(context,charts,resources,towerBonusPermil);
  const perNote=contexts.reduce((n,view)=>n+Number(!!view.noteTotals),0);
  const batch=referenceChartBatch(contexts), indices=contexts.map((_,index)=>index);
  const finish=row=>({...row,chartCount:charts.length,...(resources?{rangeCoverage:{perNote,reference:charts.length-perNote}}:{})});
  const evaluate=(order,outfit,leader)=>finish(averageChartRows(batch(indices,order,outfit,leader)));
  evaluate.rows=(order,outfit,leader)=>batch(indices,order,outfit,leader);
  evaluate.orders=(orders,outfit,leader)=>{
    const sums=batch.orders(orders,outfit,leader);
    return sums.map(row=>{
      for(const field of ['score','maxScore','unitScore','deckPower','scoreUpPermil','activeUptime'])row[field]/=charts.length;
      for(const key of Object.keys(row.breakdown))row.breakdown[key]/=charts.length;
      return finish(row);
    });
  };
  return evaluate;
}

// A cost check keeps the finalist's five slots fixed. Most Any Song edits
// affect only one singer. Reuse the other chart scores if and only if their
// formation, effective song bonus and conditional effects are identical.
export function rangeCostScorer(charts,resources){
  const bySong=new Map();
  charts.forEach(({song},i)=>{
    if(!bySong.has(song))bySong.set(song,{song,indices:[],recent:[]});
    bySong.get(song).indices.push(i);
  });
  const groups=[...bySong.values()];
  let catalog,identity,match,views,timelines;
  return (ctx,order,outfit,leader)=>{
    const key=JSON.stringify([leader,outfit,ctx.options.pc,ctx.options.scoringMode,ctx.options.eventBonus,
      ctx.options.eventPoints,order.map(card=>[card.id,ctx.entry.get(card.id).bloom])]);
    if(catalog!==ctx.data||identity!==key){
      catalog=ctx.data;
      identity=key;
      match=referenceChartMatcher(catalog,groups);
      views=chartViews({data:catalog,options:ctx.options},charts,resources,0,true);
      timelines=createTimelineMemo(1024);
      for(const group of groups)group.recent.length=0;
    }
    const matching=match.effects(ctx),rows=new Array(charts.length),changed=[],modifiers=[],misses=[];
    let common;
    for(let i=0;i<groups.length;i++){
      const group=groups[i],effects=matching[i];
      // Songs without conditional stat effects share one effective formation.
      const conditional=effects.some(e=>e.kind!=='songBonus');
      let formation=conditional?undefined:common;
      if(!formation){
        formation=referenceFormationKey(ctx,order,outfit,leader,effects);
        if(!conditional)common=formation;
      }
      const bonus=referenceSongBonus(ctx,effects,leader);
      const {indices,recent}=group;
      const hit=recent.findIndex(entry=>entry.formation===formation&&entry.bonus===bonus);
      if(hit>=0){
        const entry=recent[hit];
        if(hit)recent.unshift(...recent.splice(hit,1));
        for(let j=0;j<indices.length;j++)rows[indices[j]]=entry.rows[j];
      }else{
        misses.push({group,formation,bonus});
        for(const index of indices){changed.push(index);modifiers.push(effects);}
      }
    }
    if(changed.length){
      const batch=referenceChartBatch(changed.map(i=>views[i]),ctx,modifiers);
      const scores=batch(changed.map((_,i)=>i),order,outfit,leader,undefined,timelines);
      changed.forEach((index,i)=>rows[index]=scores[i]);
      // Keep the last few outcomes per song so a rejected trial needn't
      // evict the accepted chart scores. Never retain whole Board layouts.
      for(const {group,formation,bonus} of misses){
        group.recent.unshift({formation,bonus,rows:group.indices.map(i=>rows[i])});
        if(group.recent.length>3)group.recent.pop();
      }
    }
    return averageChartRows(rows);
  };
}
