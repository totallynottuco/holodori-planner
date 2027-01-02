import {decodeOptimizerChart,officialComboMultiplierPermil} from '../hololive/vendor/shared/optimizer-chart-pack';
import {inspectChartScoreEvidence} from '../hololive/vendor/shared/chart-score-baseline';
import {projectedMobileNoteAward} from '../hololive/vendor/shared/live-score';
import {clientSupportedSkillRatio} from '../hololive/vendor/shared/live-skill-arithmetic';

// Signed chart data is immutable. Keep chart geometry across finalists, but keep
// formation-dependent scores in the individual finalist evaluator.
const chartTables=new WeakMap();
export function mobileRangeNotes(resources,song,chart){
  if(!resources)return null;
  let tables=chartTables.get(resources);
  if(!tables)chartTables.set(resources,tables=new Map());
  const key=song.id+'_'+chart.type, row=resources.pack.rowsByKey.get(key), music=resources.data.songs[song.id];
  if(!row||!music||row[2]!==chart.level||row[5]!==chart.notes||!resources.denominators.get(key))return null;
  if(tables.has(key))return tables.get(key);
  const combo=resources.data.comboGroups[music.comboGroupId];
  if(combo?.length!==11||!combo.every((band,i)=>band.comboCountFrom===100*i&&band.scoreUpPermil===10*i))return null;
  const decoded=decodeOptimizerChart(resources.pack,key,'mobile');
  const evidence=inspectChartScoreEvidence(decoded,resources.denominators).denominator;
  if(!evidence)return null;
  const table=prepareNoteTable(decoded,evidence,music.scoreCoefficientPermil);
  tables.set(key,table);
  return table;
}

function prepareNoteTable(chart,evidence,songCoefficient){
  const times=chart.eventTimesMicroseconds,weights=chart.eventWeightsPermil;
  // Do not retain the rest of the decoded chart through the awards closure.
  const {difficultyLevel}=chart;
  const kinds=[...new Set(weights)],stride=kinds.length;
  const classes=Uint8Array.from(weights,(weight,i)=>(officialComboMultiplierPermil(i+1)-1000)/10*stride+kinds.indexOf(weight));
  const ties=[];
  for(let boundary=99;boundary<Math.min(1000,times.length);boundary+=100){
    let start=boundary,end=boundary+1;
    while(start>0&&times[start-1]===times[boundary])start--;
    if(start===boundary)continue;
    while(end<times.length&&times[end]===times[boundary])end++;
    if(new Set(weights.subarray(start,end)).size>1)
      ties.push({start,end,highSlots:end-boundary,first:(boundary+1)/100*stride-stride});
  }
  // Bounded, exact lookup. A collision only costs another binary search.
  // Reuse the most recent timestamp for each slot across all formations.
  const secondsAt=new Float64Array(128).fill(NaN),offsets=new Uint32Array(128);
  // A proc or SP check sees the combo strictly before notes at its timestamp.
  function notesBefore(seconds){
    const slot=Math.imul(seconds*1e6,0x9e3779b9)>>>25;
    if(secondsAt[slot]===seconds)return offsets[slot];
    let low=0,high=times.length;
    while(low<high){
      const mid=(low+high)>>>1;
      if(times[mid]/1e6<seconds)low=mid+1;else high=mid;
    }
    secondsAt[slot]=seconds;
    offsets[slot]=low;
    return low;
  }
  function awards(power,board,tower=0){
    const award=projectedMobileNoteAward(power,songCoefficient,difficultyLevel,evidence.completePerfectSumPermil,
      evidence.chartScoreCoefficientPermyriad??10000,board,tower);
    const cache=new Map();
    return strength=>{
      let values=cache.get(strength);
      if(!values){
        values=new Float64Array(11*stride);
        for(let i=0;i<values.length;i++)values[i]=award(Math.floor(i/stride)/100,strength,kinds[i%stride]);
        if(cache.size>=32)cache.delete(cache.keys().next().value);
        cache.set(strength,values);
      }
      return values;
    };
  }
  return {seconds:chart.durationMicroseconds/1e6,slots:chart.special_points,notesBefore,ties,awards,
    count:times.length,classes,stride};
}

