import {describe,expect,it} from 'vitest';
import {applyPriorityCard,priorityCandidates,priorityGpuHelpers,priorityLanes,upgradeWorkerLimit,criticalSearchMemory,searchCardPriority} from './card-priority.js';
import {prepareReferenceSearch} from './reference-team-solver.js';
import {priorityWindow} from './card-priority-results.js';
import {runClock} from './optimizer-progress.js';
import {MobileCoverageError} from './reviewed-mobile-search.js';

const ids=['owned','new','full','small',...Array.from({length:12},(_,i)=>'extra'+i)];
const data={
  cards:ids.map(id=>({id,characterId:id,maxLevel:id==='small'?60:80,maxBloom:5,rarity:id==='small'?3:5,cardLevelGroupId:'levels'})),
  costumes:{fresh:{cardId:'new'},standard:{cardId:'owned'}},
  powerUpLadder:{levels:[[50,5],[80,10]]},connects:{owned:{}},
};
const input={
  options:{goal:'next',cardPool:'owned',sortBy:'avg'},objective:'unitScore',
  cards:[{cardId:'owned',level:70,potentialUpgradeCount:3},{cardId:'full',level:80,potentialUpgradeCount:5}],
  members:[],boards:[{characterId:'other',releasedSkillTreeNodeGroupIds:['slot'],
    connectedSkillTreeNodeGroupIds:['slot'],connectedSkillTreeNodeCardIds:['owned']}],
  nextEntry:{level:80,bloom:0},upgradeBonusPermyriad:540,
  priority:{ids:['owned','new','full','small','owned'],kind:'both',depth:'thorough',limit:5,excluded:[]},
};
type Case=typeof input&{priorityCard?:{id:string},boardOpt?:{branches:string[]}};
const makeTeam=(id:string,value:number)=>({cardIds:[id],displayUnitScore:value,leaderChar:'leader',outfitId:'standard'});
const quiet=()=>{};
describe('one-copy priority searches',()=>{
  it('restarts all trials when only the original Connect tier lacks coverage, without swallowing other errors',async()=>{
    const query={...input,reviewedMobile:true,objective:'score',priority:{...input.priority,ids:['owned']}};
    let verified=true;
    const simulate=async(trial:Case&{reviewedMobile:boolean})=>{
      verified=trial.reviewedMobile;
      return {scoringModel:verified?'steam':'game-pc-estimate',results:[{...makeTeam('owned',1),score:trial.priorityCard?125:100}]};
    };
    const rank=(error:Error)=>searchCardPriority(data,query,simulate,quiet,undefined,1,()=>{
      if(verified)throw error;
      return {score:104};
    });
    expect(await rank(new MobileCoverageError('server-board-song-bonus-composition'))).toMatchObject({
      scoringModel:'game-pc-estimate',priority:{baseline:104,rows:[{gain:21}]}});
    await expect(rank(Error('inventory'))).rejects.toThrow('inventory');
  });
  it('does not credit unchanged Connect strength for a lineup Bloom',async()=>{
    const run=async(trial:Case)=>({results:[makeTeam('owned',trial.priorityCard?110:100)]});
    const query={...input,priority:{...input.priority,ids:['owned']}};
    const owned={level2Bloom:5,levels:[{permil:55},{permil:75}]};
    const result=await searchCardPriority({...data,connects:{owned}},query,run,quiet);
    expect(result.priority.rows[0].roles).toEqual(['Lineup']);
  });
  it.each(['unitScore','score','event','eventPoints','holomemLb'])('settles every %s gain against stronger no-purchase controls',async objective=>{
    const query={...input,objective,boardOpt:{branches:['blue']}};
    const row=(value:number)=>({displayUnitScore:value,score:value,maxScore:value,eventPointsAvg:value,eventPointsMax:value,
      ratingTotal:value,value,secondary:value,tieScore:0,otherScore:0});
    const simulate=async(trial:Case)=>{
      const id=trial.priorityCard?.id??'base';
      const value=id==='base'?100:id==='owned'?125:110;
      return {results:[{...makeTeam(id,value),...row(value)}],ratingTotal:objective==='holomemLb'?value:undefined};
    };
    for(const lanes of [1,3]){
      const {priority}=await searchCardPriority(data,query,simulate,quiet,undefined,lanes,
        (trial:any)=>row(trial.team.cardIds[0]==='owned'?101:110));
      expect(priority.baseline).toBe(110);
      expect(priority.rows.map((r:any)=>r.gain)).toEqual([15,0,0]);
      expect(priority.rows[1].roles).toEqual([]);
    }
  });
  it('uses the cheaper Board bill for equal gains without changing a real one-point gain',async()=>{
    const result=await searchCardPriority(data,input,async(trial:Case)=>{
      const id=trial.priorityCard?.id??'base';
      const value=id==='base'?100:id==='small'?121:120;
      const plan={resetCount:0,bought:{cube:id==='owned'?1:50}};
      return {results:[{...makeTeam(id,value),plan}]};
    },quiet);
    expect(result.priority.rows.map((r:any)=>[r.id,r.gain])).toEqual([['small',21],['owned',20],['new',20]]);
  });
  it('applies the pull to the effective account, once, independently and without spending anything',async()=>{
    const query={...input,nextDeck:['full'],boardOpt:{branches:['yellow'],materials:{yellow:125},maxResets:1,protection:{other:'locked'}}};
    const snapshot=structuredClone(query);
    const calls:string[]=[];
    const result=await searchCardPriority(data,query,async(trial:Case)=>{
      const payload=prepareReferenceSearch(data,trial);
      const id=trial.priorityCard?.id??'base';
      calls.push(id);
      expect(trial.options).toMatchObject({goal:'holomem',focusCardIds:['full']});
      if(trial.priorityCard)applyPriorityCard(data,payload,trial);
      expect(payload.boardOpt).toMatchObject(query.boardOpt);
      expect(payload.account.owned.owned).toMatchObject({level:70,bloom:id==='owned'?4:3});
      expect(payload.account.ownedCostumeIds).toEqual(id==='new'?['fresh']:[]);
      expect(payload.options.powerUpOverride).toBe(id==='new'?550:id==='small'?545:540);
      return {results:[{...makeTeam('full',id==='base'?100:id==='owned'?120:id==='new'?105:95),outfitId:id==='new'?'fresh':'standard'}]};
    },quiet);
    expect(query).toEqual(snapshot);
    expect(calls).toEqual(['base','owned','new','small']);
    expect(result.priority.rows).toMatchObject([
      {id:'owned',level:70,previousBloom:3,bloom:4,gain:20,roles:['Connect']},
      {id:'new',level:80,bloom:0,gain:5,roles:['Outfit','Power-Up']},
      {id:'small',level:60,gain:0,value:100},
    ]);
  });

  it('counts a planned card as owned and advances a custom Bloom only once',()=>{
    const query={...input,plannedCards:[{cardId:'new',level:71,potentialUpgradeCount:2,levelLimitBreakCount:3}],
      customLevel:50,customBloom:3,options:{...input.options,cardPool:'ownedCustom',excludeThreeStars:true},
      priority:{...input.priority,kind:'bloom'}};
    const payload=prepareReferenceSearch(data,query);
    const eligible=priorityCandidates(data,query,payload.account);
    expect(eligible).toEqual([{id:'new',level:71,isNew:false,previousBloom:3,bloom:4}]);
    applyPriorityCard(data,payload,{...query,priorityCard:eligible[0]});
    expect(payload.account.owned.new).toMatchObject({level:71,bloom:4,sp:3});
    expect(payload.options.powerUpOverride).toBe(540);
  });

  it.each([
    ['score','avg',102],['score','max',230],['event','avg',102],['event','max',230],
    ['eventPoints','avg',14],['eventPoints','max',25],['unitScore','avg',300],
  ])('uses the chosen %s / %s metric',async(objective,sortBy,value)=>{
    const query={...input,objective,options:{...input.options,sortBy}};
    const {priority}=await searchCardPriority(data,query,async(trial:Case)=>{
      const id=trial.priorityCard?.id??'base',factor=trial.priorityCard?2:1;
      return {results:[{...makeTeam(id,150*factor),score:51*factor,maxScore:115*factor,
        eventPointsAvg:7*factor,eventPointsMax:12.5*factor}]};
    },quiet);
    expect(priority.rows[0]).toMatchObject({value,gain:value/2});
  });

  it('uses total rating and retains distinct song teams, including a benefit on the third chart',async()=>{
    const query={...input,objective:'holomemLb',useBoards:false,ratingSongCount:1,priority:{...input.priority,ids:['owned']}};
    const {priority}=await searchCardPriority(data,query,async(trial:Case&{ratingSongCount:number})=>{
      expect(trial.ratingSongCount).toBeGreaterThanOrEqual(3);
      return {ratingTotal:trial.priorityCard?1601:1599,ratingGroups:['a','b','owned'].map(id=>({results:[makeTeam(id,123)]}))};
    },quiet);
    expect(priority.rows[0]).toMatchObject({gain:2,value:1601,roles:['Lineup']});
    expect(priority.rows[0].ratingGroups[2].results[0].priorityId).toBe('owned');
  });

  it('can switch leaders for best projected placement while rating stays lower',async()=>{
    const query={...input,objective:'holomemLb',priority:{...input.priority,ids:['new']},
      ratingPlacementRows:{a:[[1,300],[2,290]],b:[[1,190],[2,180]]}};
    const {priority}=await searchCardPriority(data,query,async(trial:Case)=>({
      ratingLeaders:[{leaderId:'a',name:'A',ratingTotal:250,results:[makeTeam('a',0)]},
        {leaderId:'b',name:'B',ratingTotal:trial.priorityCard?200:185,results:[makeTeam('new',0)]}],
    }),quiet);
    expect(priority.rows[0]).toMatchObject({baseline:2,value:1,gain:1,leaderId:'b'});
  });

  it('keeps the stronger rating even if both placements are outside the top 100',async()=>{
    const query={...input,objective:'holomemLb',priority:{...input.priority,ids:['new']},
      ratingPlacementRows:{a:[[100,2000]]}};
    const {priority}=await searchCardPriority(data,query,async(trial:Case)=>({
      ratingLeaders:[{leaderId:'a',name:'A',ratingTotal:trial.priorityCard?1900:1700,
        results:[makeTeam(trial.priorityCard?'new':'owned',0)]}],
    }),quiet);
    expect(priority.rows[0]).toMatchObject({baseline:101,value:101,gain:0,baselineSecondary:1700,secondary:1900,
      team:{priorityId:'new'},roles:['Lineup','Power-Up']});
  });

  it.each([[80,540],[70,545],[1,550]])('credits only extra Power-Up for a real Lv%d card outside Planner goals',(level,expected)=>{
    const query={...input,cards:[{...input.cards[0],level}],plannedCards:[input.cards[1]],powerUpPreset:'auto'};
    const payload=prepareReferenceSearch(data,query);
    applyPriorityCard(data,payload,{...query,priorityCard:{id:'owned',level:80,bloom:0}});
    expect(payload.options.powerUpOverride).toBe(expected);
  });

  it('rechecks the whole pool rather than mixing verified and fallback values',async()=>{
    const query={...input,objective:'score',reviewedMobile:true};
    const {priority,scoringModel}=await searchCardPriority(data,query,async(trial:Case&{reviewedMobile:boolean})=>{
      const id=trial.priorityCard?.id??'base';
      const verified=trial.reviewedMobile&&id!=='new';
      return {scoringModel:verified?'mobile':'website',results:[{...makeTeam(id,0),score:(verified?300:200)+(trial.priorityCard?2:0)}]};
    },quiet);
    expect(scoringModel).toBe('website');
    expect(priority.baseline).toBe(200);
    expect(priority.rows.map((r:{gain:number})=>r.gain)).toEqual([2,2,2]);
  });

  it('does not retry a failed GPU queue if another lane reports mixed coverage',async()=>{
    const query={...input,objective:'score',useGpu:true,reviewedMobile:true,boardOpt:{branches:['yellow']}};
    let baselines=0;
    const result=searchCardPriority(data,query,async(trial:Case,_report:Function,lane?:number)=>{
      if(!trial.priorityCard)baselines++;
      if(lane===1)throw Error('GPU device lost');
      return {scoringModel:trial.priorityCard?'website':'mobile',results:[{...makeTeam('owned',0),score:100}]};
    },quiet,undefined,2);
    await expect(result).rejects.toThrow('GPU device lost');
    expect(baselines).toBe(1);
  });

  it('bounds resident workers using free commit space even on a high-core PC',()=>{
    const hardware={hardwareConcurrency:20,deviceMemory:32};
    const query={...input,objective:'score',options:{scoringMode:'generic'},useGpu:true,priority:{ids}};
    const size=(free:number|null,changes={},capacity=16)=>upgradeWorkerLimit({...query,...changes},capacity,free,hardware);
    expect(size(7000)).toBe(1);
    expect(size(null)).toBe(1);
    expect(size(15000)).toBe(2);
    expect(size(15000,{},1)).toBe(1);
    expect(size(3000)).toBe(0);
    expect(size(7000,{useGpu:false})).toBe(4);
    expect(size(3000,{useGpu:false})).toBe(2);
    expect(size(7000,{objective:'holomemLb'})).toBe(2);
    expect(size(7000,{objective:'unitScore'})).toBe(3);
    expect(criticalSearchMemory(512)).toBe(true);
    expect(criticalSearchMemory(null)).toBe(false);
    expect(criticalSearchMemory(2048)).toBe(false);
  });

  it('only expands a large GPU queue with both memory and cores to spare',()=>{
    const helpers=(count:number,t:number,m?:number)=>priorityGpuHelpers(count,{hardwareConcurrency:t,deviceMemory:m});
    expect(helpers(84,20,32)).toBe(6);
    expect(helpers(42,20,32)).toBe(6);
    expect(helpers(84,16,16)).toBe(6);
    expect(helpers(84,20,8)).toBe(4);
    expect(helpers(84,20)).toBe(4);
    expect(helpers(84,8,32)).toBe(4);
    expect(helpers(24,20,32)).toBe(4);
  });

  it.each(['thorough','quick'])('ranks concurrent %s GPU trials exactly like serial ones with monotonic progress',async depth=>{
    const query={...input,useGpu:true,priority:{...input.priority,ids,depth,excluded:['small']},boardOpt:{branches:['blue']}};
    const active=new Set<number>(),ticks:number[]=[];
    let peak=0,funded=false;
    const run=async(trial:Case,progress:Function,lane?:number)=>{
      const id=trial.priorityCard?.id??'base';
      if(lane!==undefined){
        expect(active.has(lane)).toBe(false);
        active.add(lane);
        if(trial.boardOpt)funded=true;
        peak=Math.max(active.size,peak);
        progress(0,1,.7);
        await new Promise(resolve=>setTimeout(resolve,lane===0?3:1));
        progress(0,1,.3);
        active.delete(lane);
      }
      const gain=trial.boardOpt&&id==='owned'?100:ids.indexOf(id)+1;
      return {results:[makeTeam(id,100+gain)]};
    };
    const serial=await searchCardPriority(data,query,run,quiet,()=>['owned']);
    const parallel=await searchCardPriority(data,query,run,(_n:number,_m:number,fraction:number)=>ticks.push(fraction),()=>['owned'],4);
    expect(peak).toBeGreaterThan(1);
    expect(funded).toBe(true);
    expect(ticks).toEqual([...ticks].sort((a,b)=>a-b));
    expect(ticks.every(n=>n>=0&&n<=1)).toBe(true);
    expect(parallel).toEqual(serial);
  });

  it.each([1,3])('times a serial baseline followed by %i simultaneous card trials',async workers=>{
    const rewards=ids.slice(4,10);
    const query={...input,objective:'score',useGpu:true,boardOpt:{branches:['blue']},
      priority:{...input.priority,ids:rewards}};
    let time=0;
    const clock=runClock('priority-batches-'+workers,()=>time);
    const ticks:number[]=[];
    await searchCardPriority(data,query,async(trial:Case,progress:Function)=>{
      if(!trial.priorityCard)time=20000;
      progress(1,1,1);
      return {results:[{...makeTeam(trial.priorityCard?.id??'owned',100),score:100}]};
    },(done:number,total:number,fraction:number,phase:string)=>{
      expect(total).toBe(7);
      ticks.push(fraction);
      clock.update({fraction,phase});
      if(!done&&time)expect(clock.read().remaining).toBe(20*rewards.length/workers);
    },undefined,workers);
    expect(ticks.at(-1)).toBe(1);
    expect(ticks).toEqual([...ticks].sort((a,b)=>a-b));
  });

  it('shares worker capacity without nesting the leader pool',()=>{
    const input={objective:'score',boardOpt:{},useGpu:false};
    expect(priorityLanes(input,16)).toBe(4);
    expect(priorityLanes(input,6)).toBe(1);
    expect(priorityLanes({...input,objective:'score',options:{scoringMode:'generic'}},6)).toBe(1);
    expect(priorityLanes({...input,objective:'unitScore'},16)).toBe(1);
    expect(priorityLanes({...input,objective:'holomemLb',useGpu:true},6)).toBe(7);
    expect(priorityLanes({...input,ratingLeaderIds:['a','b'],useGpu:true},6)).toBe(1);
    expect(priorityLanes({...input,boardOpt:null},16)).toBe(1);
  });

  it.each(['score','event','eventPoints','holomemLb'])('preserves %s score, tiebreaks and order across trial lanes',async objective=>{
    for(const useGpu of [false,true]){
      const query={...input,objective,useGpu,priority:{...input.priority,ids,depth:'thorough'},boardOpt:{branches:['yellow']}};
      const lanes=new Set<number>();
      const run=async(trial:Case,_progress:Function,lane?:number)=>{
        if(lane!==undefined)lanes.add(lane);
        const id=trial.priorityCard?.id??'base';
        const value=100+ids.indexOf(id);
        const team={...makeTeam(id,value),score:value,maxScore:value+15,eventPointsAvg:value,eventPointsMax:value+15};
        return {results:[team],ratingTotal:value,ratingGroups:[{results:[team]}],scoringModel:'mobile'};
      };
      const serial=await searchCardPriority(data,query,run,quiet);
      const concurrent=await searchCardPriority(data,query,run,quiet,undefined,4);
      expect(lanes.size).toBeGreaterThan(1);
      expect(concurrent).toEqual(serial);
    }
  });

  it('checks candidates with Board potential while preserving the best current-Board picks',async()=>{
    const query={...input,priority:{...input.priority,ids,depth:'quick',excluded:['small']},boardOpt:{branches:['blue']}};
    const chosen:string[]=[];
    const {priority}=await searchCardPriority(data,query,async(trial:Case)=>{
      const id=trial.priorityCard?.id??'base';
      if(trial.boardOpt&&trial.priorityCard)chosen.push(id);
      const gain=trial.boardOpt&&id==='owned'?100:ids.indexOf(id)+1;
      return {results:[makeTeam(id,100+gain)]};
    },quiet,()=>['owned']);
    expect(chosen).toHaveLength(10);
    expect(chosen).not.toContain('small');
    expect(chosen).toEqual(expect.arrayContaining(['owned','extra11','extra10','extra9','extra8','extra7']));
    expect(priority.rows[0]).toMatchObject({id:'owned',gain:100,screened:false});
  });

  it('retains optimized reserves and separates screened estimates from full results',async()=>{
    const query={...input,priority:{...input.priority,ids,depth:'quick',excluded:['small']},boardOpt:{branches:['yellow']}};
    let calls=0;
    const {priority}=await searchCardPriority(data,query,async(trial:Case)=>{
      const id=trial.priorityCard?.id??'base';calls++;
      const power=trial.boardOpt?500:100;
      return {results:[makeTeam(id,power+ids.indexOf(id)+1)]};
    },quiet);
    expect(priority.completed).toBe(10);
    expect(priority.total).toBe(15);
    expect(priority.rows[0]).toMatchObject({id:'extra11',value:516,gain:16,screened:false});
    expect(priority.rows[10]).toMatchObject({screened:true,baseline:100});
    const before=calls;
    const {visible}=priorityWindow(priority,['extra11','extra10'],5,'');
    expect(visible[4]).toMatchObject({id:'extra5',screened:false});
    expect(calls).toBe(before);
  });
});
