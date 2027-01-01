import {expect, it} from 'vitest';
import {createReferenceScoreContext, evaluateReferenceTeam} from './reference-rating-math';

const songs = [{id:'song', difficulties:[4,1,7,2,5,3,6].map(level=>({
  level, type:level%2?'hard':'expert', seconds:level*10, coefficient:2,
  notes:level*100, scoreMult:1.5, scoreMultPc:1.75,
}))}];
function context(options={}, catalog=songs) {
  const data={cards:[],boards:{},costumes:{},songs:catalog,memoryEffects:[]};
  return createReferenceScoreContext(data,{},{},{},{scoringMode:'generic',...options},1);
}

it('shares the same full and screen windows across Any Song roster trials',()=>{
  const first=context({powerUpOverride:100}), another=context({powerUpOverride:200,anyDiffTypes:[]});
  expect(another.powerUp).toBe(200);
  expect(another.scenarios).toBe(first.scenarios);
  expect(another.screenScenarios).toBe(first.screenScenarios);
  expect(first.scenarios.map(({seconds,weight})=>[seconds,weight])).toEqual([[15,2/7],[35,2/7],[55,2/7],[70,1/7]]);
  expect(first.screenScenarios.map(({seconds,weight})=>[seconds,weight])).toEqual([[25,4/7],[60,3/7]]);
  expect(first.scenarios[0]).toMatchObject({notes:150,coefficient:2,comboAvg:1.5,approximateTiming:true});
  expect(context({pc:true}).scenarios[0].comboAvg).toBe(1.75);
  expect(context({},songs.slice()).scenarios).not.toBe(first.scenarios);
});

it('isolates filters, falls back on an empty range and evicts old windows without changing the math',()=>{
  const catalog=songs.slice();
  const filters={anyDiffMin:2,anyDiffMax:6,anyDiffTypes:['hard']};
  const first=context(filters,catalog).scenarios;
  expect(first.map(row=>row.seconds)).toEqual([30,50]);
  expect(context(structuredClone(filters),catalog).scenarios).toBe(first);
  expect(context({...filters,anyDiffTypes:['expert']},catalog).scenarios.map(row=>row.seconds)).toEqual([20,40,60]);
  expect(context({...filters,anyDiffMin:1},catalog).scenarios).toHaveLength(3);
  expect(context({...filters,anyDiffMax:7},catalog).scenarios).toHaveLength(3);
  expect(context({anyDiffMin:10},catalog).scenarios).toEqual(context({},catalog).scenarios);
  expect(context({},[]).scenarios[0]).toMatchObject({seconds:120,notes:600,weight:1});
  for(let i=0;i<12;i++) context({anyDiffMax:i},catalog);
  const rebuilt=context(filters,catalog).scenarios;
  expect(rebuilt).not.toBe(first);
  expect(rebuilt).toEqual(first);
});

it.each([false,true])('reuses ordered passives across outfits without carrying over their effects (PC %s)',pc=>{
  let passiveReads=0;
  const cards=Array.from({length:5},(_,i)=>({
    id:'card'+i,characterId:'member'+i,attribute:'pure',groupingIds:['g'],
    get passive(){
      passiveReads++;
      return i===0?{levels:[{targetType:'ATTRIBUTE',targetAttr:'pure',targetCount:2,stat:'sense',value:20}]}:null;
    },
    active:{levels:[{prob:75,duration:4,cooldown:11,scoreUp:120}]},
  }));
  const costumes={
    stats:{characterId:'a',triggers:[],effects:[{type:'SENSE_UP_PERMIL_UP',targetType:'CHARACTER_GROUPING',
      targetGrouping:'g',targetCount:2,permil:400}]},
    support:{characterId:'b',triggers:[],effects:[{type:'LIVE_ACTIVE_SKILL_EFFECT_UP_PERMIL_UP',permil:250}]},
    gated:{characterId:'c',triggers:[{type:'DECK_CARD_ATTRIBUTE',attr:'cute',count:1}],
      effects:[{type:'ALL_PARAMETER_UP_PERMIL_UP',permil:300}]},
  };
  const data={cards,songs,costumes,boards:{},memoryEffects:[],coefficients:{deckPower:1,deckEvaluation:1},
    cardStats:card=>({performance:200,technique:300,sense:100*(cards.indexOf(card)+1)})};
  const ctx=createReferenceScoreContext(data,{},{},{},{scoringMode:'generic',pc,powerUpOverride:0},1);
  const outfits=Object.keys(costumes);
  for(const order of [cards,cards.slice().reverse()]){
    const expected=outfits.map(id=>evaluateReferenceTeam(ctx,order,id));
    passiveReads=0;
    const actual=outfits.map(id=>evaluateReferenceTeam(ctx,order,id,'',false,null,undefined,true));
    expect(actual).toEqual(expected);
    expect(passiveReads).toBe(cards.length);
    expect(new Set(actual.map(row=>row.score)).size).toBe(outfits.length);
  }
});
