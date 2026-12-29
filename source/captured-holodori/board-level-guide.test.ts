import {describe,expect,it} from 'vitest';
import {accountCharactersById,resolveBoardNodes,shortestBoardActivationPath} from '../hololive/vendor/shared/account-data';
import {boardLevelGuide,boardLevelSteps,levelForPoints,lineupBoardGuide,overviewBoardLevels} from './board-level-guide';

const suisei='chr-00018',sora='chr-00001',fubuki='chr-00006';
const index={cards:Object.fromEntries([suisei,sora,fubuki].map(id=>[id,{
  characterId:id,groupingIds:accountCharactersById.get(id)!.groupIds,
}]))};
const tracks=[
  {id:'solo',singerType:'SOLO',characterIds:[suisei]},
  {id:'unit',singerType:'GROUP',characterIds:[sora,suisei]},
  {id:'group',singerType:'ALL',characterIds:[]},
  {id:'other',singerType:'SOLO',characterIds:[sora]},
].map((song,i)=>({...song,charts:[{seconds:90,difficulty:'hard',difficultyLevel:15+i}]}));
const full=['red','green','blue','yellow'];
const team={leaderChar:fubuki,cardIds:[suisei]};
const setup={objective:'score',charts:[{songId:'solo'}]};
const hint=(owner:string,row=team,chart='solo')=>
  lineupBoardGuide(owner,row,{songId:chart},setup,index,tracks,full);

const board=(...nodes:string[])=>({nodes,cards:{}});
const steps=({boards={[suisei]:board()},branches=full,songs=tracks,chart='solo',objective='score',
  protection={},dreamRank=45,remaining={} as Record<string,number>,infiniteMaterials=true,fits=true}={})=>
  boardLevelSteps(team,{songId:chart},{objective,boardProtection:protection,
    boardBudget:{limits:{infiniteMaterials},imported:{},refundResets:true}},index,{songs,branches},boards,
    {remaining,fits},dreamRank);

describe('Board Plan level indicators',()=>{
  it('prioritizes selected points over optional paths and compares against the real level',()=>{
    const check=steps();
    expect(check(suisei,29,165)).toEqual({required:true,level:31,delta:2,points:165});
    expect(check(suisei,29,152,false)?.delta).toBe(1);
    expect(check(suisei,29,151,false)).toBeNull();
    expect(check(suisei,50,361)).toBeNull();
    expect(check(suisei,29,362)).toBeNull();
    expect(check(suisei,undefined,165)).toBeNull();
    expect(check(suisei,29,null)).toBeNull();
  });

  it('checks the whole route, actual singer, live remaining stock, branch and protection',()=>{
    const opts={branches:['yellow'],chart:'unit',infiniteMaterials:false};
    const path=shortestBoardActivationPath(resolveBoardNodes(suisei),[],'Y-003',45)!;
    const cost=resolveBoardNodes(suisei).filter(n=>path.nodeIds.includes(n.groupId))
      .reduce((sum,n)=>sum+n.costs[0].quantity,0);
    const available={...opts,remaining:{yellowCube:cost}};
    expect(steps(available)(suisei,1,0)).toEqual({required:false,level:3,points:3,delta:2,branch:'yellow'});
    expect(steps({...opts,remaining:{yellowCube:cost-1}})(suisei,1,0)).toBeNull();
    expect(steps({...available,protection:{[suisei]:'noResets'}})(suisei,1,0)?.delta).toBe(2);
    expect(steps({...available,protection:{[suisei]:'locked'}})(suisei,1,0)).toBeNull();
    expect(steps({...available,fits:false})(suisei,1,0)).toBeNull();
    expect(steps({...available,chart:'other'})(suisei,1,0)).toBeNull();
    expect(steps({...available,objective:'unitScore'})(suisei,1,0)).toBeNull();
    expect(steps({branches:['red']})(suisei,1,0)).toBeNull();
  });

  it('does not suggest an already capped song bonus from other Boards',()=>{
    const singers=[sora,fubuki,'chr-00002'];
    const songs=[{...tracks[1],characterIds:[...singers,suisei]}];
    const route=shortestBoardActivationPath(resolveBoardNodes(suisei),[],'Y-015',45)!;
    const full=board(...route.nodeIds,'Y-003');
    const opts={branches:['yellow'],chart:'unit',songs};
    const boards={[suisei]:board(),[sora]:full,[fubuki]:full};
    expect(steps({...opts,boards})(suisei,1,0)?.delta).toBe(2);
    for(const pc of [false,true]){
      const all={...boards,'chr-00002':full};
      const step=boardLevelSteps(team,{songId:'unit'},{pc,boardBudget:{limits:{infiniteMaterials:true}}},
        index,opts,all,{fits:true},45);
      expect(step(suisei,1,0)).toBeNull();
    }
  });

  it('ignores reward-only nodes, Dream Rank locks and generation bonuses at the shared cap',()=>{
    const base=resolveBoardNodes(suisei).filter(n=>n.type==='support'&&
      !n.effect?.type.includes('REWARD')).map(n=>n.groupId);
    const boards={[suisei]:board(...base.filter(id=>id!=='G-021')),[sora]:board(...base)};
    const opts={branches:['green'],boards};
    expect(steps(opts)(suisei,12,35)).toMatchObject({delta:1,points:38});
    expect(steps({...opts,dreamRank:29})(suisei,12,35)).toBeNull();
    expect(steps({...opts,boards:{...boards,'chr-00002':board(...base),'chr-00013':board(...base)}})(suisei,12,35)).toBeNull();
  });

  it('uses the projected Connect Bloom when the extra coverage reaches the song cap',()=>{
    const card='card-00007-4-cmmn-0000-00';
    const layout=board('Y-001','Y-002','Y-005','Y-006','Y-007','Y-008','S-004','Y-023','Y-026',
      'Y-027','Y-028','Y-029','Y-024','Y-016','Y-025','G-001','G-002','G-005');
    const boards={[suisei]:{...layout,cards:{'S-001':card}}};
    const next=(bloom:number)=>boardLevelSteps({...team,boardCards:{[card]:bloom}},null,
      {...setup,connectPool:{[card]:0},boardBudget:{limits:{infiniteMaterials:true}}},index,
      {songs:tracks,branches:['yellow']},boards,{fits:true},45)(suisei,12,36);
    expect(next(0)).toMatchObject({points:38,level:13,branch:'yellow'});
    expect(next(5)).toBeNull();
  });
});

