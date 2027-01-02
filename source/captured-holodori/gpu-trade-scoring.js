// Score the captured Active/Special windows on the GPU. The host prepares
// Board effects, unlock conditions and chart curves using the shared model.
const shader=`
struct Options { count: u32, maximumOnly: u32, pad1: u32, pad2: u32 }
@group(0) @binding(0) var<storage,read> rows: array<f32>;
@group(0) @binding(1) var<storage,read> offsets: array<u32>;
@group(0) @binding(2) var<uniform> options: Options;
@group(0) @binding(3) var<storage,read_write> scores: array<f32>;

@compute @workgroup_size(64)
fn scoreTimelines(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= options.count) { return; }
  let head = offsets[id.x];
  let activeCount = u32(rows[head]);
  let specialCount = u32(rows[head+1u]);
  let segmentCount = u32(rows[head+2u]);
  let activeStart = head+3u;
  let special = activeStart+5u*activeCount;
  let segments = special+3u*specialCount;
  var expected = 0.0;
  var maximum = 0.0;
  for (var i = 0u; i < segmentCount; i++) {
    let weight = rows[segments+i];
    if (weight <= 0.0) { continue; }
    var specialUp = 0.0;
    for (var s = 0u; s < specialCount; s++) {
      let k = special+3u*s;
      if (f32(i) >= rows[k] && f32(i) < rows[k+1u]) { specialUp = max(specialUp,rows[k+2u]); }
    }
    var values: array<f32,64>;
    var probabilities: array<f32,64>;
    var count = 0u;
    var maximumValue = 0.0;
    for (var a = 0u; a < activeCount; a++) {
      let k = activeStart+5u*a;
      if (f32(i) < rows[k] || f32(i) >= rows[k+1u]) { continue; }
      let value = rows[k+2u]*(1.0+(rows[k+3u]+specialUp));
      if (options.maximumOnly != 0u) { maximumValue = max(maximumValue,value); continue; }
      var p = count;
      loop {
        if (p == 0u || values[p-1u] >= value) { break; }
        values[p] = values[p-1u];
        probabilities[p] = probabilities[p-1u];
        p -= 1u;
      }
      values[p] = value;
      probabilities[p] = rows[k+4u];
      count += 1u;
    }
    if (options.maximumOnly != 0u) { maximum += maximumValue*weight; continue; }
    if (count > 0u) { maximum += values[0]*weight; }
    var remaining = 1.0;
    for (var a = 0u; a < count; a++) {
      expected += values[a]*probabilities[a]*remaining*weight;
      remaining *= 1.0-probabilities[a];
    }
  }
  scores[2u*id.x] = 1.0+expected;
  scores[2u*id.x+1u] = 1.0+maximum;
}
`;

const unitShader=`
struct Size { count: u32, pad0: u32, pad1: u32, pad2: u32 }
@group(0) @binding(0) var<storage,read> powers: array<u32>;
@group(0) @binding(1) var<storage,read> skills: array<f32>;
@group(0) @binding(2) var<uniform> size: Size;
@group(0) @binding(3) var<storage,read_write> scores: array<u32>;

// Unit Score uses an integer ceiling. In-chart lottery checks instead
// use the truncated client threshold supplied by the schedule.
fn upgradedPermil(base: u32, up: f32) -> u32 {
  return (base*(1000u+u32(up))+999u)/1000u;
}

// ceil(power * multiplier * 101867 / 50000000). Split the divisor into
// 40000 × 1250 so each partial product fits in u32 even when power times
// multiplier does not. Carry the low digit into the second ceiling.
fn unitScore(power: u32, multiplier: u32) -> u32 {
  let low = (power%40000u)*multiplier;
  let high = (power/40000u)*multiplier+low/40000u;
  let carry = ((low%40000u)*101867u+39999u)/40000u;
  let middle = (high%1250u)*101867u+carry;
  return (high/1250u)*101867u+(middle+1249u)/1250u;
}

fn activeAverage(head: u32, upgraded: bool) -> u32 {
  var total = vec3u(0u);
  for (var tick = 1u; tick <= 200u; tick++) {
    var weighted = 0u;
    var probabilities = 0u;
    let second = f32(tick);
    for (var member = 0u; member < 5u; member++) {
      let offset = head+2u+member*11u;
      let duration = skills[offset+5u];
      var cooldown = skills[offset+4u];
      if (cooldown <= 0.0 || duration <= 0.0) { continue; }
      var magnitude = u32(select(skills[offset],skills[offset+1u],second < skills[offset+2u]));
      var probability = u32(skills[offset+3u]);
      if (upgraded) {
        let effect = skills[head+1u]+skills[offset+7u]+skills[offset+8u];
        magnitude = upgradedPermil(magnitude,effect);
        probability = upgradedPermil(probability,skills[offset+9u]);
        cooldown /= 1.0+skills[offset+10u]/1000.0;
      }
      let start = floor((second+0.0001)/cooldown)*cooldown;
      if (start > 0.0 && second+0.0001 < start+duration) {
        weighted += magnitude*probability;
        probabilities += probability;
      }
    }
    if (probabilities > 0u) {
      // Accumulating 200 weighted averages in f32 can move the ceiling
      // by a full permil. Keep the quotient and two fractional 16-bit
      // digits separately. Five activation rates sum to far below 65536.
      let divisor = max(1000u,probabilities);
      let high = (weighted%divisor)<<16u;
      let low = (high%divisor)<<16u;
      total += vec3u(weighted,high,low+divisor/2u)/vec3u(divisor);
    }
  }
  let fraction = total.y+(total.z>>16u);
  let whole = total.x+(fraction>>16u);
  let remainder = (fraction<<16u)+(total.z&65535u);
  // Reference epsilon: round(1e-9 * 200 ticks * 2^32).
  return (whole+199u+select(0u,1u,remainder>859u))/200u;
}

@compute @workgroup_size(64)
fn scoreUnits(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= size.count) { return; }
  let power = powers[id.x];
  let head = id.x*57u;
  var bonus = skills[head];
  if (bonus < 0.0) {
    let base = activeAverage(head,false);
    var special = 0u;
    var passive = false;
    var board = false;
    for (var member = 0u; member < 5u; member++) {
      let offset = head+2u+member*11u;
      special += u32(skills[offset+6u]);
      passive = passive || skills[offset+7u] > 0.0;
      board = board || skills[offset+8u] > 0.0 || skills[offset+9u] > 0.0 || skills[offset+10u] > 0.0;
    }
    let sources = select(0u,1u,skills[head+1u] > 0.0)+select(0u,1u,passive)+select(0u,1u,board);
    var boosted = base;
    if (sources > 0u) { boosted = max(base,activeAverage(head,true)+sources-1u); }
    // Special contributions are packed at 200x precision. Split the
    // denominator (120000 * 200) to avoid overflowing the product.
    let scaled = base*(special/24000u)+(base*(special%24000u)+23999u)/24000u;
    bonus = f32(boosted+(scaled+999u)/1000u);
  }
  scores[id.x] = unitScore(power,1000u+u32(bonus));
}
`;

