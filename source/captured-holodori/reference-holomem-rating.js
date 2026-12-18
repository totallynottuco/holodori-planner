import {createReferenceScoreContext,evaluateReferenceTeam,isReferenceRatingSong,referenceComboAverage,referenceMobileEffectWarnings,withReferenceChart} from './reference-rating-math.js';
import {finalistOrders} from './finalist-orders.js';
import {finalLineupBoardPlan} from './final-lineup-board-plan.js';
import {createFinalistContext} from './finalist-context.js';
import {refineBoardRows} from './board-finalists.js';
import {boardPlanningBaseline} from './board-protection.js';
import {compareLeaderboardPlaces,projectedLeaderboardPlace} from './leaderboard-placement.js';

import {ratingFor,ratingTotals,compareRatingTotals,compareSongResults} from './optimizer-score-order.js';
const sum = values => values.reduce((total,value)=>total+value,0);
const bounded = (value,fallback,min,max) => Math.min(max,Math.max(min,Math.trunc(value)||fallback));
const scoreMetric = (song,chart) => (chart.coefficient??0)*(chart.scoreMult??referenceComboAverage(song.comboCurve,chart.notes||1));
const rotations = cards => cards.map((_,position)=>cards.slice(position).concat(cards.slice(0,position)));
const rankKey = (song,chart) => `${song.id}:${chart.type}`;
const mobileKey = (song,chart) => `${song.id}_${chart.type}`;

function chartOptions(options,song,chart,overrides){
  return {...options,scoringMode:'chart',songId:song.id,difficulty:chart.type,...overrides};
}

function chartDescription(song,chart){
  return {songId:song.id,title:song.title,difficulty:chart.type,seconds:chart.seconds,notes:chart.notes||0};
}

export function referenceRatingCandidates(data,input,leader){
  const owned = new Set(input.ratingSongIds??[]);
  const now = input.ratingNow??Date.now();
  const maxDifficulty = input.ratingMaxDifficulty>0?input.ratingMaxDifficulty:Infinity;
  return data.songs.filter(song=>isReferenceRatingSong(song,leader,now)&&(input.ratingAllSongs||owned.has(song.id)))
    .flatMap(song=>{
      const charts = song.difficulties.filter(chart=>chart.seconds>0&&chart.level<=maxDifficulty);
      if(!charts.length)return [];
      const chart = [...charts].sort((a,b)=>scoreMetric(song,b)-scoreMetric(song,a))[0];
      return [{song,charts,chart,coefficient:scoreMetric(song,chart),referenceScore:0,songBonus:0}];
    }).sort((a,b)=>b.coefficient-a.coefficient);
}

function pullsFor(row){
  if(row.pulls?.length)return row.pulls;
  return row.candidateId?[{id:row.candidateId,new:true,copies:1,level:-1,bloom:-1}]:[];
}

function upgradeEntries(cards,owned,extras,row){
  if(!row)return owned;
  const pulls = pullsFor(row);
  if(!pulls.length)return owned;
  const {nextLevel,nextBloom}=extras;
  const next = {...owned};
  for(const pull of pulls){
    const card = cards.get(pull.id);
    next[pull.id] = pull.level>=0?{...owned[pull.id],owned:true,level:pull.level,bloom:pull.bloom}:
      {owned:true,level:nextLevel>0?Math.min(nextLevel,card.maxLevel):card.maxLevel,bloom:Math.min(nextBloom??0,card.maxBloom)};
  }
  return next;
}

