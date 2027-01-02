import {describe,expect,it} from 'vitest';
import {chartNeighbors,connectChallengers,distinctChartNeighbors,projectedActiveBoards} from './board-screening';
import {outfitStatPools,shortlistGpuTeams} from './gpu-search-kernels';
import {searchReviewedMobile} from './reviewed-mobile-search';

const cards=Array.from({length:9},(_,i)=>({
  id:String(i),characterId:i===7?'0':String(i),rarity:i===6?3:5,
  attribute:i%2,groupingIds:i<4?['one']:[],
}));
const data={cards,costumes:{
  initial:{characterId:'lead',isDefault:true},
  alternate:{characterId:'lead',cardId:'4'},
  absent:{characterId:'lead',cardId:'8'},
  other:{characterId:'other',isDefault:true},
}};
const payload={options:{focusCardIds:['0'],excludeThreeStars:true},
  account:{owned:Object.fromEntries(cards.slice(0,8).map(c=>[c.id,{owned:true}]))}};
const seed={order:['0','1','2','3','4'],outfitId:'initial',leaderChar:'lead',plan:{resetCount:3}};

describe('Board-aware formation screening',()=>{
  it('checks real funded Connect footprints, Bloom tiers and pinned placements',()=>{
    const shape={extent:[[1,0]],levels:[{permil:50},{permil:110}],level2Bloom:5};
    const catalog={boards:{'1':[{id:'s',x:0,y:0,socket:true,pts:0},{id:'b',x:1,y:0,kind:'param',pts:1}]},
      connects:{owned:shape,new:{...shape,levels:[{permil:120}]},other:shape}};
    const boards={'1':{nodes:['b'],cards:{s:'owned'}}};
    const query={account:{owned:{owned:{owned:true,bloom:4}},boards,dreamRank:1},options:{}};
    const team={leaderChar:'0',plan:{saves:boards}};
    const rewards=[{id:'owned',bloom:5,previousBloom:4},{id:'new',isNew:true,bloom:0},{id:'other',previousBloom:2,bloom:3}];
    const check=(boardOpt:object)=>connectChallengers(catalog,{...query,boardOpt},team,cards,rewards);
    expect(check({})).toEqual(['new','owned']);
    expect(check({preserveConnects:true})).toEqual(['owned']);
    expect(check({protection:{'1':'locked'}})).toEqual(['owned']);
    expect(connectChallengers(catalog,query,team,[cards[0]],rewards)).toEqual([]);
  });
  it('keeps a winning order already scored while screening auto outfits, without rescoring it',async()=>{
    const roster=cards.slice(0,5);
    const costumes=Object.fromEntries(Array.from({length:13},(_,i)=>['outfit'+i,
      {effects:[],characterId:'lead'+i,isDefault:true}]));
    const context={stats:new Map(roster.map((card,i)=>[card.id,{performance:100-i,sense:0,technique:0}]))};
    const kernels={searchTeams:async()=>({teams:[{order:[0,1,2,3,4],power:500}],examined:1})};
    const calls=new Map<string,number>();
    const score=(lineup:typeof roster,outfitId:string,leaderChar:string)=>{
      const order=lineup.map(card=>card.id),key=outfitId+order.join('');
      calls.set(key,(calls.get(key)??0)+1);
      return {order,outfitId,leaderChar,value:key==='outfit1243210'?200:100};
    };
    const {teams}=await shortlistGpuTeams(kernels,{cards:roster,costumes},{...payload,options:{}},context,score,{rounds:0});
    expect(teams[0]).toMatchObject({outfitId:'outfit12',order:['4','3','2','1','0'],value:200});
    expect(Math.max(...calls.values())).toBe(1);
    expect(teams).toHaveLength(8);
  });

  it.each(['tieScore','otherScore','forecast','forecastTie','forecastOther'])('preserves the stronger %s order during duplicate shortlist passes',async field=>{
    const roster=cards.slice(0,6);
    // Only the second composition activates the other outfit. Its winner fills the
    // remaining shortlist slot before the final backfill pass can repair a bad tie.
    const costumes={initial:{characterId:'lead',isDefault:true,effects:[],
      triggers:[{type:'DECK_CARD_ATTRIBUTE',attr:2,count:2}]},
      other:{characterId:'lead',isDefault:true,effects:[],triggers:[{type:'DECK_CARD_ATTRIBUTE',attr:1,count:3}]}};
    const context={stats:new Map(roster.map(card=>[card.id,{performance:100,sense:0,technique:0}]))};
    const kernels={
      searchTeams:async()=>({teams:[{order:[0,1,2,3,4],power:500},{order:[4,3,2,1,5],power:490}],examined:2}),
      searchSwaps:async(_:unknown,orders:number[][])=>({
        teams:orders.filter(order=>order.join('')==='43210').map(order=>({order})),examined:orders.length}),
    };
    const score=(lineup:typeof roster,outfitId:string,leaderChar:string)=>{
      const order=lineup.map(card=>card.id),reversed=order[0]==='4';
      if(outfitId==='other')return {order,outfitId,leaderChar,value:60};
      return {order,outfitId,leaderChar,value:order.includes('5')?70:field.startsWith('forecast')&&reversed?90:100,
        tieScore:field==='tieScore'&&reversed?105:100,otherScore:field==='otherScore'&&reversed?110:100};
    };
    const forecast=(lineup:typeof roster,outfitId:string)=>{
      const reversed=lineup[0].id==='4';
      return {value:outfitId==='other'?60:lineup[4].id==='5'?70:field==='forecast'&&reversed?130:110,
        tieScore:field==='forecastTie'&&reversed?125:110,otherScore:field==='forecastOther'&&reversed?120:110};
    };
    const {teams}=await shortlistGpuTeams(kernels,{cards:roster,costumes},{...payload,options:{}},context,score,
      {rounds:1,limit:2,boardScores:field.startsWith('forecast')?[forecast]:[]});
    expect(teams).toHaveLength(2);
    expect(teams[0].order).toEqual(['4','3','2','1','0']);
    expect(teams[0].value).toBe(field.startsWith('forecast')?90:100);
  });

  it('can substitute and change outfit at once without carrying a plan or breaking locks',()=>{
    const trials=chartNeighbors(data,payload,seed);
    expect(trials).toHaveLength(4*2*5);
    for(const row of trials){
      expect(row.order).toContain('0');
      expect(row.order).toContain('5');
      expect(row.order.some((id:string)=>['6','7','8'].includes(id))).toBe(false);
      expect(row).not.toHaveProperty('plan');
    }
    expect(new Set(trials.map(row=>row.outfitId))).toEqual(new Set(['initial','alternate']));
    const fixed={...payload,options:{...payload.options,leaderMode:'fixed',outfitId:'initial'}};
    expect(chartNeighbors(data,fixed,seed).every(row=>row.outfitId==='initial')).toBe(true);
    expect(chartNeighbors(data,{...payload,options:{focusCardIds:seed.order}},seed)).toEqual([]);
  });

  it('removes every rotation of known teams before ranking while preserving alternative outfits',()=>{
    const trials=chartNeighbors(data,payload,seed);
    const fresh=chartNeighbors(data,payload,seed,[seed,trials[2],trials[4],trials[10]]);
    expect(fresh.length).toBe(trials.length-10);
    expect(fresh).not.toContainEqual(trials[0]);
    expect(fresh).toContainEqual(trials[1]);
    expect(fresh).toContainEqual(trials[11]);
  });

  it('keeps distinct alternatives and respects the selected metric across slot orders',()=>{
    const trials=chartNeighbors(data,payload,seed);
    const row=(i:number,maxScore:number,score:number)=>({...trials[i],maxScore,score});
    const ranked=[row(0,10,6),row(2,11,7),row(10,12,4),row(11,6,5)];
    expect(distinctChartNeighbors(ranked,[seed],{sortBy:'max'})).toEqual([trials[10],trials[2]]);
    expect(distinctChartNeighbors(ranked,[seed],{sortBy:'avg'})).toEqual([trials[2],trials[11]]);
    expect(distinctChartNeighbors(ranked,[trials[0]],{sortBy:'avg'})).toEqual([trials[11],trials[10]]);
  });

  it.each([true,false])('requires the actual chart score to confirm a new plan (PC %s)',async pc=>{
    const better={order:['0','1','2','3','5'],leaderChar:'lead',outfitId:'alternate',
      plan:{resetCount:1,saves:{},after:{},before:{}},score:1};
    const inflated={...better,outfitId:'inflated',score:9999999};
    const result=await searchReviewedMobile([{results:[{...seed,plan:undefined}]}],{
      options:{pc,sortBy:'avg',topN:1,focusCardIds:[]},roster:[],memberOf:id=>id,
      planRows:async()=>[],replanNeighbors:async()=>[inflated,better],progress:()=>{},
      buildRow:row=>({order:row.order}),
      score:row=>({average:row.outfitId==='initial'?50:
        row.outfitId==='alternate'&&row.plan&&row.order[0]==='5'?65:25,maximum:100}),
    });
    const [winner]=result.rows;
    expect(winner.outfitId).toBe('alternate');
    expect(winner.order[0]).toBe('5');
    expect(winner.plan.before.reviewedScore.average).toBe(25);
    expect(winner.plan.after.reviewedScore.average).toBe(65);
  });

  it('uses the correct stat, counts locked cards toward the gate and excludes their duplicate members',()=>{
    const stats=cards.map((c,i)=>[i,100,c.attribute,1]);
    const context={stats:new Map(cards.map((c,i)=>[c.id,{technique:i,sense:20-i}]))};
    const pools=outfitStatPools([['x',{effects:[{type:'TECHNIQUE_UP_PERMIL_UP',permil:850}],
      triggers:[{type:'DECK_CARD_ATTRIBUTE',attr:0,count:3}]}],
      ['y',{effects:[{type:'SENSE_UP_PERMIL_UP',permil:1200}],
      triggers:[{type:'DECK_CARD_CHARACTER_GROUPING',grouping:'one',count:2}]}]],
      cards,stats,cards.map(()=>0),[0],context,9);
    const [tech,sense]=[...pools.values()];
    expect(tech.slots.slice(0,3)).toEqual([[0],[8,6,4,2],[8,6,4,2]]);
    expect(tech.features[8][3]).toBe(8);
    expect(sense.slots[1]).toEqual([1,2,3]);
    expect(sense.features[8][3]).toBe(12);
    for(const {slots} of pools.values())expect(slots.flat()).not.toContain(7);
  });

  it('projects only affordable Board Points on open blue paths without changing real stats or saves',()=>{
    const nodes=[{id:'root',x:0,y:0,pts:0,items:[]},...[1,2,3].map(x=>({
      id:String(x),x,y:0,pts:1,items:[],kind:'activeChance',value:10,branch:'blue',
    }))];
    const catalog={boards:{'0':nodes,'1':nodes},boardPointLadder:[0,2,1]};
    const context={board:new Map(['0','1'].map(id=>[id,{activeChance:5}]))};
    const input={account:{boards:{'0':{nodes:['1'],cards:{}}},ranks:{'0':1,'1':2},dreamRank:20},
      boardOpt:{branches:['blue'],protection:{'0':'noResets','1':'locked'}}};
    const before=structuredClone({context,input});
    const result=projectedActiveBoards(catalog,input,context,cards);
    expect(result.board.get('0').activeChance).toBe(15);
    expect(result.board.get('1')).toBe(context.board.get('1'));
    expect({context,input}).toEqual(before);
    expect(projectedActiveBoards(catalog,{...input,boardOpt:{branches:['red']}},context,cards)).toBeNull();
  });
});
