import {expect, it} from 'vitest';
import {rankedRatingLeaders} from './leaderboard-placement.js';
import {forecastRating,shortlistRatingLeaders} from './reference-holomem-rating.js';

it('scouts an uncovered singer bonus even when the strongest two songs share a Board layout',async()=>{
  const ids=['a','b','c','d','e'];
  const charts=[
    ['group',['a','b']],['group-repeat',['b','a']],['other-group',['a','c']],['solo',['a']],
  ].map(([id,characterIds])=>{
    const chart={type:'expert',seconds:60,level:27,notes:500,coefficient:1,scoreMult:1};
    return {song:{id,characterIds,singerType:id==='solo'?'SOLO':'GROUP'},chart,charts:[chart]};
  });
  const seen:string[]=[];
  const row={order:ids,outfitId:'outfit',score:1};
  const payload={options:{goal:'best',sortBy:'avg',leaderChar:'a'},account:{boards:{},owned:{}},boardOpt:{}};
  const run=async(merge:boolean,withBoards=true,songs=charts)=>{
    seen.length=0;
    return forecastRating({cards:ids.map(id=>({id}))},{...payload,boardOpt:withBoards?{}:null},
      {ratingMerge:merge},songs,{
        solve:async(query)=>{seen.push(query.options.songId);return [row];},
        plan:async(query)=>[{after:row,song:query.options.songId}],
        mobile:{score:(team,keys)=>keys.map((_,index)=>({
          average:(team.plan?.song==='solo'?[30,20,10,90]:[60,50,40,30])[index]*5000,
        }))},
      });
  };
  expect(await run(false)).toEqual({current:150,potential:200,probeGain:50});
  expect(seen).toEqual(['group','group-repeat','solo']);
  expect(await run(true)).toEqual({current:150,potential:150});
  expect(await run(false,false)).toEqual({current:150,potential:150});
  expect(seen).toEqual(['group','group-repeat']);
  const duplicate={...charts[0],song:{...charts[0].song,id:'same-roster'}};
  await run(false,true,[charts[0],charts[1],duplicate]);
  expect(seen).toEqual(['group','group-repeat']);
});

it('uses a late singer probe to challenge a reserve slot, never a primary finalist',()=>{
  const leaders=[2030,2020,2010,2000,1990,1970,1965,1900].map((potential,index)=>({
    leaderId:String(index),forecast:{current:potential-500,potential,probeGain:index>=6?120:0},
  }));
  const finalists=shortlistRatingLeaders(leaders,1);
  expect(finalists.slice(0,5)).toEqual(leaders.slice(0,5));
  expect(finalists[5]).toBe(leaders[6]);
  expect(finalists).toHaveLength(6);
  // The same narrow rating gap cannot outweigh a lower projected place.
  const standings=Object.fromEntries(leaders.map((row,i)=>[row.leaderId,[[1,i<6?1900:2200]]]));
  expect(shortlistRatingLeaders(leaders,1,standings)).toEqual(leaders.slice(0,6));
});

it('protects near-cutoff Board contenders without expanding the full search budget',()=>{
  const leaders=[2120,2073,2067,2044,2032,2009,2001,1976,1967,1962,1949,1937,1800,1790,1780,1770]
    .map((potential,i)=>({leaderId:String(i),forecast:{current:i>=12&&i<15?1600:1300,potential}}));
  const finalists=shortlistRatingLeaders(leaders,5);
  expect(finalists).toContain(leaders[11]);
  expect(finalists).not.toContain(leaders[15]);
  expect(finalists).toHaveLength(14);
  const standings=Object.fromEntries(leaders.map(({leaderId})=>[leaderId,[[1,2000],[2,1900]]]));
  standings['15']=[[1,1790]];
  // The last leader can move up to first within the uncertainty band.
  expect(shortlistRatingLeaders(leaders,5,standings)).toContain(leaders[15]);
});

