import {expect,it} from 'vitest';
import {priorityResults,priorityWindow} from './card-priority-results.js';

function fixture(){
  const rows=[21,17,14,8,5,3,0].map((gain,i)=>({
    id:'card-'+(i+1),gain,baseline:100,value:100+gain,team:{},level:80,
    isNew:i%2===0,bloom:i%2===0?0:2,previousBloom:1,screened:false,
  }));
  return {baseline:100,metric:'Unit Score',rows,total:rows.length};
}

it('keeps reserve order, promotes the next card and recalculates equal odds for visible rewards only',()=>{
  const result=fixture();
  const view=priorityWindow(result,['card-2'],5,'card-4');
  expect(view.visible.map(row=>row.id)).toEqual(['card-1','card-3','card-4','card-5','card-6']);
  expect(view.active).toBe(result.rows[3]);
  expect(view.summary).toMatchObject({best:21,lowest:3,average:10.2,count:5});
  expect(priorityWindow(result,[],0,'').visible).toEqual(result.rows);
  expect(priorityWindow(result,[],2,'card-6').active).toBe(result.rows[0]);
});

it('never mixes gains from full searches and current Boards in the equal odds summary',()=>{
  const result=fixture();
  result.rows.slice(3).forEach(row=>{row.screened=true;});
  const view=priorityWindow(result,[],5,'');
  expect(view.screened).toBe(4);
  expect(view.summary).toMatchObject({count:3,screened:false,lowest:14,average:52/3});
  const reserves=priorityWindow(result,['card-1','card-2','card-3'],5,'');
  expect(reserves.summary).toMatchObject({count:4,screened:true,lowest:0,average:4});
});

it('shows the difference between the same rounded values as the inspector',()=>{
  const result=fixture();
  Object.assign(result.rows[0],{baseline:100.6,value:123.4,gain:22.8});
  const {vm,render}=controls(result);
  expect(render().text).toContain('+22');
  expect(priorityWindow(result,[],5,'').summary.best).toBe(22);
  expect(vm.result.priority.rows[0].gain).toBe(22.8);
});

function controls(result=fixture()){
  const vm={result:{priority:result},priorityLimit:5,priorityExcluded:['other'],prioritySelection:'',
    optimizerCard:()=>({memberName:'Member'}),cardName:(id:string)=>id,
    setPriorityExcluded:(ids:string[])=>{vm.priorityExcluded=ids;},
    setPriorityLimit:(n:number)=>{vm.priorityLimit=n;},$nextTick:()=>{},
  };
  const render=()=>{
    const buttons=new Map<string,()=>void>();
    const output=priorityResults(vm,{
      h:(tag,props,children)=>({tag,props,children}),icon:()=>null,cardThumbnail:(id:string)=>id,
      button:(label,click,attrs)=>{buttons.set(attrs?.['aria-label']??label,click);return label;},
      inspect:(row)=>'INSPECT '+row.id,
    });
    return {buttons,text:JSON.stringify(output)};
  };
  return {vm,render};
}

it('excludes and restores without changing a search snapshot or exclusions outside the ranking',()=>{
  const {vm,render}=controls();
  render().buttons.get('Exclude Member · card-1')!();
  expect(render().text).toContain('INSPECT card-2');
  expect(render().text).toContain('card-6');
  render().buttons.get('Undo')!();
  expect(render().text).not.toContain('card-6');
  for(const row of vm.result.priority.rows)render().buttons.get('Exclude Member · '+row.id)!();
  expect(render().text).toContain('All ranked cards are excluded.');
  render().buttons.get('Restore (7)')!();
  expect(vm.priorityExcluded).toEqual(['other']);
  expect(vm.result.priority).toEqual(fixture());
});

it('indicates tied outcomes and the lower bound when climbing into the Top 100',()=>{
  const result=fixture();
  Object.assign(result,{metric:'Global place',region:'Japan'});
  Object.assign(result.rows[0],{baseline:101,value:98,placeLast:99,gain:3});
  const {vm,render}=controls(result);
  expect(render().text).toContain('Japan place');
  expect(render().text).toContain('100+ →');
  expect(render().text).toContain('#98–99');
  expect(render().text).toContain('≥3');
  vm.priorityLimit=0;
  vm.prioritySelection='card-7';
  expect(render().text).toContain('No improvement over the current best.');
});