describe('Board level hints',()=>{
  it('gives the roster the same targets as the individual level guides',()=>{
    const overview=overviewBoardLevels();
    expect(overview.map(row=>row.heading)).toEqual(['Leader + card','Leader only','On team','Off-team singer','Off-team support']);
    for(const owner of accountCharactersById.keys())expect(boardLevelGuide(owner),owner).toEqual(overview);
  });

  it('prices the current scoring routes on every member, including shared prerequisites only once',()=>{
    for(const owner of accountCharactersById.keys()){
      expect(boardLevelGuide(owner).map(row=>[row.one,row.all]),owner)
        .toEqual([[45,48],[36,39],[30,33],[19,23],[13,13]]);
    }
  });

  it('uses the level ladder at the selected point total without capping impossible edits',()=>{
    expect([0,150,151,152,160,361,362,null].map(p=>levelForPoints(suisei,p)))
      .toEqual([1,29,29,30,30,50,null,null]);
  });

  it('separates leader, own card, singer and generation eligibility',()=>{
    expect(hint(suisei)).toMatchObject({role:'Team member',level:30,points:160});
    expect(hint(suisei,{...team,leaderChar:suisei})).toMatchObject({role:'Leader + own card',level:45,points:307});
    expect(hint(suisei,{leaderChar:suisei,cardIds:[sora]})).toMatchObject({role:'Leader only',level:36,points:220});
    expect(hint(fubuki)).toMatchObject({role:'Leader only',points:167,level:31});
    expect(hint(suisei,{...team,cardIds:[sora]})).toMatchObject({role:'Off team',level:19,points:73});
    expect(hint(sora)).toMatchObject({points:38,level:13});
    expect(hint(fubuki,{...team,leaderChar:sora})).toMatchObject({points:35,level:12});
  });

  it('uses each rating or stage song, the merged range, and the enabled branches',()=>{
    expect(hint(suisei,team,'unit')).toMatchObject({points:153,songLabels:['Unit song']});
    expect(hint(suisei,team,'group')).toMatchObject({points:153,songLabels:['Group song']});
    expect(hint(suisei,team,'other')).toMatchObject({points:125,songLabels:[]});
    const merged={...team,scoringCharts:[{songId:'solo'},{songId:'unit'}]};
    expect(lineupBoardGuide(suisei,merged,null,setup,index,tracks,full)).toMatchObject({points:174,level:32});
    expect(lineupBoardGuide(suisei,merged,{songId:'other'},setup,index,tracks,full).points).toBe(125);
    const range={objective:'score',charts:[],anyDiffMin:16,anyDiffMax:16};
    expect(lineupBoardGuide(suisei,team,null,range,index,tracks,full).points).toBe(153);
    expect(lineupBoardGuide(suisei,team,null,setup,index,tracks,['blue'])).toMatchObject({points:87,level:21});
    expect(lineupBoardGuide(suisei,team,null,{...setup,objective:'unitScore'},index,tracks,full).points).toBe(125);
  });
});
