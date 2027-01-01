import {describe,expect,it} from 'vitest';
import {priorityPicker,priorityPickerState,priorityPool} from './card-priority-picker.js';
import {optimizerDefaults,loadOptimizerPreferences,saveOptimizerPreferences} from './optimizer-preferences.js';

const standard='card-00001-5-uniq-0000-00';
const summer='card-00027-5-uniq-0092-00';
const later='card-00032-5-uniq-0093-00';
const sameRelease='other',maxed='at-cap',four='four-star',unsorted='unknown';
const order:Record<string,number>={[sameRelease]:193,[maxed]:188,[four]:129};
const cards=[standard,summer,sameRelease,later,maxed,four,unsorted].map(id=>({
  id,rarity:id===four?4:5,maxBloom:5,maxLevel:80,member:id===summer?'Tokoyami Towa':'Holomem',
  attributeIcon:id===summer?'attr-cute':'attr-pure',
}));
function fixture(overrides:Record<string,unknown>={}){
  return {
    ...optimizerDefaults(),...priorityPickerState(),nextAcquisition:'custom',priorityThrough:summer,
    effectivePool:'owned',powerUpData:{cards},catalog:{cardDetails:Object.fromEntries(cards.map(card=>[card.id,card]))},
    rosterCards:[{cardId:standard,level:80,potentialUpgradeCount:2},{cardId:maxed,level:80,potentialUpgradeCount:5}],
    optimizerCard:(id:string)=>({catalogOrder:order[id]}),
    cardName:(id:string)=>id===summer?'Shady Hammock Days':id,
    eventClock:Date.parse('2026-12-20T00:00:00Z'),...overrides,
  };
}

describe('Card Priority pool',()=>{
  it('includes Summer Towa and equal release orders without widening a stale cutoff',()=>{
    expect(priorityPool(fixture())).toEqual([standard,summer,sameRelease]);
    expect(priorityPool(fixture({priorityThrough:'unknown boundary'}))).toEqual([]);
    expect(priorityPool(fixture({priorityThrough:''}))).toContain(unsorted);
    expect(priorityPool(fixture({priorityRarity:0}))).toContain(four);
    expect(priorityPool(fixture({priorityRarity:0,excludeFourStars:true}))).not.toContain(four);
  });
  it('uses effective Bloom including keeper, planned, all cards and assumed outfit',()=>{
    const bloom={priorityKind:'bloom'};
    expect(priorityPool(fixture(bloom))).toEqual([standard]);
    expect(priorityPool(fixture({priorityKind:'new'}))).toEqual([summer,sameRelease]);
    expect(priorityPool(fixture({...bloom,rosterCards:[{cardId:summer,level:80,potentialUpgradeCount:4}]}))).toEqual([summer]);
    expect(priorityPool(fixture({...bloom,activeOutfitAssumption:{cardId:summer,level:70,bloom:0}}))).toEqual([standard,summer]);
    expect(priorityPool(fixture({...bloom,effectivePool:'allMaxed'}))).toEqual([]);
    expect(priorityPool(fixture({...bloom,effectivePool:'allCustom',customBloom:4}))).toEqual([standard,summer,sameRelease,maxed]);
    const custom={...bloom,effectivePool:'ownedCustom',customBloom:3};
    expect(priorityPool(fixture(custom))).toEqual([standard]);
    expect(priorityPool(fixture({...custom,keepHigherBloom:false}))).toEqual([standard,maxed]);
  });
  it('keeps exclusions in the ranked reserve, and distinguishes deselecting every card from an open pool',()=>{
    const selected={prioritySelectionMode:'selected',prioritySelected:[summer,later],priorityExcluded:[summer]};
    expect(priorityPool(fixture(selected))).toEqual([summer]);
    expect(priorityPool(fixture({...selected,prioritySelected:[]}))).toEqual([]);
    expect(priorityPool(fixture({...selected,nextAcquisition:'any'}))).toContain(later);
  });
  it('tests each acquisition independently against its own exchange balance',()=>{
    expect(priorityPool(fixture({nextAcquisition:'available'}))).toEqual([standard]);
    const state={nextAcquisition:'affordable'};
    expect(priorityPool(fixture(state))).toEqual([]);
    expect(priorityPool(fixture({...state,gachaPoints:{'gacha_point-common-001':200}}))).toEqual([standard]);
  });
  it('saves boundaries, manual selection and exclusions per profile, with no custom pool in Teams',()=>{
    let value='{}';
    const storage={setItem:(_:string,next:string)=>{value=next;},getItem:()=>value};
    const state=fixture({prioritySelected:[standard,summer],prioritySelectionMode:'selected',priorityExcluded:[summer],
      priorityLimit:0,priorityDepth:'thorough'});
    saveOptimizerPreferences(storage,'a',state);
    expect(loadOptimizerPreferences(storage,'a')).toMatchObject({nextMode:'priority',priorityThrough:summer,
      nextAcquisition:'custom',prioritySelected:[standard,summer],priorityExcluded:[summer],priorityLimit:0,priorityDepth:'thorough'});
    expect(loadOptimizerPreferences(storage,'b')).toMatchObject({nextMode:'priority',priorityLimit:5,priorityExcluded:[]});
    saveOptimizerPreferences(storage,'b',{...state,nextMode:'teams',priorityLimit:-1});
    expect(loadOptimizerPreferences(storage,'b')).toMatchObject({nextAcquisition:'any',priorityLimit:5});
  });
});