it('uses projected place to choose between close contenders for the last reserve spot',()=>{
  const leaders=[2050,2040,2030,2020,2010,2005,2000]
    .map((potential,i)=>({leaderId:String(i),forecast:{current:potential,potential}}));
  const standings=Object.fromEntries(leaders.map(({leaderId})=>[leaderId,[[1,2300],[2,1900]]]));
  standings['6']=[[1,2010],[2,2005]];
  const finalists=shortlistRatingLeaders(leaders,1,standings);
  expect(finalists).toHaveLength(6);
  expect(finalists).toContain(leaders[6]);
  expect(finalists).not.toContain(leaders[5]);
});

it('keeps a shared rank while ordering equal leaders by their contributing scores and reset cost',()=>{
  const leader=(name,otherScore,ratingResets,fourth)=>({leaderId:name,name,ratingTotal:2166,ratingResets,
    ratingContributors:[...Array.from({length:3},()=>({rating:722,score:3609300,otherScore})),
      {rating:700,score:fourth,otherScore:fourth}]});
  const leaders=[leader('A',3393971,0,3499999),leader('B',3396702,2,3499999),leader('C',3396702,0,1)];
  for(const reversed of [false,true]){
    const rows=rankedRatingLeaders(leaders,{},'rating',reversed);
    expect(rows.map(entry=>entry.row.name)).toEqual(['C','B','A']);
    expect(rows.map(entry=>entry.rank)).toEqual([1,1,1]);
  }
});

it('screens Quick Top by projected place when the rating leader would rank lower', () => {
  const higher = Array.from({length: 9}, (_, index) => ({
    leaderId: `higher-${index}`, forecast: {current: 1700 - index * 10, potential: 1800 - index * 10},
  }));
  const bestPlace = {leaderId: 'best-place', forecast: {current: 1250, potential: 1300}};
  const noForecast = {leaderId: 'unscouted', forecast: null};
  const leaders = [...higher, bestPlace, noForecast];
  const standings = Object.fromEntries(higher.map(({leaderId}) => [leaderId, [[1, 2300], [2, 2100]]]));
  standings[bestPlace.leaderId] = [[1, 1280]];

  const rating = shortlistRatingLeaders(leaders, 1);
  expect(rating[0]).toBe(higher[0]);
  expect(rating).not.toContain(bestPlace);
  expect(shortlistRatingLeaders(leaders, 1, {})).toEqual(rating);
  const placement = shortlistRatingLeaders(leaders, 1, standings);
  expect(placement[0]).toBe(bestPlace);
  expect(placement.at(-1)).toBe(noForecast);
  expect(placement.length).toBeLessThanOrEqual(7);
});

it('sorts completed ratings in either direction and keeps unknown placements last', () => {
  const rows = [
    {leaderId:'a', name:'Alpha', ratingTotal:1900},
    {leaderId:'b', name:'Bravo', ratingTotal:1700},
    {leaderId:'c', name:'Charlie', ratingTotal:1900},
    {leaderId:'d', name:'Delta', ratingTotal:2100},
  ];
  const standings = {a:{rows:[[1,2050],[2,2000]]}, b:{rows:[[1,1700]]}, d:{rows:[[100,2350]]}};
  const order = (by:string, reversed=false) => rankedRatingLeaders(rows, standings, by, reversed)
    .map(({row,rank,tied}) => [row.leaderId,rank,tied]);

  expect(order('rating')).toEqual([['d',1,false],['a',2,true],['c',2,true],['b',4,false]]);
  expect(order('rating',true)).toEqual([['b',4,false],['a',2,true],['c',2,true],['d',1,false]]);
  expect(order('placement')).toEqual([['b',1,false],['a',2,false],['d',3,false],['c',4,false]]);
  expect(order('placement',true)).toEqual([['d',3,false],['a',2,false],['b',1,false],['c',4,false]]);
});
