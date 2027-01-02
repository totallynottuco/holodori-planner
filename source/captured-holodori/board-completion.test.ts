import {expect,it} from 'vitest';
import data from '../hololive/scoring-reviewed/compact/solver-data.json';
import {completeBoardPlan,trimBoardPurchases} from './board-completion';
import {rangeBoardKey} from './board-finalists';
import {refineResources} from './board-resource-trades';
import {boardReachability} from './unit-score-board-search';
import {referenceBoardSongMatches,referenceBoardNodeValues} from './reference-rating-math';

const root={id:'S',x:0,y:0,pts:0,socket:true,items:[],kind:null,lock:null,hide:null};
const node=(id:string,x:number,opts={})=>({...root,id,x,pts:1,socket:false,branch:'green',kind:'param',
  targetType:'ALL',value:10,items:[{id:'cube',qty:10}],...opts});
const order=[{characterId:'a',groupingIds:['group']}];
const solo={singerType:'SOLO',characterIds:['a']};
const trigger={type:'MUSIC_SKILL_TREE_CHARACTER_AND_MUSIC_SINGER_TYPE',singerType:'SOLO'};
const yellow={kind:'songBonus',branch:'yellow',songTrigger:trigger};
function setup(boards:any,opts={},budget=30){
  const saves=Object.fromEntries(Object.keys(boards).map(owner=>[owner,{nodes:[],cards:{}}]));
  const ranks=Object.fromEntries(Object.keys(boards).map(owner=>[owner,1]));
  const plan={saves,ranks,bought:{},refunded:{},changes:[],resetCount:0};
  const ctx={options:{},globalBoard:{group:{}},allSongEffects:[]};
  const catalog={boards,boardPointLadder:[0,budget],boardLimits:{paramGroup:900,songBonus:100},connects:{}};
  const payload={account:{boards:saves,dreamRank:40},options:{},boardOpt:{branches:['green','red','blue','yellow'],
    maxResets:0,materials:{cube:100},infiniteMaterials:false,...opts}};
  const finish=(seed:any=plan,context:any=ctx,songs:any[]=[solo])=>
    completeBoardPlan(catalog,payload,seed,order,'a',{},songs,context);
  return {finish,plan,catalog,payload,ctx};
}

it('finishes every eligible Board beyond the expensive trade limits and preserves the input',()=>{
  const boards=Object.fromEntries(Array.from({length:54},(_,i)=>[i,[root,...Array.from({length:7},(_,n)=>node('G'+n,n+1)),
    node('extra',8,{kind:'rewardExp'})]]));
  const {finish,plan}=setup(boards,{infiniteMaterials:true});
  const result=finish();
  expect(result.changes).toHaveLength(54);
  expect(result.changes.every(c=>c.ptsSpent===7&&c.buys.length===7)).toBe(true);
  expect(result.bought.cube).toBe(54*70);
  expect(plan.saves[0].nodes).toEqual([]);
  expect(finish(result)).toBe(result);
});

it('shares actual stock, preserves protections and never spends prospective refunds twice',()=>{
  const path=[root,node('G',1),node('G2',2),node('disabled',-1,{branch:'blue'})];
  const {finish,plan}=setup({a:path,b:path,c:path},{materials:{cube:10},branches:['green'],
    protection:{a:'locked',b:'noResets'}},1);
  const result=finish({...plan,bought:{cube:10},refunded:{cube:10}});
  expect(result.saves.a.nodes).toEqual([]);
  expect(result.saves.b.nodes).toEqual(['G']);
  expect(result.saves.c.nodes).toEqual([]);
  expect(result.bought.cube).toBe(20);
  expect(result.resetCount).toBe(0);
});