function boardMetric(scores,{sortBy='avg',merged=false,rangeWeights},eventBonus=0,epPermil){
  const index=sortBy==='max'?1:0;
  if(merged){
    const top=[...scores].sort((a,b)=>Math.ceil(b[index]/5000)-Math.ceil(a[index]/5000)||
      Math.round(b[index])-Math.round(a[index])||b[1-index]-a[1-index]).slice(0,3);
    return {value:top.reduce((n,row)=>n+Math.ceil(row[index]/5000),0),
      tie:top.reduce((n,row)=>n+Math.round(row[index]),0),otherScore:top.reduce((n,row)=>n+Math.round(row[1-index]),0)};
  }
  function total(metric){
    let value=scores.reduce((sum,row,i)=>sum+row[metric]*(rangeWeights?.[i]??1),0);
    if(eventBonus>0)value=Math.ceil(value*(1+eventBonus/1000));
    return epPermil===undefined?value:(120+value/15000)*(1+epPermil/1000);
  }
  const value=total(index);
  return {value,tie:value,otherScore:total(1-index)};
}

/** Rank funded proposals on the GPU, with shared reference math for finalists. */
export function createGpuObjectiveScorer(kernels,scoreTimelines=createGpuTradeScorer(kernels)){
  let unitPipeline;
  return async function scoreObjectives(trials,options={}){
    if(!trials.length)return [];
    if(options.unit){
      unitPipeline??=kernels.pipeline(unitShader,'scoreUnits');
      const batches=[];
      for(let start=0;start<trials.length;start+=65536){
        const batch=trials.slice(start,start+65536);
        const powers=Uint32Array.from(batch,row=>Math.round(row.power));
        const skills=new Float32Array(batch.length*57);
        for(const [index,row] of batch.entries()){
          const offset=index*57;
          skills[offset]=row.members?-1:row.bonus;
          skills[offset+1]=row.outfitBonus??0;
          for(const [position,member] of (row.members??[]).entries()){
            skills.set([member.mag,member.magLo,member.onset,member.prob,member.cooldown,member.duration,
              member.magS*member.durS*(200+member.riderS/10),member.ePassive,member.eBoard,member.probUp,member.shorten],
            offset+2+position*11);
          }
        }
        const scores=await kernels.dispatch(await unitPipeline,[powers,new Uint32Array(skills.buffer),[batch.length,0,0,0]],
          batch.length,[Math.ceil(batch.length/64)]);
        batches.push(...scores);
      }
      return batches.map(value=>({value,tie:value}));
    }
    const scores=await scoreTimelines(trials.map(trial=>trial.windows));
    return scores?.map((row,index)=>boardMetric(row,options,trials[index].eventBonus,trials[index].epPermil))??null;
  };
}

function curveAt(curve,time,seconds){
  if(!curve.length)return Math.min(1,Math.max(0,time/seconds));
  const index=Math.max(0,Math.min(curve.length-1,Math.floor(time)));
  if(index===curve.length-1)return curve[index];
  return curve[index]+(curve[index+1]-curve[index])*(time-index);
}