export async function forecastRating(data,payload,input,candidates,{solve,plan,mobile}){
  const {account,options,boardOpt}=payload;
  const byMax=options.sortBy==='max',key=byMax?'maxScore':'score';
  const boards=boardPlanningBaseline(account.boards,boardOpt);
  const next=options.goal==='next';
  const cards=new Map(data.cards.map(card=>[card.id,card]));
  const charts=candidates.map(({song,charts})=>({song,charts:[...charts].sort((a,b)=>scoreMetric(song,b)-scoreMetric(song,a)).slice(0,2)}));
  const existing=[],projected=[];
  const scoresAt=(rows,i)=>Math.max(...rows.map(row=>row[i]));
  async function screen({song,chart},alternate=false){
    const query={...payload,account:{...account,boards},boardOpt:null,ratingScout:true,limits:{...payload.limits,jointBoards:false},
      extras:next?{...payload.extras,nextCount:1}:payload.extras,
      options:chartOptions(options,song,chart,{topN:6,leaderInvitedOnly:false,leaderAllHolomems:false,pc:false})};
    const found=await solve(query);
    const seeds=(Array.isArray(found)?found:found?.results??[]).slice().sort((a,b)=>b[key]-a[key]);
    if(!seeds.length)return;
    const first=seeds[0];
    const second=seeds.find(row=>row.outfitId!==first.outfitId&&row[key]>=first[key]*.95)??seeds[1];
    for(const row of (alternate||!second?[first]:[first,second])){
      const owned=next?upgradeEntries(cards,account.owned,query.extras,row):account.owned;
      const score=activePlan=>{
        const team=activePlan?{...row,...activePlan.after,plan:activePlan}:{...row,boards};
        const lineup=team.order.map(id=>cards.get(id));
        const context=mobile?null:createReferenceScoreContext(data,owned,activePlan?.saves??boards,activePlan?.ranks??account.ranks,
          query.options,account.dreamRank);
        return charts.map(({song,charts})=>Math.max(...(mobile?
          mobile.score(team,charts.map(chart=>mobileKey(song,chart)),!byMax).map(value=>value[byMax?'maximum':'average']):
          charts.map(chart=>evaluateReferenceTeam(withReferenceChart(context,song,chart),lineup,team.outfitId,options.leaderChar)[key]))));
      };
      existing.push(score());
      if(boardOpt){
        const [layout]=await plan({...query,boardOpt,account:{...account,owned},options:{...query.options,cardPool:next?'owned':options.cardPool}},[row]);
        if(layout)projected.push(score(layout));
      }
    }
  }
  await screen(candidates[0]);
  if(!existing.length)return null;
  if(!next&&candidates.length>1){
    const firstPass=[...existing,...projected];
    let alternate=1;
    for(let i=2;i<candidates.length;i++)if(scoresAt(firstPass,i)>scoresAt(firstPass,alternate))alternate=i;
    await screen(candidates[alternate],true);
  }
  const rating=scores=>sum([...scores].sort((a,b)=>b-a).slice(0,3).map(ratingFor));
  const best=rows=>input.ratingMerge?Math.max(...rows.map(rating)):rating(charts.map((_,i)=>scoresAt(rows,i)));
  return {current:best(existing),potential:best([...existing,...projected])};
}

export function shortlistRatingLeaders(forecasts,limit,standings){
  const viable=forecasts.filter(row=>row.forecast);
  const place=(row,rating)=>projectedLeaderboardPlace(standings?.[row.leaderId],rating);
  const places=new Map(viable.map(row=>[row,{potential:place(row,row.forecast.potential),current:place(row,row.forecast.current)}]));
  const compare=(a,b,key)=>compareLeaderboardPlaces(places.get(a)[key],places.get(b)[key])||b.forecast[key]-a.forecast[key];
  const byPotential=viable.slice().sort((a,b)=>compare(a,b,'potential')||b.forecast.current-a.forecast.current);
  const byCurrent=viable.slice().sort((a,b)=>compare(a,b,'current'));
  const depth=Math.ceil(limit*1.6)+3, reserve=Math.min(3,Math.ceil(limit/2));
  // Add coverage for strong current Boards without displacing leaders
  // whose strongest case is the affordable layout found by the screen.
  const chosen=new Set(byPotential.slice(0,depth));
  for(const row of byCurrent.slice(0,limit+reserve)){
    if(chosen.size>=depth+reserve)break;
    chosen.add(row);
  }
  const cutoff=byPotential[Math.min(byPotential.length,limit)-1];
  const cutoffPlace=places.get(cutoff)?.potential;
  const cutoffRating=cutoff?.forecast.potential??0;
  for(const row of byPotential){
    if(chosen.size>=depth+reserve)break;
    const close=cutoffPlace?compareLeaderboardPlaces(place(row,row.forecast.potential/.985),cutoffPlace)<=0:
      row.forecast.potential>=cutoffRating*.985;
    if(!close)continue;
    chosen.add(row);
  }
  // A viable chart without a scout lineup, for example a Next search that
  // needs several acquisitions, is still eligible for the full search.
  return [...byPotential.filter(row=>chosen.has(row)),...forecasts.filter(row=>!row.forecast)];
}

/** Replays the rating orchestration in the public optimizer, including chart screening and exact score reranking. */
// The same order and Board checks run in the coordinator or an idle search
// worker. No chart may inherit another chart's scoring context.
export function finishRatingRow(data,query,cards,team,context){
  const {account,options}=query,leader=options.leaderChar,plan=team.plan;
  context??=createFinalistContext(data,query,team,cards);
  let best,order;
  for(const trial of finalistOrders(team.order.map(id=>cards.get(id)))){
    const result=evaluateReferenceTeam(context,trial,team.outfitId,leader);
    if(!best||compareSongResults(result,best,options)<0){best=result;order=trial;}
  }
  const warnings=referenceMobileEffectWarnings(context,order,team.outfitId,leader);
  const result={...team,...best,rating:ratingFor(options.sortBy==='max'?best.maxScore:best.score),effectWarnings:warnings};
  if(plan){
    const prior=createFinalistContext(data,query,team,cards,options,boardPlanningBaseline(account.boards,query.boardOpt),account.ranks);
    result.plan=finalLineupBoardPlan(data,query,{...plan,before:evaluateReferenceTeam(prior,order,team.outfitId,leader),
      after:{...plan.after,...best}},order.map(card=>card.characterId),leader);
  }
  return result;
}