it('buys required paths to a live song bonus, respecting caps, Dream Rank, materials and Board Points',()=>{
  const path=[root,node('work',1,{branch:'yellow',kind:'workReward',charTrigger:'WORK'}),
    node('group',2,yellow),node('exp',3,{kind:'rewardExp'}),node('more',4,{...yellow,lock:41})];
  const {finish,ctx}=setup({a:path});
  expect(finish().saves.a.nodes).toEqual(['work','group']);
  expect(finish(undefined,ctx,[]).saves.a.nodes).toEqual([]);
  expect(finish(undefined,ctx,[{...solo,characterIds:['other']}]).saves.a.nodes).toEqual([]);
  expect(finish(undefined,{...ctx,allSongEffects:[{trigger,owner:'a',value:100,kind:'songBonus'}]}).saves.a.nodes).toEqual([]);
  for(const {finish} of [setup({a:path},{},1),setup({a:path},{materials:{cube:19}}),setup({a:path},{branches:['green']})])
    expect(finish().saves.a.nodes).toEqual([]);
});

it('counts generation and Connect effects already in the formation and stops at the shared cap',()=>{
  const group={kind:'paramGroup',targetGrouping:'group',value:50};
  const path=[root,node('G',1,group),node('G2',2,group)];
  const {finish,catalog,plan,ctx}=setup({a:path,b:path});
  Object.assign(catalog.connects,{boost:{extent:[[1,0]],levels:[{permil:1000}]}});
  plan.saves.a.cards={S:'boost'};
  const result=finish(plan,{...ctx,globalBoard:{group:{group:800}}});
  expect(result.saves.a.nodes).toEqual(['G']);
  expect(result.saves.b.nodes).toEqual([]);
  expect(result.bought.cube).toBe(10);
});

it('can reach a scoring node around a blocked material even when the shortest route costs too much',()=>{
  const link={kind:'workReward',charTrigger:'WORK'};
  const path=[root,node('closed',1,{...link,items:[{id:'rare',qty:1}]}),node('stat',2),
    node('first',0,{...link,y:1}),node('second',1,{...link,y:1}),node('third',2,{...link,y:1})];
  const result=setup({a:path},{materials:{cube:40}}).finish();
  expect(result.saves.a.nodes).toEqual(['first','second','third','stat']);
  expect(result.bought).toEqual({cube:40});
});

it('finds the six-point path to Sense on Sora’s Board when the first two-step route costs eight',()=>{
  const owner='chr-00001',nodes=data.boards[owner];
  const {payload,plan,ctx}=setup({[owner]:nodes},{branches:['green'],infiniteMaterials:true});
  const green=nodes.filter(n=>n.branch==='green'&&n.id<='G-016'&&!['G-011','G-014'].includes(n.id));
  plan.saves[owner].nodes=['B-001','B-002','B-003',...green.map(n=>n.id)];
  plan.ranks[owner]=12;
  const team=[data.cards.find(c=>!c.groupingIds.includes('grp-gen_0'))];
  const result=completeBoardPlan(data,payload,plan,team,owner,{},[],ctx);
  expect(result.changes).toMatchObject([{ptsBudget:36,ptsSpent:36,resets:[]}]);
  expect(result.changes[0].buys).toEqual([expect.stringMatching(/^G-0(19|20)$/),'G-018']);
});

it('keeps a cheaper detour through the same junction when stock runs out at the last node',()=>{
  const link={kind:'workReward',charTrigger:'WORK'};
  const path=[root,node('direct',1,{...link,items:[{id:'cube',qty:35}]}),
    node('junction',2,{...link,items:[]}),node('stat',3),
    node('first',0,{...link,y:1}),node('second',1,{...link,y:1}),node('third',2,{...link,y:1})];
  const result=setup({a:path},{materials:{cube:40}},5).finish();
  expect(result.saves.a.nodes).toEqual(['first','second','third','junction','stat']);
  expect(result.bought).toEqual({cube:40});
  expect(setup({a:path},{materials:{cube:39}},5).finish().changes).toEqual([]);
  expect(setup({a:path},{materials:{cube:40}},4).finish().changes).toEqual([]);
});

