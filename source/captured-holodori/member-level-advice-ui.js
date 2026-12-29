import {formatNumber as n} from './regional-formats';
import {game} from './game';

const titleFor=action=>action.title.replaceAll('{0}',n(action.target)).replace(/\.$/,'');
function actionName(action){
  if(action.kind==='claim')return 'Claim '+n(action.ready.length)+(action.ready.length===1?' achievement':' achievements');
  if(action.kind==='task'){
    if(action.key==='increment_live_play_count')return 'Play as leader';
    if(action.key.startsWith('increment_live_play_count-'))return action.title.replace(/^As the Leader, play /,'Play ').replace(/\s*\{0\}.*$/,' as leader');
    if(action.key==='increment_work_finish_count')return 'Complete Holowork';
    if(action.key==='absolute_park_talk_free_unique_count')return 'Read new Free Chats';
    if(action.key==='absolute_skill_tree_release_count')return 'Unlock Board nodes';
    return titleFor(action);
  }
  const {card,level,asc,cap}=action;
  const steps=[];
  if(Math.min(cap,level)>card.level)steps.push('Lv '+n(card.level)+' → '+n(Math.min(cap,level)));
  if(asc>card.asc)steps.push('SP '+n(card.asc)+' → '+n(asc));
  if(level>cap)steps.push('Lv '+n(cap)+' → '+n(level));
  return card.name+' · '+steps.join(' · ');
}

function actionRow(h,action,alternative=false){
  const {kind,exp}=action;
  return h('li',{class:'holo-level-action'},[
    kind==='train'?h('img',{class:'rounded',src:game.cardImage(action.card.id),alt:'',width:40,height:40}):null,
    h('div',{class:'holo-level-task'},[
      h('span',{},(alternative?'Alternative · ':'')+actionName(action)),
      kind==='claim'?h('span',{class:'text-gray-400'},[...new Set(action.ready.map(titleFor))].join(' · ')):null,
      kind==='train'?h('span',{class:'holo-path-costs text-gray-300'},[
        action.planned?'In Planner':'After Planner goals',
        ...Object.entries(action.costs).map(([key,cost])=>h('span',{title:game.resourceLabels[key]},[
          h('img',{src:game.resourceImage(key),alt:game.resourceLabels[key],width:18,height:18}),n(cost.need),
        ])),
      ]):null,
    ]),
    kind==='task'?h('span',{class:'text-gray-400'},n(action.value)+' / '+n(action.target)):null,
    h('strong',{},'+'+n(exp)+' EXP'),
  ]);
}

const expLabel=(build,value)=>(build.known?'':'≤ ')+n(value)+' EXP';
const expHint=build=>build.known?undefined:'Upper limit. Current EXP within the rank is unknown.';

function memberHeading(h,build){
  const {member,rank,target,needed}=build;
  return [
    h('span',{class:'holo-level-member'},[
      h('img',{src:'/assets/members/'+member.assetId+'.webp',width:28,height:28,alt:''}),member.name,
    ]),
    h('strong',{class:'holo-level-goal'},'Lv '+n(rank)+' → '+n(target)),
    h('span',{class:'holo-level-need',title:expHint(build)},expLabel(build,needed)+' to go'),
  ];
}

function milestones(h,build){
  const {rank,target,points,nextExp,known}=build;
  return h('span',{class:'holo-level-route'},[
    rank+1<target?h('span',{title:expHint(build)},'Lv '+n(rank+1)+' in '+expLabel(build,nextExp)):null,
    h('strong',{},'+'+n(points)+' Board Pt at Lv '+n(target)),
    !known?h('span',{class:'holo-path-estimate'},'EXP from the start of this rank'):null,
  ]);
}

function buildDetails(h,build,vm){
  const {actions,alternative}=build;
  return [
    actions.length?h('ol',{class:'holo-level-actions'},[
      ...actions.map(a=>actionRow(h,a)),alternative?actionRow(h,alternative,true):null,
    ]):h('p',{class:'text-gray-400'},vm.missionIndex===null?'Loading achievements…':
      vm.missionError?'Achievement data unavailable.':!vm.hasMissions?'Add achievement progress to see EXP rewards.':
      'No tracked EXP rewards in reach.'),
  ];
}

