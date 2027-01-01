import {formatNumber,parseNumber} from './regional-formats.js';
import {formatLeaderboardPlace} from './leaderboard-placement.js';

const presets=[5,10,20,0];
const points=value=>Number.isFinite(value)?formatNumber(Math.round(value)):'—';
const isPlace=priority=>priority.metric==='Global place';
const before=(row,priority)=>row.baseline??priority.baseline;
const lowerBound=(row,priority)=>isPlace(priority)&&before(row,priority)>100&&row.gain>0;
const standing=(value,last,priority)=>isPlace(priority)&&Number.isFinite(value)?formatLeaderboardPlace({first:value,last}):points(value);
// Match the whole scores shown by the team inspector. Ranking still uses exact scores.
const displayedGain=(row,priority)=>row.gain>0&&!isPlace(priority)?
  Math.round(row.value)-Math.round(before(row,priority))||row.gain:row.gain;
const increase=(value,bounded=false)=>{
  if(!Number.isFinite(value))return '—';
  if(!value)return '0';
  if(value>0&&value<.01)return '<'+formatNumber(.01);
  const amount=Number.isInteger(value)||value>=1000?points(value):formatNumber(value,{maximumFractionDigits:2,
    ...(bounded&&{roundingMode:'floor'})});
  return (bounded?'≥':value>0?'+':'')+amount;
};

// The worker ranks independent acquisitions and supplies the full reserve.
// Keep these display changes independent of the roster and search settings.
export function priorityWindow(priority,excluded,limit,selected){
  const hidden=new Set(excluded);
  const rows=priority.rows.filter(row=>!hidden.has(row.id));
  const visible=limit?rows.slice(0,limit):rows;
  const active=visible.find(row=>row.id===selected)??visible[0];
  const removed=priority.rows.filter(row=>hidden.has(row.id));
  // Quick reserves use a different Board baseline from the full searches.
  const scored=visible.some(row=>!row.screened)?visible.filter(row=>!row.screened):visible;
  const gains=scored.map(row=>displayedGain(row,priority));
  const summary=gains.length&&gains.every(Number.isFinite)?{
    best:Math.max(...gains),lowest:Math.min(...gains),
    average:gains.reduce((total,value)=>total+value,0)/gains.length,
    count:gains.length,screened:!!scored[0]?.screened,bounded:scored.some(row=>lowerBound(row,priority)),
  }:null;
  const screened=rows.reduce((count,row)=>count+Number(!!row.screened),0);
  return {visible,active,removed,summary,screened,ranked:rows.length};
}