it('uses a new neighboring purchase as a shortcut instead of paying for a redundant link',()=>{
  const path=[root,node('work',1,{kind:'workReward',charTrigger:'WORK'}),
    node('last',1,{y:1}),node('high',0,{y:1,value:100})];
  const result=setup({a:path},{materials:{cube:20}},2).finish();
  expect(result.saves.a.nodes).toEqual(['high','last']);
  expect(result.bought).toEqual({cube:20});
});

it('cancels a planned reset only when its refund is still available',()=>{
  const {finish,plan,payload}=setup({a:[root,node('G',1)]},{maxResets:1,materials:{cube:0}});
  plan.saves.a.nodes=['G'];
  const pending={...plan,saves:{a:{nodes:[],cards:{}}},changes:[{owner:'a',resets:['G'],buys:[],connects:[]}],
    resetCount:1,refunded:{cube:10},bought:{cube:10}};
  expect(finish(pending)).toBe(pending);
  const restored=finish({...pending,bought:{}});
  expect(restored.resetCount).toBe(0);
  expect(restored.refunded.cube).toBe(0);
  expect(restored.saves.a.nodes).toEqual(['G']);
  Object.assign(payload.boardOpt,{noRefund:true});
  expect(finish({...pending,bought:{},refunded:{}}).resetCount).toBe(0);
});

it('limits red to the leader and blue to the actual five, including a leader outside the team',()=>{
  const path=[root,node('leader',1,{branch:'red',charTrigger:'SET_LIVE_LEADER'}),
    node('personal',-1,{branch:'blue',targetType:'SKILL_TREE_CHARACTER'})];
  const {catalog,payload,plan,ctx}=setup({a:path,b:path,c:path});
  const result=completeBoardPlan(catalog,payload,plan,order,'b',{},[],ctx);
  expect(result.saves.a.nodes).toEqual(['personal']);
  expect(result.saves.b.nodes).toEqual(['leader']);
  expect(result.saves.c.nodes).toEqual([]);
});

it('scores each remaining activation path even after three improvements and declines harmful timing',()=>{
  const skills=Array.from({length:6},(_,i)=>node('chance'+i,i+1,{branch:'blue',kind:'activeChance'}));
  const {plan,catalog,payload}=setup({a:[root,...skills,node('timing',7,{branch:'blue',kind:'activeFreq'})]});
  // Each new node is a separate leaf. Buying a deeper node must not shortcut the test.
  const forks=skills.map((n,i)=>({...n,x:i+1,y:1}));
  catalog.boards.a=[root,...skills.map((_,i)=>node('base'+i,i+1,{kind:'life',branch:'blue'})),...forks,
    node('timing',-1,{branch:'blue',kind:'activeFreq'})];
  plan.saves.a.nodes=skills.map((_,i)=>'base'+i);
  const evaluate=(p:any)=>({plan:p,leaderChar:'a',score:p.saves.a.nodes.length-(p.saves.a.nodes.includes('timing')?3:0)});
  const best=refineResources(catalog,payload,evaluate(plan),order,{},[],evaluate,(a,b)=>b.score-a.score);
  expect(best.plan.saves.a.nodes).toHaveLength(12);
  expect(best.plan.saves.a.nodes).not.toContain('timing');
});

it('distinguishes off-sample conditions and only reuses identical capped song effects',()=>{
  const {ctx}=setup({});
  const key=(value:number)=>rangeBoardKey({...ctx,board:new Map(),boardLeader:new Map(),data:{boardLimits:{songBonus:100}},
    allSongEffects:[{trigger,owner:'a',kind:'songBonus',value}]},order,'a',[{...solo,characterIds:['other']},solo]);
  expect(key(99)).not.toBe(key(100));
  expect(key(100)).toBe(key(101));
});

