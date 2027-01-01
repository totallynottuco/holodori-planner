import {nextAcquisitionChoices} from './acquisition-exchanges.js';
import {priorityCandidates} from './card-priority.js';
import {renderPickerChoice} from './optimizer-picker-controls.js';
import {referenceSearchRoster} from './reference-team-solver.js';
import {isTeamCardEligible} from './team-card-pool.js';
import catalogOrder from './card-catalog-order.json';

const acquisitions=[...nextAcquisitionChoices,['custom','Custom pool']];
const kinds=[['both','New & Bloom'],['new','New'],['bloom','Bloom']];
const titles={through:'Include cards through',pool:'Choose cards',exclude:'Exclude cards'};
const attributes=['cute','pure','happy'];

export function priorityPickerState(){
  return {priorityPickerOpen:false,priorityPickerTab:'',priorityQuery:'',priorityAttribute:'',
    priorityFilterStars:0,priorityOwnership:'',priorityMarkedOnly:false};
}

function releaseOrder(vm,id){
  const order=vm.optimizerCard(id)?.catalogOrder??catalogOrder[id];
  return Number.isSafeInteger(order)&&order>0?order:null;
}

// Use the same roster as the run, including Planner goals, training overrides and a fixed outfit.
function candidateRows(vm){
  if(!vm.powerUpData)return [];
  const roster=Object.fromEntries(vm.rosterCards.map(card=>[card.cardId,{
    owned:true,level:card.level,bloom:card.potentialUpgradeCount,
  }]));
  const effective=referenceSearchRoster(vm.powerUpData,roster,{
    cardPool:vm.effectivePool,customLevel:vm.customLevel,customBloom:vm.customBloom,
    noDelevel:vm.keepHigherLevel,noDebloom:vm.keepHigherBloom,outfitAssumption:vm.activeOutfitAssumption,
  });
  const custom=vm.nextAcquisition==='custom';
  const through=custom&&vm.priorityThrough?releaseOrder(vm,vm.priorityThrough):null;
  const ids=vm.powerUpData.cards.filter(card=>!custom||(
    (!vm.priorityRarity||card.rarity===vm.priorityRarity)&&
    (!vm.priorityThrough||through!==null&&(releaseOrder(vm,card.id)??Infinity)<=through)
  )).map(card=>card.id);
  return priorityCandidates(vm.powerUpData,{
    priority:{ids,kind:vm.priorityKind},options:vm,
    nextAcquisition:{mode:vm.nextAcquisition,at:vm.eventClock,
      balances:vm.gachaPoints,catalog:vm.optimizerSource?.exchangeCatalog},
  },{owned:effective}).map(({id,isNew})=>({...vm.catalog.cardDetails[id],id,owned:!isNew}));
}

// Exclusions are a view of the complete ranking, never a constraint on the worker.
export function priorityPool(vm){
  const allowed=vm.nextAcquisition==='custom'&&vm.prioritySelectionMode==='selected'?new Set(vm.prioritySelected):null;
  return candidateRows(vm).filter(row=>!allowed||allowed.has(row.id)).map(row=>row.id);
}

function openPicker(vm,tab){
  Object.assign(vm,priorityPickerState(),{priorityPickerTab:tab,priorityPickerOpen:true});
}