export function createGpuTradeScorer(kernels){
  let pipeline;
  let curveCount=0;
  const curves=new WeakMap();
  const timelineKeys=new WeakMap();
  const cache=new Map();
  // Board batches already intern schedules. Reuse the actual GPU output
  // for the lifetime of that schedule without serializing all its windows.
  const boardScores=[new WeakMap(),new WeakMap()];
  function multiplierKey({active,special,seconds,curve,outfit},maximumOnly){
    const previous=timelineKeys.get(active);
    if(previous?.special===special&&previous.seconds===seconds&&previous.curve===curve&&previous.outfit===outfit&&
      previous.maximumOnly===maximumOnly)
      return previous.key;
    if(!curves.has(curve))curves.set(curve,curveCount++);
    const key=JSON.stringify([curves.get(curve),seconds,outfit,maximumOnly,
      active.map(({s,e,raw,eff,p})=>[s,e,raw,eff,maximumOnly?0:p]),special.map(({s,e,sup})=>[s,e,sup])]);
    timelineKeys.set(active,{special,seconds,curve,outfit,maximumOnly,key});
    return key;
  }
  return async function scoreTrades(trials,maximumOnly=false){
    const rows=[],offsets=[],ranges=[],pending=new Map();
    const schedules=boardScores[Number(maximumOnly)];
    for(const trial of trials){
      const range=[];
      for(const timeline of trial){
        // Parameters and song bonuses scale the same Active/Special windows.
        // Retain the multiplier itself, including in-flight duplicates. An
        // Any Song trial can reuse hundreds of these per Board adjustment.
        const key=timeline.schedule??multiplierKey(timeline,maximumOnly);
        const cached=(timeline.schedule?schedules.get(key):cache.get(key))??pending.get(key);
        if(cached){range.push(cached);continue;}
        const row=[0,0];
        range.push(row);
        pending.set(key,row);
        const {active,special,seconds,curve,outfit}=timeline.schedule??timeline;
        const edges=new Set([0,seconds]);
        for(const {s,e} of active){edges.add(s);edges.add(e);}
        for(const {s,e} of special){
          if(s<seconds)edges.add(Math.max(0,s));
          if(e<seconds)edges.add(Math.max(0,e));
        }
        const sorted=[...edges].sort((a,b)=>a-b),segmentCount=sorted.length-1;
        offsets.push(rows.length);
        const edgeIndex=new Map();
        for(let i=0;i<sorted.length;i++)edgeIndex.set(sorted[i],i);
        if(!maximumOnly&&active.length>64){
          const overlapDelta=new Int32Array(sorted.length);
          for(const {s,e} of active){
            overlapDelta[edgeIndex.get(s)]++;
            overlapDelta[edgeIndex.get(e)]--;
          }
          let overlap=0;
          for(const delta of overlapDelta)if((overlap+=delta)>64)return null;
        }
        rows.push(active.length,special.length,segmentCount);
        // Match clientSupportedSkillRatio. Store the combined permanent
        // coefficient once before adding the temporary Special in f32.
        for(const {s,e,raw,eff,p} of active)rows.push(edgeIndex.get(s),edgeIndex.get(e),
          Math.round(raw*10)/1000,Math.fround(outfit+eff*1000)/1000,p);
        for(const {s,e,sup} of special)rows.push(edgeIndex.get(Math.max(0,s))??segmentCount,
          edgeIndex.get(Math.max(0,e))??segmentCount,sup);
        let previous=curveAt(curve,sorted[0],seconds);
        for(let i=1;i<sorted.length;i++){
          const current=curveAt(curve,sorted[i],seconds);
          rows.push(current-previous);
          previous=current;
        }
      }
      ranges.push(range);
    }
    if(offsets.length){
      pipeline??=kernels.pipeline(shader,'scoreTimelines');
      const words=new Uint32Array(Float32Array.from(rows).buffer);
      const scores=new Float32Array(offsets.length*2);
      const compute=await pipeline;
      // Fit even the minimum WebGPU storage limits when a large proposal
      // batch includes several long Generic or Rating chart scenarios.
      for(let start=0;start<offsets.length;){
        let end=start+1;
        while(end<offsets.length&&end-start<16384&&(offsets[end+1]??words.length)-offsets[start]<1048576)end++;
        const chunk=words.subarray(offsets[start],offsets[end]??words.length);
        const count=end-start;
        const indices=Uint32Array.from(offsets.slice(start,end),index=>index-offsets[start]);
        const output=await kernels.dispatch(compute,[chunk,indices,[count,Number(maximumOnly),0,0]],count*2,[Math.ceil(count/64)]);
        scores.set(new Float32Array(output.buffer,output.byteOffset,output.length),start*2);
        start=end;
      }
      let index=0;
      for(const [key,row] of pending){
        row[0]=scores[index++];
        row[1]=scores[index++];
        if(typeof key==='string')cache.set(key,row);
        else schedules.set(key,row);
      }
    }
    const result=ranges.map((range,i)=>range.map(([average,maximum],j)=>{
      const base=trials[i][j].base;
      return [base*average,base*maximum];
    }));
    while(cache.size>1024)cache.delete(cache.keys().next().value);
    return result;
  };
}