it('rechecks old purchases after a shared cap changes and keeps only necessary side paths',()=>{
  const chart={singerType:'ALL',characterIds:[]};
  const shared={...trigger,singerType:'ALL'};
  const path=[root,node('work',1,{kind:'workReward',branch:'yellow',charTrigger:'WORK'}),
    node('song',2,{...yellow,value:100,songTrigger:shared}),node('bonus',-1,{kind:'rewardExp'})];
  const {catalog,payload,ctx,plan}=setup({a:path,b:path});
  const saves=Object.fromEntries(['a','b'].map(id=>[id,{nodes:['work','song','bonus'],cards:{}}]));
  const changes=['a','b'].map(owner=>({owner,buys:saves[owner].nodes,connects:[],resets:[]}));
  const paid={...plan,changes,saves,bought:{cube:60}};
  const context={...ctx,data:catalog,allSongEffects:changes.map(({owner})=>({
    owner,nodeId:'song',kind:'songBonus',trigger:shared,value:100}))};
  const trim=()=>trimBoardPurchases(catalog,payload,paid,order,'a',{},[chart],context);
  const result=trim();
  expect(result.bought.cube).toBe(20);
  expect(result.changes).toHaveLength(1);
  expect(result.changes[0].buys).toEqual(['work','song']);
  expect(result.resetCount).toBe(0);
  Object.assign(payload.boardOpt,{keep:{targets:{holowork:true,memberExp:true}}});
  expect(trim().bought.cube).toBe(40);
});

function reineStrip({extension=[],occupied=false,existing=0,options={}}:{
  extension?:string[],occupied?:boolean,existing?:number,options?:object
}={}){
  const owner='chr-03006',leader='chr-00026',topology=data.boards[owner];
  const nodes=['Y-001','Y-002','Y-005','Y-006','Y-007','Y-008','S-004',...extension];
  const buys=nodes.slice(existing);
  const {catalog,payload,ctx,plan}=setup({[owner]:topology},{materials:{
    'item-skill_tree_content-1':500,'item-skill_tree_content-2':100},...options},161);
  const members=[data.cards.find(c=>c.characterId===owner)!];
  const cards={'S-001':'current',...(occupied?{'S-004':'new'}:{})};
  plan.saves[owner]={nodes:nodes.slice(0,existing),cards:{'S-001':'current'}};
  const bought:Record<string,number>={};
  for(const id of buys)for(const item of topology.find(n=>n.id===id)!.items)
    bought[item.id]=(bought[item.id]??0)+item.qty;
  const paid={...plan,saves:{[owner]:{nodes,cards}},bought,
    changes:[{owner,buys,resets:[],connects:occupied?[{socket:'S-004',cardId:'new'}]:[]}]};
  const allSongEffects=referenceBoardNodeValues(owner,catalog,paid.saves,{},40)
    .filter(({node})=>node.songTrigger).map(({node,value})=>({owner,nodeId:node.id,kind:node.kind,trigger:node.songTrigger,value}));
  const trim=(ids=['m0206','m0094','m0037'])=>trimBoardPurchases(catalog,payload,paid,members,leader,{},
    ids.map(id=>data.songs.find(s=>s.id===id)!),{...ctx,data:catalog,allSongEffects});
  return {trim,paid,owner};
}

it('removes an empty Connect dead end and its entire unused path on a Watame team with Reine',()=>{
  const {trim,paid,owner}=reineStrip();
  expect(paid.bought).toEqual({'item-skill_tree_content-1':190,'item-skill_tree_content-2':10});
  for(const result of [trim(),trim(['m0165'])]){ // HAO features Reine, but it is a duet.
    expect(result.saves[owner]).toEqual({nodes:[],cards:{'S-001':'current'}});
    expect(result.changes).toEqual([]);
    expect(Object.values(result.bought).every(n=>n===0)).toBe(true);
    expect(result.refunded).toEqual({});
    expect(result.resetCount).toBe(0);
  }
  expect(paid.saves[owner].nodes).toHaveLength(7);
  expect(trim(['m0054']).saves[owner].nodes).toEqual(paid.saves[owner].nodes.slice(0,5));
});