export function priorityControls(vm,ui){
  const {h,choices,icon,image,cardThumbnail,cardRarityIcons,disabled}=ui;
  const custom=vm.nextAcquisition==='custom';
  const selected=custom&&vm.prioritySelectionMode==='selected';
  const through=vm.priorityThrough;
  const ids=vm.priorityCardIds;
  const excluded=new Set(vm.priorityExcluded);
  const shown=ids.filter(id=>!excluded.has(id)).length;
  const trigger=(tab,value,media)=>renderPickerChoice(h,{value,media,arrow:icon('chevron-right','holo-team-choice-arrow'),
    label:titles[tab]===value?value:titles[tab]+' · '+value,expanded:vm.priorityPickerOpen&&vm.priorityPickerTab===tab,
    disabled:disabled||!vm.catalog,onClick:()=>openPicker(vm,tab)});
  const field=(label,controls)=>h('div',{class:'holo-team-field'},[
    h('span',{class:'holo-team-label font-semibold'},label),controls,
  ]);
  return [
    h('div',{class:'holo-encore-inline-fields holo-priority-scope'},[
      field('Upgrades',choices('priorityKind','Upgrades',kinds)),
      field('Acquisition',choices('nextAcquisition','Acquisition',acquisitions)),
    ]),
    custom?h('div',{class:'holo-encore-inline-fields holo-priority-boundary'},[
      field('Rarity',choices('priorityRarity','Pool rarity',[[0,'Any'],...[5,4,3].map(n=>[n,[String(n),icon('star',cardRarityIcons[n])]])],
        n=>!isTeamCardEligible({rarity:n},vm),vm.priorityRarity,'holo-priority-stars')),
      field('Through card',trigger('through',through?vm.cardName(through):'Latest release',
        through&&vm.catalog?.cardDetails[through]?image(cardThumbnail(through),'holo-priority-mini',36,20):null)),
    ]):null,
    h('div',{class:'holo-team-options holo-priority-choices'},[
      custom?trigger('pool',selected?'Selected cards · '+ids.length:'Choose cards'):null,
      trigger('exclude',excluded.size?'Excluded · '+excluded.size:'Exclude cards'),
      h('span',{class:'text-xs text-gray-400','aria-live':'polite'},shown+(shown===1?' eligible card':' eligible cards')),
    ]),
  ];
}

function markCards(vm,ids,marked,rows){
  const excluding=vm.priorityPickerTab==='exclude';
  const all=!excluding&&vm.prioritySelectionMode==='all';
  const selection=new Set(excluding?vm.priorityExcluded:all?rows.map(row=>row.id):vm.prioritySelected);
  for(const id of ids)marked?selection.add(id):selection.delete(id);
  if(all)vm.prioritySelectionMode='selected';
  vm.change(excluding?'priorityExcluded':'prioritySelected',[...selection]);
}

