import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import compact from '../hololive/scoring-reviewed/compact/solver-data.json';
import {cardFitIndex,teamCardFit} from './optimizer-card-fit';
import {overlayGameOptimizerCards} from './game-optimizer-cards';
import {cardStats} from './card-stats';

const release=JSON.parse(readFileSync(new URL('../hololive/scoring-reviewed/game-scoring-release.json',import.meta.url),'utf8'));
const resources={account:release.account,data:release.scoring};
const data=overlayGameOptimizerCards(compact,resources);
const index=cardFitIndex(data,resources);
const anya='card-03005-5-uniq-0037-00',reine='card-03006-5-uniq-0038-00';
const team={
  cardIds:['card-00001-5-uniq-0000-00',anya,reine,'card-00026-5-uniq-0065-00','card-04007-5-uniq-0106-00'],
  lineup:[{level:10,bloom:0},{level:80,bloom:3},{level:43,bloom:1},{level:2,bloom:0},{level:80,bloom:5}],
  leaderChar:'chr-00006',outfitId:'cos-00006-uniq-0074-00',
};

describe('Team fit card inspector',()=>{
  it('uses the clicked position, including a projected level and Bloom, without mutating the result',()=>{
    const before=structuredClone(team);
    const view=teamCardFit(index,team,1);
    expect(view.stats).toEqual({performance:7221,technique:7845,sense:10909});
    expect(view.passive[0]).toMatchObject({amount:'+25%',who:'Anya Melfissa',gate:{met:true}});
    expect(view.passive[0].gate.matches.map(m=>m.characterId)).toEqual(['chr-03005','chr-03006']);
    expect(view.special.text).toContain('+115%');
    expect(view.active.timer).toContain('46%');
    expect(view.next).toEqual({stage:4,changes:['Passive · All stats +25% → +33%']});
    expect(view.connect).toMatchObject({amount:'+140%'});
    expect(view.connect.extent).toHaveLength(5);
    expect(view.outfit).toMatchObject({name:'Dreamy Breeze Ease',equipped:false});
    expect(teamCardFit(index,team,2).stats).toEqual(cardStats(reine,43,1)?.card);
    expect(team).toEqual(before);
  });

  it('distinguishes lineup conditions, thresholds during play and target limits',()=>{
    const withoutReine={...team,cardIds:team.cardIds.map(id=>id===reine?'card-00004-5-uniq-0005-00':id)};
    expect(teamCardFit(index,withoutReine,1).passive[0].gate.met).toBe(false);
    expect(teamCardFit(index,team,3).active.upgrade.met).toBe(true);
    expect(teamCardFit(index,withoutReine,3).active.upgrade.met).toBe(false);
    const irys=teamCardFit(index,team,4);
    expect(irys.active.upgrade.met).toBeUndefined();
    expect(irys.active.text).toContain('600 LIFE');
    expect(irys.passive[0].who).toBe('2 Cute members');
    expect(irys.passive[0].gate.matches).toHaveLength(3);
    expect(irys.next).toBeNull();
  });

  it('uses the actual leader for leader gates and includes secondary effects from both catalog formats',()=>{
    const test=structuredClone(index);
    const passive=test.cards[anya].passive.levels[0];
    Object.assign(passive,{gateType:'LEADER_GROUPING',gateGrouping:'grp-gamers',gateThreshold:0,
      actRateUp:14,value:0,stat:null,extra:[{stat:'sense',value:13,targetType:'ATTRIBUTE',targetAttr:1,targetCount:2}]});
    const effects=teamCardFit(test,team,1).passive;
    expect(effects[0]).toMatchObject({gate:{met:true},label:'Activation rate',amount:'+14%'});
    expect(effects[1]).toMatchObject({label:'Sense',amount:'+13%',who:'2 Cute members'});
    expect(teamCardFit(test,{...team,leaderChar:'chr-03005'},1).passive[0].gate.met).toBe(false);
    passive.additionalEffects=passive.extra;
    delete passive.extra;
    expect(teamCardFit(test,team,1).passive).toEqual(effects);
  });

  it('shows a missing condition instead of a base score for an entirely gated Active skill',()=>{
    const test=structuredClone(index);
    Object.assign(test.cards[anya].active.levels[1],{
      scoreUp:0,upScoreUp:130,upType:'ATTRIBUTE',upAttr:2,upThreshold:2,
    });
    const {active}=teamCardFit(test,team,1);
    expect(active.condition.met).toBe(false);
    expect(active.text).toContain('+130% with 2+ Pure members');
    expect(active.text).not.toContain('+0%');
  });

  it('covers all bundled rarities and Bloom stages, including non-scoring skills and missing Connect slots',()=>{
    const skills=[];
    for(const c of data.cards){
      for(let bloom=0;bloom<=c.maxBloom;bloom++){
        const result={...team,cardIds:[c.id,...team.cardIds.slice(1)],lineup:[{level:c.maxLevel,bloom}]};
        const view=teamCardFit(index,result,0);
        const caption=c.id+' B'+bloom;
        expect(view.passive.length,caption).toBeGreaterThan(0);
        expect(view.next?.stage,caption).toBe(bloom===c.maxBloom?undefined:bloom+1);
        expect(!!view.connect,caption).toBe(!!data.connects[c.id]);
        expect(view.outfit?.name,caption).toBeTruthy();
        skills.push(view.active.text,view.special.text,view.outfit.description,...view.next?.changes??[]);
      }
    }
    const text=skills.join(' ');
    expect(text).toContain('Restores');
    expect(text).toContain('GOOD or higher becomes PERFECT');
    expect(text).not.toMatch(/NaN|undefined|\[highlight|\[attribute|Effect unavailable/);
  });
});