it('keeps existing nodes, occupied slots and required bridges without buying keep-only rewards',()=>{
  const {trim,owner}=reineStrip({existing:2,options:{protection:{'chr-03006':'noResets'}}});
  expect(trim().saves[owner].nodes).toEqual(['Y-001','Y-002']);
  const occupied=reineStrip({occupied:true});
  expect(occupied.trim()).toBe(occupied.paid);
  const bridge=reineStrip({extension:['Y-009','Y-010','Y-011']});
  expect(bridge.trim(['m0165'])).toBe(bridge.paid);
  const options={keep:{targets:{'holowork:lesson':null}}};
  expect(reineStrip({options}).trim().saves[owner].nodes).toEqual([]);
  const work=reineStrip({existing:6,options});
  expect(work.trim().saves[owner].nodes).toEqual(work.paid.saves[owner].nodes.slice(0,6));
});

it('removes off-leader red and off-lineup blue spending on every real Board, even at unlimited stock',()=>{
  const {catalog,payload,ctx,plan}=setup(data.boards,{infiniteMaterials:true,maxBoardPoints:true});
  const leader='chr-00026',onTeam='chr-03006',members=[data.cards.find(c=>c.characterId===onTeam)!];
  const buys=['B-001','B-002','R-001','R-002'];
  const changes=Object.keys(data.boards).map(owner=>({owner,buys,resets:[],connects:[]}));
  const saves=Object.fromEntries(changes.map(({owner})=>[owner,{nodes:buys,cards:{}}]));
  const bought:Record<string,number>={};
  for(const {owner} of changes)for(const n of data.boards[owner])if(buys.includes(n.id))
    for(const item of n.items)bought[item.id]=(bought[item.id]??0)+item.qty;
  const paid={...plan,changes,saves,bought};
  const trim=(songs:any[])=>trimBoardPurchases(catalog,payload,paid,members,leader,{},songs,ctx);
  const group={singerType:'GROUP',characterIds:[leader,onTeam]};
  const result=trim([group]);
  expect(result.changes).toHaveLength(2);
  expect(result.saves[leader].nodes).toEqual(['R-001','R-002']);
  expect(result.saves[onTeam].nodes).toEqual(['B-001','B-002']);
  expect(trim([{...solo,characterIds:[onTeam]}]).saves[leader].nodes).toEqual(['R-001']);
  Object.assign(payload.boardOpt,{objective:'unitScore'});
  expect(trim([group]).saves[leader].nodes).toEqual(['R-001']);
  expect(result.resetCount).toBe(0);
});

it('removes non-scoring red leaves and keeps actual green bonus targets and their links',()=>{
  const red={charTrigger:'SET_LIVE_LEADER',branch:'red'};
  const nodes=[root,node('life',1,{...red,kind:'life'}),node('skill',2,{...red,kind:'leaderActiveAdd'}),
    node('level',3,{...red,kind:'leaderActiveLevel'}),node('xp',4,{...red,kind:'rewardExp'}),
    node('gold',5,{...red,kind:'rewardQty'}),node('exp',-1,{kind:'rewardExp'}),
    node('reward',-2,{kind:'rewardQty'}),node('mini',-3,{kind:'miniGameReward',variant:'circuit'})];
  const keep={targets:{holomemSkill:null,holomemSkillUp:null,leaderExp:null,leaderGold:null,
    memberExp:0,memberGold:null,'minigame:circuit':0}};
  const {plan,ctx,catalog,payload}=setup({a:nodes},{keep});
  const buys=nodes.slice(1).map(n=>n.id);
  const paid={...plan,saves:{a:{nodes:buys,cards:{}}},changes:[{owner:'a',buys,resets:[],connects:[]}],bought:{cube:80}};
  const trim=()=>trimBoardPurchases(catalog,payload,paid,order,'a',{},[solo],ctx);
  expect(trim().saves.a.nodes).toEqual(['exp','reward','mini']);
  Object.assign(payload.boardOpt,{keep:{targets:{memberExp:0}}});
  expect(trim().saves.a.nodes).toEqual(['exp']);
  Object.assign(payload.boardOpt,{keep:{targets:{}}});
  expect(trim().changes).toEqual([]);
});