export function renderMemberPath(h,vnode,resolve,OverlayPanel,vm){
  const build=vm.pathBuild;
  return vnode(OverlayPanel,{ref:'memberPath',id:'holo-member-path-'+vm.$.uid,
    class:'holo-level-panel holo-member-path','aria-label':'Leveling path for '+(build?.member.name??'Holomem'),
    onShow:()=>vm.fitPath(),onHide:()=>{vm.pathAnchor=null;},
  },{default:()=>build?[h('div',{class:'holo-member-path-content',onKeydown:vm.pathKeys,
    style:{'--path-space':vm.pathSpace+'px'}},[
    h('div',{class:'holo-member-path-head'},[
      ...memberHeading(h,build),
      h('button',{type:'button',class:'holo-level-close rounded hover:bg-gray-700',
        'aria-label':'Close leveling path',onClick:()=>vm.hidePath(true)},[
          vnode(resolve('x-icon'),{class:'w-4 h-4','aria-hidden':'true'}),
        ]),
    ]),
    milestones(h,build),
    ...buildDetails(h,build,vm),
  ])]:[]});
}

export function renderLevelBuild(h,vnode,resolve,vm){
  const {builds,buildIndex,buildOpen}=vm;
  if(!builds.length){
    const invited=vm.visibleBranches.some(b=>b.members.some(m=>vm.unlocked.has(m.id)));
    return invited?h('p',{class:'holo-level-done text-xs text-gray-400'},vm.levelTarget?
      'All matching Holomems have reached Lv '+n(vm.levelTarget.level)+'.':'All matching Holomems have reached the guide levels.'):null;
  }
  const build=builds[buildIndex],first=build.actions[0],Chevron=resolve('chevron-right-icon');
  const left=first?.kind==='task'&&!first.priority?' · '+n(first.target-first.value)+' left':'';
  const icon=direction=>vnode(Chevron,{class:'holo-level-chevron '+direction,'aria-hidden':'true'});
  const move=(delta,label)=>h('button',{type:'button',class:'rounded hover:bg-gray-600','aria-label':label,
    onClick:()=>{vm.buildMember=builds[(buildIndex+delta+builds.length)%builds.length].member.id;},
  },[icon(delta<0?'back':'')]);
  const detailId='holo-build-detail-'+vm.$.uid;
  return h('section',{class:'holo-level-build rounded-md bg-gray-800','aria-label':'Next build',
    onKeydown:event=>{
      if(buildOpen&&event.key==='Escape'){
        event.stopPropagation();
        vm.buildOpen=false;
        vm.$refs.buildToggle.focus({preventScroll:true});
      }
    },
  },[
    h('div',{class:'holo-level-bar'},[
      h('button',{type:'button',ref:'buildToggle',class:'holo-level-summary rounded hover:bg-gray-700',
        'aria-expanded':buildOpen,'aria-controls':detailId,onClick:()=>{vm.buildOpen=!buildOpen;}},[
        icon(buildOpen?'open':''),
        h('strong',{class:'holo-level-label'},'Next build'),
        ...memberHeading(h,build),
        buildOpen||!first?milestones(h,build):h('span',{class:'holo-level-reason'},[
          h('span',{},actionName(first)+left),h('strong',{},'+'+n(first.exp)+' EXP'),
        ]),
      ]),
      builds.length>1?h('div',{class:'holo-level-cycle'},[
        move(-1,'Previous Holomem'),h('span',{},n(buildIndex+1)+' / '+n(builds.length)),move(1,'Next Holomem'),
      ]):null,
    ]),
    h('div',{id:detailId,hidden:!buildOpen,class:'holo-level-detail'},buildOpen?buildDetails(h,build,vm):[]),
  ]);
}