export async function searchReferenceRating(data,payload,input,{solve,plan,refine,rankFundedTeams,replanNeighbors,resetFreePlans,finishBoards,prepareMobile,screenTeams=1,boardCandidates,candidateCharts,reusePlans=false,onProgress=()=>{}}){
  const leader = input.leaderCharacterId||payload.options.leaderChar;
  if(!leader)throw Error('Choose a Holomem to calculate rating.');
  const options = {...payload.options,ratingSearch:true,leaderChar:leader,leaderInvitedOnly:false,leaderAllHolomems:false,pc:false};
  const compare=(a,b)=>compareSongResults(a,b,options);
  const compareGroups=(a,b)=>compare(a.results[0],b.results[0]);
  const scoreKey = options.sortBy==='max'?'maxScore':'score';
  const byMax = scoreKey==='maxScore';
  const nextMode = options.goal==='next';
  const merge = !!input.ratingMerge;
  const songCount = bounded(input.ratingSongCount,5,1,10);
  const teamsPerSong = bounded(input.ratingTeamsPerSong,3,1,5);
  const candidateCount = Math.max(songCount+3,10);
  const {account,boardOpt} = payload;
  const startingBoards=boardPlanningBaseline(account.boards,boardOpt);
  const extras = {...payload.extras};
  if(nextMode){
    const maxLevel = Math.max(...data.cards.map(card=>card.maxLevel));
    const maxBloom = Math.max(...data.cards.map(card=>card.maxBloom));
    extras.nextLevel=extras.nextLevel>0?Math.min(extras.nextLevel,maxLevel):maxLevel;
    extras.nextBloom=Math.min(Math.max(extras.nextBloom??0,0),maxBloom);
  }
  const optimizeBoards = !!boardOpt;
  const cards = new Map(data.cards.map(card=>[card.id,card]));
  const candidates = candidateCharts??referenceRatingCandidates(data,input,leader);
  if(!candidates.length)throw Error('No eligible songs match the Holomem and difficulty.');
  const mobile = await prepareMobile?.(candidates.flatMap(({song,charts})=>charts.map(chart=>({
    key:mobileKey(song,chart),level:chart.level,notes:chart.notes,
  }))));
  const mobileMetric = byMax?'maximum':'average';
  const scoreOf = row => mobile?row.reviewedScore[mobileMetric]:row[scoreKey];
  const empty = {ratingTotal:0,ratingMerged:merge,ratingGroups:[],results:[],byMax};

  const chartPayload = (candidate,overrides)=>({...payload,extras,
    options:chartOptions(options,candidate.song,candidate.chart,overrides),
  });
  const runChart = async(candidate,phase,overrides={})=>{
    const query=chartPayload(candidate,{topN:merge?5:Math.max(8,teamsPerSong),...overrides});
    if(mobile)return mobile.search(query,phase,[mobileKey(candidate.song,candidate.chart)],{optimize:!merge&&optimizeBoards});
    const result = await solve(query,phase,{rawJoint:true});
    if(result===null)throw Error('The Holomem Rating search did not finish.');
    return Array.isArray(result)?result:result.results;
  };
  const planChart = (candidate,rows,phase,overrides={},maxRows=96)=>
    plan(chartPayload(candidate,overrides),rows,phase,{maxRows,fullCount:Math.max(12,teamsPerSong)});
  const combinePlans = (rows,plans=[])=>rows.map((row,index)=>({row,plan:plans[index]??null}))
    .sort((a,b)=>compareSongResults(a.plan?.after??a.row,b.plan?.after??b.row,options,a.plan?.resetCount,b.plan?.resetCount));
  const scoreContext = (candidate,boards=startingBoards,owned=account.owned,ranks=account.ranks)=>createReferenceScoreContext(data,
    owned,boards,ranks,chartOptions(options,candidate.song,candidate.chart),account.dreamRank);
  const screeningContext = (candidate,row)=>nextMode?scoreContext(candidate,
    row.plan?.saves??row.boards??boardPlanningBaseline(account.boards,boardOpt),
    upgradeEntries(cards,account.owned,extras,row),row.plan?.ranks):scoreContext(candidate);
  const finalistPayload={...payload,extras};
  const settle=row=>row.plan?.changes?.length?{...row,plan:finalLineupBoardPlan(data,finalistPayload,row.plan,
    row.order.map(id=>cards.get(id)?.characterId),leader)}:row;
  const setupKey=row=>JSON.stringify([row.outfitId,[...row.order].sort(),pullsFor(row)]);
  function bestSetups(sorted,key){
    const seen=new Set();
    return sorted.filter(row=>{const id=setupKey(key(row));if(seen.has(id))return false;seen.add(id);return true;});
  }
  const finalistContext=(candidate,row,boards,ranks)=>createFinalistContext(data,finalistPayload,row,cards,
    chartOptions(options,candidate.song,candidate.chart),boards,ranks);

  let work = merge?2:Math.min(candidates.length,candidateCount),done = 0;
  const chartShare=merge ? (optimizeBoards ? .78 : .91) : !optimizeBoards ? .94 : reusePlans ? .64 : .74;
  const seedShare=merge ? (optimizeBoards ? .14 : .36) : chartShare/work;
  const separatePlan=!mobile&&optimizeBoards&&!nextMode;
  function phase(label,planning=false){
    // Capture the chart index before either step starts. The next chart's
    // credit is independent of how many batches the Board solver requests.
    const index=done;
    const split=separatePlan&&(!merge||index>0)?(merge ? .18 : reusePlans ? .24 : .59):1;
    return (evaluated,total,fraction)=>{
      const partial=planning?split+(1-split)*fraction:split*fraction;
      const ratio=merge?(index===0?seedShare*partial:seedShare+(chartShare-seedShare)*partial):
        chartShare*(index+partial)/work;
      onProgress(evaluated,total,ratio,label);
    };
  }
  const seed = {...candidates[0]};
  const initial = await runChart(seed,phase(seed.song.title));
  if(!initial.length)return empty;
  const seeded = !mobile&&optimizeBoards&&!nextMode&&!merge?
    combinePlans(initial,await planChart(seed,initial,phase('Planning Boards',true))):initial.map(row=>({row,plan:null}));
  done = 1;
  const screeningTeams = seeded.slice(0,screenTeams).map(({row})=>({
    row,context:screeningContext(seed,row),orders:rotations(row.order.map(id=>cards.get(id)).filter(Boolean)),
  }));
  if(reusePlans&&!mobile&&!nextMode)for(const {plan} of seeded.slice(0,2)){
    if(!plan?.orderExhaustive)continue;
    screeningTeams.push({row:plan.after,context:scoreContext(seed,plan.saves,account.owned,plan.ranks),
      orders:rotations(plan.after.order.map(id=>cards.get(id)))});
  }
  const screenScore = (song,chart,order,row,evaluated) => mobile?
    mobile.score({...row,...(!nextMode&&{plan:undefined}),order:order.map(card=>card.id)},[mobileKey(song,chart)],!byMax)[0][mobileMetric]:
    evaluated[scoreKey];
  onProgress(1,work,seedShare,'Screening eligible charts');
  for(const candidate of candidates){
    for(const chart of candidate.charts){
      for(const {row,context,orders} of screeningTeams){
        const chartContext = withReferenceChart(context,candidate.song,chart);
        for(const order of orders){
          const evaluated = evaluateReferenceTeam(chartContext,order,row.outfitId,leader);
          const value=screenScore(candidate.song,chart,order,row,evaluated);
          if(value>candidate.referenceScore){
            candidate.referenceScore=value;
            candidate.songBonus=evaluated.breakdown.songBonus;
            candidate.chart=chart;
          }
        }
      }
    }
  }
  const screened = [];
  const songBonusLimit = data.boardLimits?.songBonus??Infinity;
  for(const candidate of [...candidates].sort((a,b)=>b.referenceScore-a.referenceScore)){
    const threshold = screened[Math.min(songCount,screened.length)-1]?.referenceScore??0;
    const boardHeadroom = optimizeBoards?1+Math.max(0,songBonusLimit-candidate.songBonus)/1000:1;
    if(screened.length<candidateCount||candidate.referenceScore*1.03*boardHeadroom>=threshold)screened.push(candidate);
  }

  if(merge){
    // The small seed set guides the search. The funded team can change
    // both the best difficulty and which three songs actually count.
    const selected=optimizeBoards?[...candidates].sort((a,b)=>b.referenceScore-a.referenceScore):screened.slice(0,Math.max(songCount,6));
    const lbCharts=selected.slice(0,Math.max(songCount,6)).map(({song,chart})=>({songId:song.id,difficulty:chart.type}));
    work=2;
    if(mobile){
      // The scout chooses a seed chart. Each lineup can have a different best
      // difficulty on that song once its Special slots and Board effects apply.
      const keys=[];
      const difficulties=selected.map(({song,charts})=>charts.map(chart=>{
        const key=mobileKey(song,chart);
        const index=keys.push(key)-1;
        return {key,index,...chartDescription(song,chart)};
      }));
      const compareScores=compareRatingTotals;
      const summarize=scores=>{
        const ranked=difficulties.map(charts=>{
          const {index,...chart}=charts.reduce((best,current)=>
            compare({reviewedScore:scores[current.index]},{reviewedScore:scores[best.index]})<0?current:best);
          const reviewedScore=scores[index],score=reviewedScore[mobileMetric];
          return {...chart,rating:ratingFor(score),score,otherScore:reviewedScore[byMax?'average':'maximum'],reviewedScore};
        }).sort(compare);
        return {...ranked[0].reviewedScore,chartKey:ranked[0].key,
          ...ratingTotals(ranked),
          ratingSongs:ranked.map(({reviewedScore,key,...chart})=>chart)};
      };
      const query=chartPayload(selected[0],{lbCharts});
      const initial=await mobile.search(query,phase('Searching for the merged team'),keys,{optimize:optimizeBoards,summarize,compareScores});
      const ranked=refineBoardRows(data,query,initial,{mergedCharts:selected,verify:(row,context)=>{
        const reviewedScore=summarize(mobile.score(row,keys,false));
        const strongest=reviewedScore.ratingSongs[0];
        const {song,charts}=selected.find(entry=>entry.song.id===strongest.songId);
        const chart=charts.find(entry=>entry.type===strongest.difficulty);
        const score=evaluateReferenceTeam(withReferenceChart(context,song,chart),row.order.map(id=>cards.get(id)),row.outfitId,leader);
        return {...row,...score,reviewedScore,plan:{...row.plan,after:{...row.plan.after,...score,reviewedScore}}};
      }});
      const results=ranked.map(row=>({...row,rating:row.reviewedScore.rating,ratingSongs:row.reviewedScore.ratingSongs.slice(0,songCount),
        ...(boardOpt?.preferFewerResetBoards?{ratingContributors:row.reviewedScore.ratingSongs.slice(0,3)}:{}),
        scoringCharts:row.reviewedScore.ratingSongs.map(({songId,difficulty})=>({songId,difficulty}))}));
      return {...empty,ratingTotal:results[0]?.rating??0,ratingContributors:ranked[0]?.reviewedScore.ratingSongs.slice(0,3),ratingResets:results[0]?.plan?.resetCount??0,results,
        scoringCharts:results[0]?.scoringCharts??[]};
    }
    const ranked = (await runChart(selected[0],phase('Searching for the merged team'),{
      lbCharts,topN:Math.max(options.topN,8),
    })).slice(0,boardCandidates??Math.max(options.topN,8));
    if(!ranked.length)return empty;
    const plans = optimizeBoards&&!nextMode?await planChart(selected[0],ranked,phase('Planning Boards',true),{lbCharts},ranked.length):[];
    const compareMerged=(a,b)=>compareRatingTotals(a,b)||(a.result?.plan?.resetCount??0)-(b.result?.plan?.resetCount??0);
    const rows = [];
    function evaluateLayout(row,applied){
      const team=applied?{...row,...applied.after,plan:applied}:row;
      const base=finalistContext(selected[0],team);
      const charts=selected.map(({song,chart,charts})=>(optimizeBoards?charts:[chart]).map(difficulty=>({
        song,chart:difficulty,context:withReferenceChart(base,song,difficulty),
      })));
      let winner;
      for(const order of finalistOrders(team.order.map(id=>cards.get(id)))){
        const evaluated=charts.map(choices=>{
          let best;
          for(const {song,chart,context} of choices){
            const result=evaluateReferenceTeam(context,order,team.outfitId,leader);
            if(!best||compare(result,best.result)<0)best={...chartDescription(song,chart),
              rating:ratingFor(result[scoreKey]),score:result[scoreKey],otherScore:result[byMax?'score':'maxScore'],result};
          }
          return best;
        }).sort((a,b)=>compare(a.result,b.result));
        const trial={evaluated,order,...ratingTotals(evaluated)};
        if(!winner||compareMerged(trial,winner)<0)winner=trial;
      }
      const {evaluated,order,rating,tieScore,otherScore}=winner;
      const strongest = evaluated[0];
      const warnings=[...new Set(charts.flat().flatMap(({context})=>referenceMobileEffectWarnings(context,order,team.outfitId,leader)))];
      const result = {...team,...strongest.result,rating,effectWarnings:warnings,
        scoringCharts:evaluated.map(({songId,difficulty})=>({songId,difficulty})),
        ratingSongs:evaluated.slice(0,songCount).map(({result,...chart})=>chart),
        ratingContributors:evaluated.slice(0,3).map(({result,...chart})=>chart)};
      if(applied){
        const winningChart=charts.flat().find(({song,chart})=>song.id===strongest.songId&&chart.type===strongest.difficulty);
        const prior=finalistContext(winningChart,team,startingBoards,account.ranks);
        result.plan={...applied,
          before:evaluateReferenceTeam(prior,order,team.outfitId,leader),
          after:{...applied.after,...strongest.result},
        };
      }
      return {result:settle(result),rating,tieScore,otherScore,contributors:evaluated.slice(0,3).map(({result,...chart})=>chart)};
    }
    for(const [i,row] of ranked.entries()){
      onProgress(i,ranked.length,chartShare+(.93-chartShare)*i/ranked.length,'Checking merged teams');
      rows.push(evaluateLayout(row,plans[i]??(nextMode?row.plan:null)));
    }
    rows.sort(compareMerged);
    if(optimizeBoards&&resetFreePlans){
      onProgress(0,1,.93,'Checking reset-free plans');
      const alternatives=await resetFreePlans(chartPayload(selected[0],{lbCharts}),rows.slice(0,options.topN).map(entry=>entry.result));
      for(const row of alternatives)rows.push(evaluateLayout(row,row.plan));
      rows.sort(compareMerged);
    }
    const finalists=bestSetups(rows,entry=>entry.result).slice(0,options.topN).map(row=>row.result);
    onProgress(0,finalists.length,.96,'Checking final Boards');
    const results=refineBoardRows(data,chartPayload(selected[0],{lbCharts}),finalists,{
      mergedCharts:selected,verify:row=>evaluateLayout(row,row.plan).result,
    });
    return {...empty,ratingTotal:results[0]?.rating??0,ratingContributors:results[0]?.ratingContributors,ratingResets:results[0]?.plan?.resetCount??0,results,
      scoringCharts:results[0]?.scoringCharts??lbCharts};
  }

  const groups = new Map();
  const fundedPlans = new Map();
  function finalChartRow(candidate,row,plan=row.plan){
    const team=plan?{...row,...plan.after,plan}:row;
    if(mobile)return settle({...team,rating:ratingFor(scoreOf(team))});
    return finishRatingRow(data,chartPayload(candidate),cards,team);
  }
  function record(candidate,pairs){
    const ordered=pairs.map(({row,plan})=>finalChartRow(candidate,row,plan??row.plan)).sort(compare);
    if(reusePlans&&!mobile&&!nextMode)fundedPlans.set(rankKey(candidate.song,candidate.chart),ordered.filter(row=>row.plan?.orderExhaustive));
    const results=ordered.slice(0,teamsPerSong);
    if(!results.length)return [];
    const best=scoreOf(results[0]);
    const rating = ratingFor(best);
    const existing = groups.get(candidate.song.id);
    if(!existing||results.length&&(!existing.results.length||compare(results[0],existing.results[0])<0))groups.set(candidate.song.id,{
      ...chartDescription(candidate.song,candidate.chart),rating,best,results,
    });
    return results.map(row=>({row,plan:row.plan}));
  }
  function alternate(candidate,pairs){
    if(!pairs.length||candidate.charts.length<2)return null;
    const row = pairs[0].row;
    const team = row.order.map(id=>cards.get(id));
    if(team.some(card=>!card))return null;
    const orders = rotations(team);
    const context = screeningContext(candidate,row);
    const plan=reusePlans&&!mobile&&!nextMode?pairs[0].plan:null;
    const funded=plan?.orderExhaustive&&scoreContext(candidate,plan.saves,account.owned,plan.ranks);
    const fundedOrders=funded?rotations(plan.after.order.map(id=>cards.get(id))):[];
    const evaluate = chart=>{
      const chartContext = withReferenceChart(context,candidate.song,chart);
      const baseline=orders.map(order=>screenScore(candidate.song,chart,order,row,
        evaluateReferenceTeam(chartContext,order,row.outfitId,leader)));
      if(!funded)return Math.max(0,...baseline);
      const optimized=withReferenceChart(funded,candidate.song,chart);
      return Math.max(...baseline,...fundedOrders.map(order=>
        evaluateReferenceTeam(optimized,order,plan.outfitId,leader)[scoreKey]));
    };
    let minimum = evaluate(candidate.chart)*1.002;
    let alternate;
    for(const chart of candidate.charts){
      if(chart.type===candidate.chart.type)continue;
      const value = evaluate(chart);
      if(value>minimum){minimum=value;alternate=chart;}
    }
    return alternate?{...candidate,chart:alternate}:null;
  }

  const seedFinalists=record(seed,seeded);
  const seedKey = rankKey(seed.song,seed.chart);
  const queue = screened.filter(({song,chart})=>rankKey(song,chart)!==seedKey);
  const visited = new Set([seedKey]);
  const seedAlternate = alternate(seed,seedFinalists);
  if(seedAlternate&&!queue.some(({song,chart})=>rankKey(song,chart)===rankKey(seedAlternate.song,seedAlternate.chart)))queue.push(seedAlternate);
  for(const candidate of queue){
    const key = rankKey(candidate.song,candidate.chart);
    if(visited.has(key))continue;
    visited.add(key);
    work=queue.length+1;
    const progress = phase(`${candidate.song.title} (${done+1}/${work})`);
    const rows = await runChart(candidate,progress);
    const pairs = !mobile&&optimizeBoards&&!nextMode&&rows.length?
      combinePlans(rows,await planChart(candidate,rows,phase('Planning Boards',true))):rows.map(row=>({row,plan:null}));
    done++;
    const finalists=record(candidate,pairs);
    const neighbor = alternate(candidate,finalists);
    if(neighbor&&!visited.has(rankKey(neighbor.song,neighbor.chart)))queue.push(neighbor);
  }
  if(reusePlans&&!mobile&&optimizeBoards&&!nextMode&&!Object.keys(boardOpt.keep?.targets??{}).length){
    // The same account and starting budget apply to every Rating chart.
    // Check completed layouts on other songs before returning the ranking.
    const byPlan=[...groups.values()].sort(compareGroups)
      .flatMap(group=>group.results.filter(row=>row.plan?.orderExhaustive).slice(0,2)).slice(0,12);
    const reusable=byPlan.map(row=>({row,orders:rotations(row.order.map(id=>cards.get(id))),
      context:scoreContext(seed,row.plan.saves,account.owned,row.plan.ranks)}));
    for(const candidate of candidates)for(const chart of candidate.charts){
      let existing=groups.get(candidate.song.id);
      for(const {row,orders,context} of reusable){
        const scorer=withReferenceChart(context,candidate.song,chart);
        let best=existing?.results[0],winner;
        for(const order of orders){
          const after=evaluateReferenceTeam(scorer,order,row.outfitId,leader);
          if(!best||compareSongResults(after,best,options,row.plan.resetCount,best.plan?.resetCount)<0){
            best={...after,plan:row.plan};winner=after;
          }
        }
        if(!winner)continue;
        const result=finalChartRow({...candidate,chart},row,{...row.plan,after:winner});
        if(existing?.results.length&&compare(result,existing.results[0])>=0)continue;
        const {rating}=result;
        const alternatives=existing?.difficulty===chart.type?existing.results.filter(item=>
          item.outfitId!==row.outfitId||item.order.join('|')!==result.order.join('|')):[];
        existing={...chartDescription(candidate.song,chart),rating,best:result[scoreKey],
          results:[result,...alternatives].slice(0,teamsPerSong)};
        groups.set(candidate.song.id,existing);
      }
    }
    async function rankFundedOrders(explorePairs=false){
      const runners=new Map();
      if(!rankFundedTeams)return runners;
      const leading=[...groups.values()].sort(compareGroups);
      const cutoff=leading[Math.min(3,leading.length)-1]?.best??0;
      const competitive=leading.slice(0,5).filter(group=>group.best>=cutoff*.96);
      const alternatives=[];
      const portfolio=new Set(competitive.flatMap(group=>group.results.filter(row=>row.plan?.orderExhaustive).slice(0,2)));
      for(const group of competitive){
        const available=fundedPlans.get(`${group.songId}:${group.difficulty}`)??[];
        const key=row=>row.outfitId+'|'+row.order.slice().sort().join('|');
        const known=new Set(group.results.map(key));
        const different=available.find(row=>row.outfitId!==group.results[0].outfitId&&!known.has(key(row)))??
          available.find(row=>!known.has(key(row)));
        if(different)alternatives.push(different);
      }
      const availableLayouts=[...alternatives,...portfolio];
      const layouts=(explorePairs?[...new Map(availableLayouts.map(row=>[row.plan.saves,row])).values()]:
        availableLayouts).slice(0,12);
      await Promise.all(competitive.map(async group=>{
        const candidate=candidates.find(({song})=>song.id===group.songId);
        const chart=candidate?.charts.find(chart=>chart.type===group.difficulty);
        if(!chart||!layouts.length)return;
        const query=chartPayload({...candidate,chart});
        const {best:picked,alternate,neighbors}=await rankFundedTeams(query,layouts,group.results,explorePairs);
        if(explorePairs){
          const winner=picked&&compareSongResults(picked.after,group.results[0],options,layouts[picked.index].plan.resetCount)<0?picked.after:group.results[0];
          const key=row=>row.outfitId+'|'+row.order.slice().sort().join('|');
          const winnerKey=key(winner);
          const runner=neighbors.find(({after})=>after[scoreKey]>=winner[scoreKey]*.97&&key(after)!==winnerKey);
          const variants=[runner,alternate?.after[scoreKey]>=winner[scoreKey]*.99?alternate:null]
            .map(pick=>pick&&({...layouts[pick.index],...pick.after}));
          runners.set(group,variants);
        }
        if(!picked)return;
        const {after}=picked,row=layouts[picked.index];
        const result=finalChartRow({...candidate,chart},row,{...row.plan,after,outfitId:after.outfitId});
        if(compare(result,group.results[0])>=0)return;
        group.best=result[scoreKey];
        group.rating=result.rating;
        const otherTeams=group.results.filter(team=>team.outfitId!==result.outfitId||team.order.join('|')!==result.order.join('|'));
        group.results=[result,...otherTeams].slice(0,teamsPerSong);
      }));
      return runners;
    }
    async function refineFinalBoards(runners){
      if(!refine||!runners&&boardOpt.maxResets===0)return;
      const finalJobs=[];
      const ranked=[...groups.values()].sort(compareGroups);
      const cutoff=ranked[Math.min(3,ranked.length)-1]?.best??0;
      const leading=runners?ranked.slice(0,5).filter(group=>group.best>=cutoff*.985):ranked.slice(0,3);
      let triedAlternate=false;
      for(const group of leading){
        const row=group.results[0],song=candidates.find(choice=>choice.song.id===group.songId);
        const chart=song?.charts.find(chart=>chart.type===group.difficulty);
        if(!row.plan?.orderExhaustive||!chart)continue;
        const layouts=new Set([...group.results.slice(1),...leading.flatMap(other=>other===group?[]:other.results.slice(0,1))]
          .filter(team=>team.plan?.orderExhaustive).map(team=>team.plan.saves));
        const query=chartPayload({...song,chart});
        const [runner,alternate]=runners?.get(group)??[];
        const second=!triedAlternate&&alternate&&alternate.plan.saves!==row.plan.saves?alternate:null;
        if(second)triedAlternate=true;
        for(const candidate of [row,runner,second].filter(Boolean))
          finalJobs.push({group,row:candidate,query,candidate:{...song,chart},
            donorLayouts:[...layouts].filter(layout=>layout!==candidate.plan.saves),quality:!!runners});
      }
      if(finalJobs.length)onProgress(done,work,runners ? .73 : .68,'Refining final Board plans');
      const refined=finalJobs.length?await refine(finalJobs):[];
      for(const [index,updated] of refined.entries()){
        const {group,row,candidate}=finalJobs[index];
        if(!updated)continue;
        const team=finalChartRow(candidate,row,updated);
        if(compare(team,group.results[0])>=0)continue;
        group.best=team[scoreKey];
        group.rating=team.rating;
        if(runners){
          const others=group.results.filter(result=>result.outfitId!==team.outfitId||result.order.join('|')!==team.order.join('|'));
          group.results=[team,...others].slice(0,teamsPerSong);
        }else group.results[0]=team;
      }
    }
    await rankFundedOrders();
    await refineFinalBoards();
    const runners=await rankFundedOrders(true);
    await refineFinalBoards(runners);
  }
  if(!mobile&&optimizeBoards&&resetFreePlans){
    const leading=[...groups.values()].sort(compareGroups).slice(0,songCount);
    for(const [index,group] of leading.entries()){
      onProgress(index,leading.length,.75+.06*index/leading.length,'Checking reset-free plans');
      const candidate=candidates.find(({song})=>song.id===group.songId);
      const chart=candidate.charts.find(c=>c.type===group.difficulty);
      const choice={...candidate,chart};
      const alternatives=await resetFreePlans(chartPayload(choice),group.results);
      if(!alternatives.length)continue;
      const rows=[...group.results,...alternatives.map(row=>finalChartRow(choice,row))].sort(compare);
      group.results=bestSetups(rows,row=>row).slice(0,teamsPerSong);
      group.best=scoreOf(group.results[0]);
      group.rating=group.results[0].rating;
    }
  }
  if(optimizeBoards){
    const contenders=new Set(!mobile&&!nextMode&&replanNeighbors?[...groups.values()].sort(compareGroups).slice(0,3):[]);
    const jobs=[];
    for(const group of groups.values()){
      const candidate=candidates.find(({song})=>song.id===group.songId);
      const chart=candidate.charts.find(c=>c.type===group.difficulty);
      const choice={...candidate,chart},query=chartPayload(choice);
      const verify=mobile?(row,context)=>{
        const key=mobileKey(candidate.song,chart);
        const reviewedScore={...mobile.score(row,[key],false)[0],chartKey:key};
        const result=evaluateReferenceTeam(context,row.order.map(id=>cards.get(id)),row.outfitId,leader);
        return {...row,...result,reviewedScore,rating:ratingFor(reviewedScore[mobileMetric]),
          plan:{...row.plan,after:{...row.plan.after,...result,reviewedScore}}};
      }:(row,ctx)=>finishRatingRow(data,query,cards,row,ctx);
      onProgress(jobs.length,groups.size,.81+.04*jobs.length/groups.size,'Checking alternative teams');
      const alternatives=contenders.has(group)?await replanNeighbors(query,group.results):[];
      const checked=alternatives.map(row=>finalChartRow(choice,row));
      jobs.push({group,query,rows:group.results.concat(checked),verify,hasExtra:!!checked.length});
    }
    const completed=finishBoards&&!mobile?await finishBoards(jobs,onProgress):null;
    for(const [index,{group,query,rows,verify,hasExtra}] of jobs.entries()){
      if(!completed)onProgress(index,jobs.length,.85+.15*index/jobs.length,'Checking Board trades');
      const ranked=completed?.[index]??refineBoardRows(data,query,rows,{verify});
      group.results=hasExtra?bestSetups(ranked.sort(compare),row=>row).slice(0,teamsPerSong):ranked;
      group.best=scoreOf(group.results[0]);
      group.rating=group.results[0].rating;
    }
  }
  const ranked = [...groups.values()].sort(compareGroups);
  return {...empty,ratingTotal:sum(ranked.slice(0,3).map(group=>group.rating)),
    ratingResets:sum(ranked.slice(0,3).map(group=>group.results[0].plan?.resetCount??0)),
    ratingContributors:ranked.slice(0,3).map(({results,best,...chart},index)=>({...chart,score:best,
      ...(boardOpt?.preferFewerResetBoards&&index>=songCount?{
        resetOwners:(results[0].plan?.changes??[]).filter(c=>c.resets.length).map(c=>c.owner),
        resetCount:results[0].plan?.resetCount??0,
      }:{}),
      otherScore:mobile?results[0].reviewedScore[byMax?'average':'maximum']:results[0][byMax?'score':'maxScore']})),
    ratingGroups:ranked.slice(0,songCount)};
}