it('keeps the cheaper of two equivalent group bonuses regardless of Board order',()=>{
  const group={kind:'paramGroup',targetGrouping:'group',targetType:'CHARACTER_GROUPING',value:900};
  const {catalog,payload,ctx,plan}=setup({a:[root,node('G',1,group)],
    b:[root,node('G',1,{...group,items:[{id:'cube',qty:30}]})]});
  const changes=['a','b'].map(owner=>({owner,buys:['G'],resets:[],connects:[]}));
  const saves=Object.fromEntries(changes.map(({owner,buys})=>[owner,{nodes:buys,cards:{}}]));
  const context={...ctx,globalBoard:{group:{group:1800}}};
  for(const edits of [changes,changes.slice().reverse()]){
    const paid={...plan,changes:edits,saves,bought:{cube:40}};
    const result=trimBoardPurchases(catalog,payload,paid,order,'a',{},[],context);
    expect(result.bought.cube).toBe(10);
    expect(result.saves.a.nodes).toEqual(['G']);
    expect(result.saves.b.nodes).toEqual([]);
  }
});

it.each([true,false])('unblocks removable dead ends before comparing capped song costs (PC %s)',pc=>{
  const shared={...trigger,singerType:'ALL'},chart={singerType:'ALL',characterIds:[]};
  const effect={...yellow,songTrigger:shared,value:100};
  const {catalog,payload,ctx,plan}=setup({
    a:[root,node('song',1,effect)],
    b:[root,node('song',1,{...effect,items:[{id:'hex',qty:1}]}),node('slot',2,{kind:null,socket:true,items:[]})],
  },{materials:{cube:10,hex:1}});
  Object.assign(catalog,{boardItems:{hex:{kind:'hexa'}}});
  const saves={a:{nodes:['song'],cards:{}},b:{nodes:['song','slot'],cards:{}}};
  const changes=Object.entries(saves).map(([owner,board])=>({owner,buys:board.nodes,resets:[],connects:[]}));
  const paid={...plan,changes,saves,bought:{cube:10,hex:1}};
  const context={...ctx,options:{pc},data:catalog,allSongEffects:changes.map(({owner})=>({
    owner,nodeId:'song',kind:'songBonus',trigger:shared,value:100}))};
  const result=trimBoardPurchases(catalog,payload,paid,order,'a',{},[chart],context);
  expect(result.bought).toEqual({cube:10,hex:0});
  expect(result.saves.b.nodes).toEqual([]);
  expect(result.saves.a.nodes).toEqual(['song']);
});

it('reaches every applicable stat path on the real catalog without targeting side rewards',()=>{
  const leader='chr-03005',members=[data.cards.find(c=>c.characterId===leader)!];
  const ranks=Object.fromEntries(Object.keys(data.boards).map(owner=>[owner,data.boardPointLadder.length-1]));
  const {plan,payload,ctx}=setup(data.boards,{infiniteMaterials:true});
  const result=completeBoardPlan(data,payload,{...plan,ranks},members,leader,{},data.songs,ctx);
  const original=referenceBoardNodeValues(leader,data,result.saves,{},40);
  expect(original.some(e=>e.node.branch==='red')).toBe(true);
  expect(original.some(e=>e.node.branch==='blue')).toBe(true);
  expect(original.some(e=>e.node.kind==='songBonus'&&referenceBoardSongMatches(e.node.songTrigger,leader,
    {song:{singerType:'SOLO',characterIds:[leader]},data}))).toBe(true);
  for(const {owner,ptsSpent,ptsBudget} of result.changes){
    const nodes=data.boards[owner],board=result.saves[owner];
    expect(ptsSpent).toBeLessThanOrEqual(ptsBudget);
    expect(boardReachability(nodes,board,40)?.spent).toBe(ptsSpent);
    for(const n of nodes){
      if(n.branch==='green'&&n.kind==='param')expect(board.nodes).toContain(n.id);
      if(n.branch==='red'&&owner!==leader||n.branch==='blue'&&owner!==leader||
        ['miniGameReward','rewardExp','rewardQty'].includes(n.kind??''))expect(board.nodes).not.toContain(n.id);
    }
  }
});
