import {boardLevelGuide,levelForPoints} from './board-level-guide';
import {formatNumber} from './regional-formats';
import {resourceImage} from './game';

const level=n=>n==null?'—':'Lv '+formatNumber(n);
const points=n=>Number.isFinite(n)?formatNumber(n)+' Pt':'—';
const branchNames={red:'Leader',blue:'Member',green:'Team',yellow:'Song'};

export function renderBoardLevelOverview(h,roles,selected,select){
  const row=(name,field)=>h('tr',{},[
    h('th',{scope:'row'},name),
    ...roles.map(role=>h('td',{key:role.label},role[field]==null?'—':[h('button',{
      type:'button','aria-pressed':selected?.field===field&&selected?.heading===role.heading,
      'aria-label':role.heading+', '+name+', '+level(role[field]),
      onClick:()=>select({field,heading:role.heading,level:role[field]}),
    },level(role[field]))])),
  ]);
  return h('table',{class:'holo-progress-levels rounded-md bg-gray-800','aria-label':'Holomem Board level guide'},[
    h('thead',{},[h('tr',{},[
      h('th',{scope:'col'},'Level guide'),
      ...roles.map(({label,color,heading})=>h('th',{key:label,scope:'col'},[
        h('span',{},[h('img',{src:resourceImage(color+'Cube'),width:18,height:18,alt:''}),heading]),
      ])),
    ])]),
    h('tbody',{},[row('One song','one'),row('All paths','all')]),
  ]);
}

export function createBoardLevelHint({h,vnode,resolve,OverlayPanel}){
  const cube=color=>h('img',{src:resourceImage(color+'Cube'),alt:branchNames[color],width:19,height:19});
  return {
    name:'BoardLevelHint',
    props:{owner:String,memberName:String,plan:Function},
    data:()=>({open:false}),
    deactivated(){this.$refs.panel?.hide();},
    methods:{
      dismiss(){
        this.$refs.panel.hide();
        this.$refs.trigger.focus({preventScroll:true});
      },
      keydown(event){
        if(event.key!=='Escape'||!this.open)return;
        event.stopPropagation();
        this.dismiss();
      },
      general(){
        const row=({label,color,one,all})=>h('tr',{key:label},[
          h('th',{scope:'row'},[cube(color),label]),
          h('td',{},formatNumber(one)),h('td',{},formatNumber(all)),
        ]);
        return h('table',{class:'holo-level-table'},[
          h('thead',{},[h('tr',{},['Role','One song','All paths'].map(s=>h('th',{scope:'col'},s)))]),
          h('tbody',{},boardLevelGuide(this.owner).map(row)),
        ]);
      },
      lineup({role,songLabels,selected,costs,level:target,points:total,dreamRank,accountRank,capped,step}){
        const row=(name,price,rank)=>h('div',{class:'holo-level-row'},[
          h('span',{},name),h('span',{},points(price)),h('strong',{},level(rank)),
        ]);
        return [
          h('div',{class:'holo-level-role'},[role,...songLabels,...(capped&&songLabels.length?['Capped']:[])].join(' · ')),
          row('Selected plan',selected,levelForPoints(this.owner,selected)),
          step?.branch?row([cube(step.branch),'Next unlock'],step.points,step.level):null,
          target?row('Scoring paths',total,target):null,
          target?h('div',{class:'holo-level-costs'},[
            ...Object.keys(branchNames).filter(color=>costs.has(color)).map(color=>
              h('span',{key:color},[cube(color),points(costs.get(color))])),
            dreamRank>accountRank?h('span',{class:'text-gray-300'},'Dream Rank '+formatNumber(dreamRank)):null,
          ]):null,
        ];
      },
    },
    render(){
      const panelId='holo-level-'+this.$.uid;
      const label=this.plan?'Board levels for '+this.memberName:'Holomem level guide';
      const icon=name=>vnode(resolve(name+'-icon'),{class:'w-4 h-4','aria-hidden':'true'});
      return h('span',{class:'holo-level-hint'},[
        h('button',{ref:'trigger',type:'button',class:'holo-level-info rounded hover:bg-gray-700',
          'aria-expanded':this.open,'aria-controls':panelId,'aria-haspopup':'dialog','aria-label':label,
          onKeydown:this.keydown,onClick:event=>{
            // The button also lives in a native Board accordion summary.
            event.preventDefault();
            this.$refs.panel.toggle(event);
          }},[icon('information-circle')]),
        vnode(OverlayPanel,{ref:'panel',id:panelId,'aria-label':label,
          class:'holo-level-panel'+(this.plan?' holo-level-plan':''),
          onShow:()=>{this.open=true;},onHide:()=>{this.open=false;},
        },{default:()=>{
          const detail=this.plan?.();
          return [h('div',{onKeydown:this.keydown},[
            h('div',{class:'holo-level-head'},[
              detail?h('img',{src:detail.portrait,alt:'',width:25,height:25}):null,
              h('strong',{},this.memberName??label),
              detail?h('span',{class:'text-gray-300'},level(detail.current)):null,
              h('button',{type:'button',class:'holo-level-close rounded hover:bg-gray-600',
                'aria-label':'Close level guide',onClick:this.dismiss},[icon('x')]),
            ]),
            ...(detail?this.lineup(detail):[this.general()]),
          ])];
        }}),
      ]);
    },
  };
}