function pickerContents(vm,ui){
  const {h,vnode,Search,button,icon,image,cardThumbnail,cardRarityIcons,action,primary}=ui;
  const tab=vm.priorityPickerTab,through=tab==='through',excluding=tab==='exclude';
  const allowed=excluding?new Set(vm.priorityCardIds):null;
  const selected=new Set(through?[vm.priorityThrough]:excluding?vm.priorityExcluded:vm.prioritySelected);
  const all=tab==='pool'&&vm.prioritySelectionMode==='all';
  const marked=id=>all||selected.has(id);
  // A release boundary must remain selectable even when the card is already at max Bloom.
  const rows=through?vm.powerUpData.cards.filter(card=>releaseOrder(vm,card.id)!==null):
    candidateRows(vm).filter(row=>!allowed||allowed.has(row.id));
  const terms=vm.priorityQuery.toLowerCase().trim().split(/\s+/);
  const visible=rows.filter(card=>{
    if(vm.priorityMarkedOnly&&!marked(card.id))return false;
    if(vm.priorityAttribute&&card.attributeIcon!=='attr-'+vm.priorityAttribute)return false;
    if(vm.priorityFilterStars&&card.rarity!==vm.priorityFilterStars)return false;
    if(vm.priorityOwnership&&card.owned!==(vm.priorityOwnership==='owned'))return false;
    const text=[card.member,vm.cardName(card.id),...(card.groups??[])].join(' ').toLowerCase();
    return terms.every(term=>text.includes(term));
  }).map(card=>({...card,order:releaseOrder(vm,card.id)})).sort((a,b)=>(b.order??0)-(a.order??0));
  const changeFilter=(key,value)=>{
    vm[key]=value;
    if(vm.$refs.priorityPickerList)vm.$refs.priorityPickerList.scrollTop=0;
  };
  const toggle=(key,value,fallback,label,content)=>button(content,()=>changeFilter(key,vm[key]===value?fallback:value),{
    title:label,'aria-label':label,'aria-pressed':vm[key]===value,
  });
  const close=()=>{vm.priorityPickerOpen=false;};
  const useThrough=id=>{vm.change('priorityThrough',id);close();};
  const resetSelection=()=>{
    if(excluding)vm.change('priorityExcluded',[]);
    else{vm.prioritySelectionMode='all';vm.change('prioritySelected',[]);}
    vm.priorityMarkedOnly=false;
  };
  return [
    h('div',{class:'holo-team-picker-toolbar'},[
      h('div',{ref:'prioritySearch',class:'holo-team-picker-search'},[
        vnode(Search,{label:'Search cards or Holomems',clearLabel:'Clear search',search:vm.priorityQuery,
          'onUpdate:search':value=>changeFilter('priorityQuery',value)}),
      ]),
      through?button('Latest release',()=>useThrough(''),{'aria-pressed':!vm.priorityThrough}):
        h('div',{class:'holo-team-options holo-encore-segments'},[
          toggle('priorityOwnership','owned','','Owned','Owned'),toggle('priorityOwnership','new','','Unowned','Unowned'),
          toggle('priorityMarkedOnly',true,false,excluding?'Show excluded only':'Show selected only',excluding?'Excluded':'Selected'),
        ]),
    ]),
    h('div',{class:'holo-team-picker-toolbar'},[
      h('div',{class:'holo-team-options holo-priority-filter'},[
        ...attributes.map(type=>toggle('priorityAttribute',type,'',type[0].toUpperCase()+type.slice(1),
          [image('/assets/ui/attr-'+type+'.webp',null,20,20)])),
        ...(through||vm.nextAcquisition!=='custom'||!vm.priorityRarity?[5,4,3].map(n=>
          toggle('priorityFilterStars',n,0,n+' stars',[icon('star',cardRarityIcons[n])])):[]),
      ]),
      through?h('span',{class:'text-xs text-gray-400'},'Newest first · Includes this card'):
        h('div',{class:'holo-team-options'},[
          button(excluding?'Exclude shown':'Select shown',()=>markCards(vm,visible.map(row=>row.id),true,rows),
            {disabled:!visible.some(row=>!marked(row.id))}),
          button(excluding?'Restore shown':'Clear shown',()=>markCards(vm,visible.map(row=>row.id),false,rows),
            {disabled:!visible.some(row=>marked(row.id))}),
        ]),
    ]),
    h('div',{class:'holo-team-picker-list',ref:'priorityPickerList'},visible.length?[
      h('div',{class:'holo-priority-grid'+(excluding?' holo-priority-excluding':'')},visible.map(({id,member,rarity})=>{
        const label=member+' · '+vm.cardName(id);
        const active=marked(id);
        return button([
          h('span',{class:'holo-priority-tile-art'},[
            image(cardThumbnail(id),null,144,81),
            h('span',{class:'holo-priority-tier'},[String(rarity),icon('star',cardRarityIcons[rarity])]),
            active?h('span',{class:'holo-priority-mark'},[icon(excluding?'x':'check')]):null,
          ]),
          h('span',{class:'holo-priority-title'},vm.cardName(id)),
          h('span',{class:'text-gray-400'},member),
        ],()=>through?useThrough(id):markCards(vm,[id],!active,rows),
        {class:'holo-priority-tile',key:id,title:label,'aria-label':label,'aria-pressed':active});
      })),
    ]:h('p',{class:'text-sm text-gray-400'},'No matching cards.')),
    through?null:h('div',{class:'holo-team-options holo-priority-footer'},[
      h('span',{class:'text-xs text-gray-400','aria-live':'polite'},excluding?selected.size+' excluded':
        rows.filter(row=>marked(row.id)).length+' of '+rows.length+' selected'),
      button(excluding?'Restore all':'Use all cards',resetSelection,{class:action,disabled:excluding?!selected.size:all}),
      button('Done',close,{class:primary}),
    ]),
  ];
}

export function priorityPicker(vm,ui){
  if(!vm.priorityPickerTab||!vm.catalog)return null;
  return ui.vnode(ui.Dialog,{
    visible:vm.priorityPickerOpen,'onUpdate:visible':visible=>{vm.priorityPickerOpen=visible;},
    onShow:()=>vm.$refs.prioritySearch?.querySelector('input')?.focus({preventScroll:true}),
    onAfterHide:()=>{
      if(vm.priorityPickerOpen)return;
      vm.priorityPickerTab='';
      if(vm.catalogRefreshPending)vm.refreshOptimizerCatalog();
    },
    header:titles[vm.priorityPickerTab],modal:true,draggable:false,dismissableMask:true,position:'top',
    class:'holo-team-dialog holo-priority-dialog',contentClass:'holo-team-picker-content',
    style:{width:'650px',maxWidth:'calc(100vw - 24px)',maxHeight:'calc(100dvh - 24px)'},
  },{default:()=>pickerContents(vm,ui)});
}