// Exercise the same dialog handlers as the app without mounting a second Vue runtime.
function dialog(tab:string,overrides:Record<string,unknown>={}){
  const vm:any=fixture({priorityPickerTab:tab,priorityPickerOpen:true,$refs:{},...overrides});
  vm.change=(key:string,value:unknown)=>{vm[key]=value;};
  Object.defineProperty(vm,'priorityCardIds',{get:()=>priorityPool(vm)});
  const h=(type:string,props:any,children:any)=>({type,props,children});
  const ui={h,vnode:h,button:(label:string,onClick:()=>void,props:any)=>h('button',{...props,onClick},label),
    cardRarityIcons:{},icon:()=>null,image:()=>null,cardThumbnail:(id:string)=>id};
  const buttons=()=>{
    const result:any[]=[];
    function traverse(nodes:any[]){
      for(const node of nodes){
        if(node?.type==='button')result.push(node);
        else if(Array.isArray(node?.children))traverse(node.children);
      }
    }
    traverse(priorityPicker(vm,ui).children.default());
    return result;
  };
  function click(label:string){
    const button=buttons().find(item=>(item.props['aria-label']??item.children)===label);
    expect(button?.props.disabled).not.toBe(true);
    button.props.onClick();
  }
  return {vm,click};
}

describe('Card Priority picker',()=>{
  it('finds a release boundary by member, even on an already maxed card',()=>{
    const {vm,click}=dialog('through',{priorityThrough:'',priorityQuery:'towa hammock',effectivePool:'allMaxed'});
    click('Tokoyami Towa · Shady Hammock Days');
    expect(vm.priorityThrough).toBe(summer);
    expect(vm.priorityPickerOpen).toBe(false);
  });
  it('keeps filtered selection operations local to visible cards and allows a complete reset',()=>{
    const {vm,click}=dialog('pool');
    click('Clear shown');
    expect(vm.priorityCardIds).toEqual([]);
    click('Cute');
    click('Select shown');
    expect(vm.priorityCardIds).toEqual([summer]);
    click('Use all cards');
    expect(vm.priorityCardIds).toEqual([standard,summer,sameRelease]);
  });
  it('excludes and restores without changing the worker candidate list',()=>{
    const {vm,click}=dialog('exclude');
    const original=vm.priorityCardIds;
    click('Owned');
    click('Exclude shown');
    expect(vm.priorityExcluded).toEqual([standard]);
    expect(vm.priorityCardIds).toEqual(original);
    click('Restore all');
    expect(vm.priorityExcluded).toEqual([]);
  });
});
