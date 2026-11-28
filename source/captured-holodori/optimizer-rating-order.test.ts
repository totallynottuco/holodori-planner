import {expect, it} from 'vitest';
import {rankedRatingLeaders} from './leaderboard-placement.js';
import {shortlistRatingLeaders} from './reference-holomem-rating.js';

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
