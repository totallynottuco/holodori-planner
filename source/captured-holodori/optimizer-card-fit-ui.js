import {cardStatRows} from './card-stats-ui';

function connectPattern(h,extent){
  if(!extent?.length)return null;
  // Use Board coordinates (+Y up). Shift the origin for asymmetric footprints.
  const xs=extent.map(([x])=>x),ys=extent.map(([,y])=>-y);
  const origin=axis=>Math.min(4-Math.max(...axis),Math.max(2,-Math.min(...axis)));
  const x0=origin(xs),y0=origin(ys);
  return h('span',{class:'holo-fit-range',role:'img','aria-label':extent.length+' nodes in range'},
    Array.from({length:25},(_,i)=>{
      const x=i%5-x0,y=y0-Math.floor(i/5);
      return h('i',{class:!x&&!y?'is-slot':extent.some(([dx,dy])=>dx===x&&dy===y)?'in-range':''});
    }));
}

/** Read-only result inspection. Keep the tab selection local to this dialog. */
export function createTeamCardPreview({h,button,icon}){
  return {
    name:'TeamCardPreview',
    props:{cards:Array,position:Number,portrait:Function},
    data(){return {section:null};},
    watch:{
      position(){
        for(const region of this.$el.querySelectorAll('.holo-fit-overview,.holo-fit-card,.holo-fit-main:not([inert]),.holo-fit-detail:not([inert])')){
          if(region.scrollTop)region.scrollTop=0;
        }
      },
    },
    render(){
      const {cards,position}=this;
      const {fit}=cards[position];
      // A shared set of columns keeps each action in place even on maxed cards.
      const tabs=[['next','Next Bloom'],['outfit','Outfit'],['connect','Connect']]
        .filter(([key])=>cards.some(card=>card.fit?.[key]));
      const selected=fit?.[this.section]?this.section:tabs.find(([key])=>fit?.[key])?.[0];
      const unavailable=()=>h('p',{class:'text-sm text-gray-400'},'Card details are unavailable for this result.');
      const status=(met,yes,no)=>met==null?null:h('span',{class:'holo-fit-status '+(met?'is-met':'is-missing')},[
        icon(met?'check':'x'),met?yes:no,
      ]);
      const live=(kind,skill)=>skill?h('section',{class:'holo-fit-live'},[
        h('span',{class:'holo-fit-icon is-'+kind,'aria-hidden':'true'},kind==='active'?'A':'SP'),
        h('div',{},[
          h('div',{class:'holo-fit-line'},[
            h('strong',{},kind==='active'?'Active skill':'Special skill'),
            skill.condition?status(skill.condition.met,'Condition met','Condition unmet'):
              status(skill.upgrade?.met,'Boost active','Base effect'),
          ]),
          h('p',{},skill.text),
          skill.timer?h('small',{},skill.timer):null,
        ]),
      ]):null;
      const skills=({passive,special,active})=>{
        const gates=passive.map(p=>p.gate).filter(Boolean);
        const met=gates.length&&gates.every(g=>g.met!=null)?gates.every(g=>g.met):null;
        const audience=passive.flatMap(p=>{
          if(p.gate?.matches)return [p.gate];
          if(!p.targets||p.targets.length===1&&p.who===p.targets[0].character)return [];
          return [{matches:p.targets,label:p.targets.length?'Eligible members':'No eligible members'}];
        }).filter((row,i,rows)=>rows.findIndex(item=>item.label===row.label)===i);
        return [
          h('section',{class:'holo-fit-passive'},[
            h('div',{class:'holo-fit-line'},[h('h3',{class:'font-semibold'},'Passive skill'),
              status(met,'Condition met','Condition unmet')]),
            ...passive.map(p=>h('p',{},p.text??[p.label+' ',h('strong',{},p.amount),' for '+p.who])),
            ...audience.map(({matches,label})=>h('div',{class:'holo-fit-matches'},[
              matches.length?h('div',{class:'holo-fit-icons'},matches.map(m=>this.portrait(m.characterId,30))):null,
              h('div',{},[matches.length?h('strong',{},matches.map(m=>m.character).join(', ')):null,
                h('small',{},label)]),
            ])),
          ]),
          live('special',special),live('active',active),
        ];
      };
      const extra=(key,{next,outfit,connect},visible)=>{
        if(key==='next')return [
          h('strong',{class:'holo-fit-bloom'},[h('img',{src:'/assets/ui/bloom-flower.webp',alt:'',width:16,height:16}),'Bloom '+next.stage]),
          ...next.changes.map(text=>h('p',{},text)),
        ];
        if(key==='outfit')return [
          h('div',{class:'holo-fit-line'},[h('strong',{},outfit.name),
            outfit.equipped?status(true,'Equipped'):h('small',{},'Leader outfit')]),
          h('p',{},outfit.description||'No outfit skill.'),
        ];
        if(key==='connect')return [
          h('div',{class:'holo-fit-connect'},[visible?connectPattern(h,connect.extent):h('span',{class:'holo-fit-range'}),
            h('p',{},['Board effects ',h('strong',{},connect.amount),' for all nodes in range.'])]),
        ];
        return [];
      };
      // Each stack shares one grid cell. The longest content sizes it at the
      // actual wrap width. Only the current layer is visible and interactive.
      return h('div',{class:'holo-team-card-preview'},[
        h('div',{class:'holo-fit-overview',role:'region','aria-label':'Card and skills'},[
          h('div',{class:'holo-fit-card'},[
            this.$slots.default(),
            fit?h('div',{class:'holo-fit-stats','aria-label':'Card stats before team and Board bonuses'},
              cardStatRows(h,fit.stats,{padded:false})):null,
          ]),
          h('div',{class:'holo-fit-stack holo-fit-skills'},cards.map((card,i)=>
            h('div',{key:card.id,class:'holo-fit-main',inert:i===position?null:'',role:'region','aria-label':'Card skills'},
              card.fit?skills(card.fit):[unavailable()]))),
        ]),
        tabs.length?h('div',{class:'holo-fit-extras'},[
          tabs.length>1?h('div',{class:'holo-team-preview-tabs',role:'group','aria-label':'Card details'},
            tabs.map(([id,label])=>button(label,()=>{this.section=id;},{
              key:id,'aria-pressed':selected===id,disabled:!fit?.[id],
            }))):null,
          h('div',{class:'holo-fit-stack holo-fit-panels','aria-live':'polite'},cards.flatMap((card,i)=>
            tabs.filter(([key])=>card.fit?.[key]).map(([key,label])=>{
              const visible=i===position&&selected===key;
              return h('div',{key:card.id+key,class:'holo-fit-detail',inert:visible?null:'',
                role:'region','aria-label':label},extra(key,card.fit,visible));
            }))),
        ]):null,
      ]);
    },
  };
}