// Each cached span keeps two endpoints and up to eight packed pairs
// (24-bit occurrence count, 8-bit note class). Wider spans use the normal scan.
const spanSlots=256,spanWidth=10;

// Lease one sweep buffer per worker. Only a successful, cleaned-up sweep
// returns it, so a failed run or nested preview cannot leak windows.
function sweepBuffer(){
  return {edges:[],indices:[],bits:new Uint32Array(64),rows:[],open:[],outcomes:[],
    spans:new Uint32Array(spanSlots*spanWidth),
    counts:new Uint32Array(256),order:new Uint8Array(256)};
}
let scratch;
function expectedAward(id,survival,base,outcomes){
  let total=survival*base[id];
  for(let j=0;j<outcomes.length;j++)total+=outcomes[j].mass*outcomes[j].points[id];
  return total;
}

// Inputs may contain projected formation modifiers. Notes, half-open windows,
// float32 awards and strongest-successful-Active probabilities use Mobile rules.
export function scoreMobileWindows(table,windows,awards,collectSegment,sweep=false){
  const buffer=scratch??sweepBuffer();
  scratch=null;
  const {edges,indices,rows,open,outcomes,counts,order}=buffer;
  // Check and SP boundaries are already integer note indices. A sparse
  // bitset visits them in ascending order without sorting dozens of values
  // per permutation. Each start bucket retains its original insertion order.
  const words=Math.ceil(table.count/32);
  if(buffer.bits.length<words)buffer.bits=new Uint32Array(words);
  const bits=buffer.bits;
  // Adjacent slot permutations share most Active boundaries. Retain only
  // 256 exact spans of the current immutable chart, in first-note order.
  const spans=sweep?buffer.spans:null;
  if(spans&&buffer.classes!==table.classes){
    spans.fill(0);
    buffer.classes=table.classes;
  }
  const base=awards(0);
  let used=0,nextTie=0;
  function edge(index){
    let list=edges[index];
    if(!list)edges[index]=list=[];
    bits[index>>>5]|=1<<(index&31);
    return list;
  }
  function add(window){
    const start=table.notesBefore(window.s),end=table.notesBefore(window.e);
    if(start>=end)return;
    const row=rows[used++]??={window:null,end:0,support:-1,strength:0,points:null,plain:null,mass:0};
    row.window=window;
    row.end=end;
    row.support=-1;
    if(window.raw!==undefined){
      const plain=window.plain??=clientSupportedSkillRatio(Math.round(window.raw*10),windows.outfit+window.eff*1000,0);
      row.plain=awards(plain);
    }
    edge(start).push(row);
    if(end<table.count)edge(end);
  }
  edge(0);
  for(const window of windows.active)if(window.p>0&&window.raw>0)add(window);
  for(const window of windows.special)if(window.sup>0)add(window);
  for(let word=0;word<words;word++){
    let flags=bits[word];
    if(!flags)continue;
    bits[word]=0;
    while(flags){
      indices.push((word<<5)+31-Math.clz32(flags&-flags));
      flags&=flags-1;
    }
  }
  let score=0,maxScore=0,unskilled=0,plainScore=0,lowerAdjustment=0,upperAdjustment=0;
  for(let i=0;i<indices.length;i++){
    const start=indices[i],end=indices[i+1]??table.count,updates=edges[start];
    let live=0,support=0;
    for(let j=0;j<open.length;j++)if(open[j].end>start)open[live++]=open[j];
    open.length=live;
    for(let j=0;j<updates.length;j++)open.push(updates[j]);
    for(const row of open)if(row.window.sup>support)support=row.window.sup;
    outcomes.length=0;
    for(const row of open){
      const window=row.window;
      if(window.raw===undefined)continue;
      if(row.support!==support){
        row.support=support;
        row.strength=support?clientSupportedSkillRatio(Math.round(window.raw*10),windows.outfit+window.eff*1000,Math.fround(support)):window.plain;
        row.points=support?awards(row.strength):row.plain;
      }
      // Stable strongest-first ordering, including equal-strength lotteries.
      let j=outcomes.length;
      while(j&&outcomes[j-1].strength<row.strength){outcomes[j]=outcomes[j-1];j--;}
      outcomes[j]=row;
    }
    let survival=1;
    for(const row of outcomes){
      row.mass=survival*row.window.p;
      survival*=1-row.window.p;
    }
    const strongest=outcomes[0]?.points??base;
    // Successive spans partition the chart. Count every note just once in
    // one reusable histogram, preserving first-seen order for float sums.
    let size=0;
    const slot=(start%spanSlots)*spanWidth;
    if(spans&&spans[slot]===start&&spans[slot+1]===end){
      for(let k=slot+2;k<slot+spanWidth&&spans[k];k++){
        const packed=spans[k],id=packed&255;
        order[size++]=id;
        counts[id]=packed>>>8;
      }
    }else{
      for(let j=start;j<end;j++){
        const id=table.classes[j];
        if(counts[id]++===0)order[size++]=id;
      }
      if(spans&&size<=spanWidth-2&&end-start<0x1000000){
        spans[slot]=start;
        spans[slot+1]=end;
        for(let k=0;k<size;k++)spans[slot+2+k]=counts[order[k]]<<8|order[k];
        if(size<spanWidth-2)spans[slot+2+size]=0;
      }
    }
    if(collectSegment){
      const total=points=>{
        let sum=0;
        for(let j=0;j<size;j++)sum+=counts[order[j]]*points[order[j]];
        return sum;
      };
      collectSegment(total(base),outcomes.map(row=>({window:row.window,score:total(row.points)})));
    }
    for(let j=0;j<size;j++){
      const id=order[j],count=counts[id];
      counts[id]=0;
      let plain=survival*base[id],expected=plain;
      for(const row of outcomes){
        plain+=row.mass*row.plain[id];
        expected+=row.mass*row.points[id];
      }
      score+=count*expected;
      plainScore+=count*plain;
      maxScore+=count*strongest[id];
      unskilled+=count*base[id];
    }
    // The reviewed expectation takes the midpoint of legal simultaneous-note
    // orders at combo boundaries. The maximum uses the stored chart order.
    while(nextTie<table.ties.length&&table.ties[nextTie].start<end){
      const tie=table.ties[nextTie++];
      const deltas=[];
      let recorded=0;
      for(let j=tie.start;j<tie.end;j++){
        const low=tie.first+table.classes[j]%table.stride;
        const delta=expectedAward(low+table.stride,survival,base,outcomes)-expectedAward(low,survival,base,outcomes);
        deltas.push(delta);
        if(table.classes[j]!==low)recorded+=delta;
      }
      deltas.sort((a,b)=>a-b);
      lowerAdjustment-=recorded;
      upperAdjustment-=recorded;
      for(let j=0;j<tie.highSlots;j++){
        lowerAdjustment+=deltas[j];
        upperAdjustment+=deltas[deltas.length-1-j];
      }
    }
  }
  for(const index of indices)edges[index].length=0;
  for(let j=0;j<used;j++)rows[j].window=rows[j].points=rows[j].plain=null;
  indices.length=open.length=outcomes.length=0;
  scratch=buffer;
  const specialPoints=score-plainScore;
  score=(Math.floor((score+lowerAdjustment)*1000)+Math.floor((score+upperAdjustment)*1000))/2000;
  return {score,maxScore,activePermil:unskilled?(plainScore/unskilled-1)*1000:0,
    specialPermil:unskilled?specialPoints/unskilled*1000:0,uptime:windows.uptime};
}