export function priorityResults(vm,ui){
  const {h,button,icon,cardThumbnail,inspect,inputClass}=ui;
  const priority=vm.result.priority;
  const {visible,active,removed,summary,screened,ranked}=priorityWindow(priority,vm.priorityExcluded,vm.priorityLimit,vm.prioritySelection);
  const member=id=>vm.catalog?.cardDetails?.[id]?.member??vm.optimizerCard(id)?.memberName;
  const title=id=>[member(id),vm.cardName(id)].filter(Boolean).join(' · ');
  const image=id=>h('img',{class:'holo-priority-art rounded',alt:'',src:cardThumbnail(id),width:56,height:32,
    loading:'lazy',decoding:'async',draggable:false});
  const delta=row=>increase(displayedGain(row,priority),lowerBound(row,priority));
  const inspectorId='holo-priority-inspector';
  const custom=vm.priorityCustom||!presets.includes(vm.priorityLimit);
  const selectLimit=event=>{
    vm.priorityCustom=event.target.value==='custom';
    if(vm.priorityCustom){
      vm.$nextTick(()=>vm.$refs.priorityCustomInput?.select());
    }else vm.setPriorityLimit(Number(event.target.value));
  };
  const updateLimit=event=>{
    const raw=event.target.value.trim(), value=parseNumber(raw);
    const previous=vm.priorityLimit||Math.max(priority.total,1);
    const next=raw&&Number.isInteger(value)&&value>0?Math.min(value,Math.max(1,priority.total)):previous;
    event.target.value=formatNumber(next);
    if(next!==previous||!vm.priorityLimit)vm.setPriorityLimit(next);
  };
  const selectCard=(row,event)=>{
    const left=event.currentTarget.getBoundingClientRect().left;
    vm.prioritySelection=row.id;
    vm.$nextTick(()=>{
      const inspector=vm.$refs.priorityInspector;
      if(inspector&&inspector.getBoundingClientRect().left<=left)inspector.focus();
    });
  };
  const exclude=(row,index)=>{
    const ids=[...vm.priorityExcluded,row.id];
    if(active===row){
      const {visible:remaining}=priorityWindow(priority,ids,vm.priorityLimit);
      vm.prioritySelection=(remaining[index]??remaining.at(-1))?.id??'';
    }
    vm.priorityUndo=row.id;
    vm.setPriorityExcluded(ids);
    vm.$nextTick(()=>{
      const list=vm.$refs.priorityList?.querySelectorAll('.holo-priority-card');
      (list?.[index]??list?.[list.length-1]??vm.$refs.priorityRestore)?.focus({preventScroll:true});
    });
  };
  const restore=ids=>{
    const restored=new Set(ids);
    vm.priorityUndo='';
    vm.setPriorityExcluded(vm.priorityExcluded.filter(id=>!restored.has(id)));
  };
  const undo=removed.find(row=>row.id===vm.priorityUndo);
  const summaryItem=(label,value)=>h('span',{},[label+' ',h('strong',{},increase(value,summary.bounded))]);
  const toolbar=h('div',{class:'holo-priority-toolbar text-xs'},[
    h('div',{class:'holo-team-options'},[
      h('select',{class:inputClass+' holo-rating-limit','aria-label':'Show ranked cards',
        value:custom?'custom':String(vm.priorityLimit),onChange:selectLimit},[
        ...presets.map(n=>h('option',{value:String(n)},n?'Top '+points(n):'All cards')),
        h('option',{value:'custom'},'Custom'),
      ]),
      custom?h('input',{ref:'priorityCustomInput',class:inputClass+' holo-priority-limit',type:'text',inputmode:'numeric',
        value:formatNumber(vm.priorityLimit||Math.max(priority.total,1)),'aria-label':'Number of ranked cards',
        onChange:updateLimit,onKeydown:event=>{if(event.key==='Enter')event.target.blur();}}):null,
      h('span',{class:'text-gray-400'},screened?
        points(ranked-screened)+' optimized · '+points(screened)+' screened':points(ranked)+' ranked'),
      undo?button('Undo',()=>restore([undo.id]),{ref:removed.length===1?'priorityRestore':null,title:'Restore '+title(undo.id)}):null,
      removed.length&&(!undo||removed.length>1)?button('Restore ('+points(removed.length)+')',()=>restore(removed.map(row=>row.id)),
        {ref:'priorityRestore',title:'Restore all cards excluded from these results'}):null,
    ]),
    summary?.count>1?h('div',{class:'holo-priority-odds text-gray-400',role:'status'},[
      h('span',{},'Equal odds · '+points(summary.count)+(summary.count===visible.length?' cards':' full searches')),
      summary.screened?h('span',{},'Current Boards only'):null,
      summaryItem('Average',summary.average),summaryItem('Best',summary.best),summaryItem('Lowest',summary.lowest),
    ]):null,
  ]);
  const cardRow=(row,index)=>h('div',{key:row.id,class:'holo-rating-row holo-rating-leader rounded','data-selected':row===active},[
    button([
      h('span',{class:'holo-rating-index text-gray-400'},points(index+1)),image(row.id),
      h('span',{class:'holo-priority-name',title:title(row.id)},[
        h('strong',{},member(row.id)),h('span',{class:'text-gray-400'},vm.cardName(row.id)),
      ]),
      h('span',{class:'holo-priority-kind',title:row.isNew?'New card':`Bloom ${row.previousBloom} → ${row.bloom}`},
        row.isNew?'New':`B${row.previousBloom} → ${row.bloom}`),
      h('span',{class:'holo-priority-gain',title:row.screened?'Current Boards only':row.gain===0?'No change in '+priority.metric:null},[
        h('strong',{class:row.gain>0?'text-green-300':'text-gray-400'},delta(row)),
        row.screened?h('span',{class:'text-gray-400'},'Screened'):null,
      ]),
    ],event=>selectCard(row,event),{class:'holo-rating-leader-select holo-priority-card',
      'aria-pressed':row===active,'aria-controls':inspectorId}),
    button([icon('x')],()=>exclude(row,index),{class:'holo-priority-exclude rounded text-gray-400',
      'aria-label':'Exclude '+title(row.id),title:'Exclude '+vm.cardName(row.id)}),
  ]);
  const inspector=row=>{
    const start=before(row,priority);
    const percentage=!isPlace(priority)&&start>0&&row.gain/start>=.0001?formatNumber(row.gain/start*100,{maximumFractionDigits:2}):null;
    const hasTeam=row.team||row.ratingGroups?.length;
    return h('section',{id:inspectorId,ref:'priorityInspector',tabindex:-1,
      class:'holo-rating-inspector rounded bg-gray-800','aria-label':title(row.id)},[
      h('div',{class:'holo-priority-detail'},[
        h('div',{class:'holo-priority-identity'},[
          image(row.id),h('div',{},[
            h('h3',{class:'font-semibold'},title(row.id)),
            h('div',{class:'text-xs text-gray-400'},[
              row.isNew?'New card':null,`Lv. ${points(row.level)}`,
              row.isNew?`Bloom ${row.bloom}`:`Bloom ${row.previousBloom} → ${row.bloom}`,
              ...(row.roles??[]),row.gain>0&&row.tied>1?points(row.tied)+' tied':null,row.screened?'Current Boards only':null,
            ].filter(Boolean).join(' · ')),
          ]),
        ]),
        h('div',{class:'holo-priority-comparison'},[
          h('span',{class:'text-xs text-gray-400'},isPlace(priority)?(priority.region||'Global')+' place':priority.metric),
          h('div',{},[
            h('span',{class:'text-gray-400'},standing(start,row.baselineLast,priority)+' →'),
            h('strong',{},standing(row.value,row.placeLast,priority)),
            h('strong',{class:'text-green-300'},delta(row)+(percentage?` (${percentage}%)`:'')),
          ]),
        ]),
      ]),
      row.gain===0?h('p',{class:'text-xs text-gray-400'},!row.roles?.length?'No improvement over the current best.':
        isPlace(priority)?'Holomem Rating '+points(row.baselineSecondary)+' → '+points(row.secondary):
        'Same '+priority.metric+' · Higher tiebreak score'):null,
      hasTeam?h('div',{key:row.id,class:'holo-rating-lineups'},inspect(row)):null,
    ]);
  };
  return h('div',{class:'holo-rating-layout holo-priority-results'},[
    toolbar,
    active?h('div',{class:'holo-rating-columns'},[
      h('div',{class:'holo-rating-list holo-priority-list',ref:'priorityList',role:'group','aria-label':'Ranked cards'},[
        h('div',{class:'holo-rating-row holo-rating-label text-gray-400'},[
          h('span',{class:'holo-rating-index'},'#'),h('span',{class:'holo-rating-name-column'},'Card'),
          h('span',{class:'holo-priority-kind'},'Upgrade'),h('span',{class:'holo-priority-gain'},'Gain'),
        ]),...visible.map(cardRow),
      ]),inspector(active),
    ]):h('p',{role:'status',class:'text-xs text-gray-400'},removed.length?'All ranked cards are excluded.':
      vm.searching?'Ranking cards…':'No cards matched this search.'),
  ]);
}
