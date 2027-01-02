import {fund,compareEffort} from './board-refinement-budget';
import {boardPlanningBaseline,boardProtection} from './board-protection';
import {protectedBoardBonus} from './gpu-board-bonus-targets';
import {affectsTeam,boardFrontierPaths,boardPointsAtRank,boardReachability,boardResetCuts} from './unit-score-board-search';
import {referenceBoardNodeValues,referenceBoardSongMatches} from './reference-rating-math';
import {compareSongResults} from './optimizer-score-order';
import {isAllSong} from '../hololive/vendor/shared/song-singers';

const empty={nodes:[],cards:{}};
const yellow=new Set(['yellow']);
const addPath=(board,path)=>({...board,nodes:[...board.nodes,...path.filter(n=>n.pts).map(n=>n.id)]});

// At the shared singer cap, neither buying more yellow nor removing a singer's
// bonus first can win in isolation. Price the whole exchange before scoring it.
export function refineSingerBoards(data,payload,row,song,order,roster,evaluate,rank){
  const {account,boardOpt:options}=payload;
  const {plan,leaderChar}=row,cap=data.boardLimits?.songBonus;
  if(!plan?.changes||!plan.ranks||!options?.branches?.includes('yellow')||!(cap>0))return row;
  const {dreamRank}=account,baseline=boardPlanningBaseline(account.boards,options);
  const branches=new Set(options.branches.filter(branch=>branch!=='yellow'));
  const keep=options.keep?.targets??{};
  const occupied=new Set(Object.values({...baseline,...plan.saves}).flatMap(board=>Object.values(board.cards)));
  const spare=Object.keys(roster).filter(id=>roster[id]?.owned&&data.connects[id]?.extent&&!occupied.has(id));
  const effort=(a,b)=>compareEffort(a,b,options);
  const compare=rank??((a,b)=>compareSongResults(a,b,payload.options,0,0)||effort(a.plan,b.plan));
  const singers=[];
  // Group Songs have no named singers. Every eligible Board can supply
  // their shared yellow bonus, including members outside the lineup.
  for(const owner of isAllSong(song)?Object.keys(plan.ranks):new Set(song.characterIds)){
    const nodes=data.boards[owner],rank=plan.ranks[owner];
    if(!nodes||!Number.isInteger(rank))continue;
    const original=baseline[owner]??empty,board=plan.saves[owner]??original;
    const byId=new Map(nodes.map(n=>[n.id,n]));
    if(original.nodes.some(id=>!byId.has(id))||!boardReachability(nodes,board,dreamRank))return row;
    const budget=boardPointsAtRank(data.boardPointLadder,rank);
    const matches=n=>n.kind==='songBonus'&&n.songTrigger&&
      (n.charTrigger!=='SET_LIVE_LEADER'||owner===leaderChar)&&referenceBoardSongMatches(n.songTrigger,owner,{song,data});
    const bonus=save=>referenceBoardNodeValues(owner,data,{[owner]:save},roster,dreamRank)
      .reduce((sum,e)=>sum+(matches(e.node)?(payload.options.pc?e.value:e.mobileSongPercent*10):0),0);
    const info={owner,nodes,byId,budget,dreamRank,original,board,bonus,matches,value:bonus(board),
      useful:new Set(nodes.filter(n=>affectsTeam(n,owner,order,leaderChar)))};
    singers.push(info);
  }
  const total=singers.reduce((n,info)=>n+info.value,0);
  const writable=singers.filter(info=>boardProtection(options,info.owner)!=='locked');
  let best=row;
  const consider=trial=>{
    if(trial&&compare(trial,best)<0)best=trial;
  };
  const growth=(info,board,limit=Infinity)=>{
    const front=boardFrontierPaths(info.nodes,board,dreamRank,yellow,info.nodes.length);
    if(!front)return [];
    return front.paths.filter(({points,path})=>points<limit&&points+front.spent<=info.budget&&
      info.matches(path.at(-1))&&!info.board.nodes.includes(path.at(-1).id)).map(({path})=>addPath(board,path));
  };
  // Only try a Connect if its actual footprint reaches a live singer node.
  // A vacant socket alone isn't a reason to consume a card.
  const gains=[];
  function receiver(info,board,card=null){
    const delta=info.bonus(board)-info.value;
    if(delta>0)gains.push({info,board,delta,card});
  }
  for(const info of writable){
    for(const board of [info.board,...growth(info,info.board)]){
      if(board!==info.board)receiver(info,board);
      const {active}=boardReachability(info.nodes,board,dreamRank);
      const targets=info.nodes.filter(n=>active.has(n.id)&&info.matches(n));
      for(const slot of info.nodes.filter(n=>n.socket&&active.has(n.id)&&!board.cards[n.id])){
        const reaches=id=>data.connects[id]?.extent?.some(([x,y])=>targets.some(n=>slot.x+x===n.x&&slot.y+y===n.y));
        const withCard=id=>({...board,cards:{...board.cards,[slot.id]:id}});
        let strongest,value=info.bonus(board);
        for(const id of spare){
          if(!reaches(id))continue;
          const trial=withCard(id),score=info.bonus(trial);
          if(score>value){strongest=trial;value=score;}
        }
        if(strongest)receiver(info,strongest);
        for(const source of writable){
          if(source===info)continue;
          for(const [socket,id] of Object.entries(source.board.cards)){
            const origin=source.byId.get(socket);
            if(!origin||!roster[id]?.owned||!reaches(id))continue;
            const covered=source.nodes.filter(n=>source.board.nodes.includes(n.id)&&
              data.connects[id].extent.some(([x,y])=>n.x===origin.x+x&&n.y===origin.y+y));
            if(!covered.some(source.matches)||covered.some(n=>protectedBoardBonus(n,keep)))continue;
            const trial=withCard(id);
            if(info.bonus(trial)>info.bonus(board))receiver(info,trial,{source,socket,id});
          }
        }
      }
    }
  }
  if(total<cap)for(const gain of gains){
    if(gain.card)continue;
    const funded=fund(plan,new Map([[gain.info.owner,gain]]),options);
    if(funded)consider(evaluate(funded));
  }

  function reinvest(info,funded,freed){
    let current=funded===plan?row:evaluate(funded);
    consider(current);
    // Check remaining Board Points and shared stock after each path.
    while(freed>0&&branches.size){
      const board=current.plan.saves[info.owner]??info.board;
      const frontier=boardFrontierPaths(info.nodes,board,dreamRank,branches,freed);
      let next=current,cost=0;
      for(const {points,path} of frontier.paths){
        if(!points||points>freed||!info.useful.has(path.at(-1)))continue;
        const trial=fund(current.plan,new Map([[info.owner,{info,board:addPath(board,path)}]]),options);
        if(!trial)continue;
        const result=evaluate(trial);
        if(compare(result,next)<0){next=result;cost=points;}
      }
      if(next===current)break;
      consider(next);
      current=next;
      freed-=cost;
    }
  }

  for(const info of writable){
    const {owner,board,nodes,byId,original}=info;
    if(!info.value)continue;
    const cuts=boardResetCuts(nodes,board,dreamRank);
    if(!cuts)continue;
    const starting=boardReachability(nodes,board,dreamRank).spent;
    const room=info.budget-starting;
    // Check the same upgrades without a reset first. The exchange must
    // outperform using the points the singer already has available.
    if(room>0)reinvest(info,plan,room);
    for(const ids of cuts.values()){
      if(!ids.some(id=>info.matches(byId.get(id)))||ids.some(id=>{
        const n=byId.get(id);
        return n.branch!=='yellow'&&!n.socket||protectedBoardBonus(n,keep)||
          (options.maxResets===0||boardProtection(options,owner)==='noResets')&&original.nodes.includes(id);
      }))continue;
      const cut={...board,nodes:board.nodes.filter(id=>!ids.includes(id))};
      const released=starting-boardReachability(nodes,cut,dreamRank).spent;
      for(const reduced of [cut,...growth(info,cut,released)]){
        const freed=info.budget-boardReachability(nodes,reduced,dreamRank).spent;
        const remaining=total-info.value+info.bonus(reduced);
        let exchange;
        for(const gain of [null,...gains]){
          if(gain?.info===info||gain?.card&&gain.card.source!==info)continue;
          let source=reduced;
          if(gain?.card){
            const {socket}=gain.card;
            const cards={...source.cards};
            delete cards[socket];
            source={...source,cards};
          }
          const kept=gain?.card?total-info.value+info.bonus(source):remaining;
          // Account for single-precision accumulation at the cap. Only the
          // actual chart scorer, never this eligibility filter, chooses a plan.
          if(kept+(gain?.delta??0)+1e-5<Math.min(cap,total))continue;
          const updates=new Map([[owner,{info,board:source}]]);
          if(gain)updates.set(gain.info.owner,gain);
          const trial=fund(plan,updates,options);
          if(!trial)continue;
          if(!exchange||effort(trial,exchange)<0)exchange=trial;
        }
        if(exchange)reinvest(info,exchange,freed);
      }
    }
  }
  return best;
}
