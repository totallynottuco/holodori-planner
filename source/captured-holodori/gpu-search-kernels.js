import {compareObjectives,compareSongResults,ratingFor} from './optimizer-score-order';
import {evaluateReferenceTeam,withReferenceChart} from './reference-rating-math';
import {projectedActiveBoards} from './board-screening';
import {eligibleTeamOutfits as eligibleGpuOutfits,isTeamCardEligible} from './team-card-pool';
export {eligibleGpuOutfits};

const outfitStatFields={PERFORMANCE_UP_PERMIL_UP:'performance',TECHNIQUE_UP_PERMIL_UP:'technique',
  SENSE_UP_PERMIL_UP:'sense'};

// The fourth kernel lane can hold any one of the three stats. Keep a
// separate set of proposals for each actual outfit condition so raw power
// cannot crowd out teams that need two or three matching members together.
export function outfitStatPools(outfits,cards,stats,skills,locked,context,width){
  const occupied=new Set(locked.map(i=>cards[i].characterId));
  const open=cards.map((_,i)=>i).filter(i=>!occupied.has(cards[i].characterId));
  const pools=new Map();
  for(const [,outfit] of outfits){
    const gates=(outfit.triggers??[]).filter(t=>t.type==='DECK_CARD_ATTRIBUTE'||t.type==='DECK_CARD_CHARACTER_GROUPING');
    for(const effect of outfit.effects){
      const field=outfitStatFields[effect.type];
      if(!field||!effect.permil)continue;
      for(const gate of gates.length?gates:[null]){
        const group=gate?.type==='DECK_CARD_CHARACTER_GROUPING'?gate.grouping:null;
        const attr=gate?.type==='DECK_CARD_ATTRIBUTE'?gate.attr:null;
        const match=i=>group?cards[i].groupingIds.includes(group):attr!=null?cards[i].attribute===attr:true;
        const needed=Math.max(0,(gate?.count??0)-locked.filter(match).length);
        if(needed>5-locked.length)continue;
        const key=[field,needed,needed?gate.type:'',needed?group??attr:''].join('|');
        const weight=Math.min(500,Math.round(effect.permil/10));
        if(weight<=(pools.get(key)?.weight??0))continue;
        const features=stats.map(([member,power,type],i)=>
          [member,power+skills[i],type,context.stats.get(cards[i].id)[field]]);
        const strength=i=>features[i][1]+features[i][3]*weight/100;
        const all=open.slice().sort((a,b)=>strength(b)-strength(a));
        const matching=needed?all.filter(match):all;
        if(new Set(matching.map(i=>cards[i].characterId)).size<needed)continue;
        const slots=Array.from({length:5},(_,i)=>i<locked.length?[locked[i]]:
          (i<locked.length+needed?matching:all).slice(0,width));
        pools.set(key,{slots,features,weight});
      }
    }
  }
  return pools;
}

const workgroupSize=64;

// The host supplies up to five ordered lists of eligible card indices. The
// mixed-radix index represents an actual five-slot lineup, not a score input
// precomputed by the reference solver.
const teamShader=`
struct Card { member: u32, power: u32, cardType: u32, performance: u32 }
struct Candidate { index: u32, value: u32 }
struct Search { count: u32, preferredAttribute: u32, performance: u32, retainAll: u32 }
@group(0) @binding(0) var<storage,read> cards: array<Card>;
@group(0) @binding(1) var<storage,read> slots: array<u32>;
@group(0) @binding(2) var<uniform> search: Search;
@group(0) @binding(3) var<storage,read_write> winners: array<Candidate>;
var<workgroup> candidates: array<Candidate,64>;

fn better(a: Candidate, b: Candidate) -> bool {
  return a.value > b.value || (a.value == b.value && a.index < b.index);
}

fn slotCard(seat: u32, index: u32) -> Card {
  return cards[slots[slots[5u+seat]+index]];
}

fn contribution(card: Card) -> u32 {
  let matchesType = search.preferredAttribute != 0u && card.cardType == search.preferredAttribute;
  return card.power + select(0u,card.power/10u,matchesType) + card.performance*search.performance/100u;
}

// All one-slot changes in a round are independent. Preserve the original
// leader/seat/card order so a tie is resolved exactly as in separate passes.
@compute @workgroup_size(64)
fn searchSwaps(@builtin(global_invocation_id) invocation: vec3u) {
  let index = invocation.x;
  if (index >= search.count) { return; }
  var power = 0u;
  var members: array<u32,5>;
  for (var seat = 0u; seat < 5u; seat++) {
    let card = cards[slots[index*5u+seat]];
    for (var j = 0u; j < seat; j++) {
      if (members[j] == card.member) {
        winners[index] = Candidate(0xffffffffu, 0u);
        return;
      }
    }
    members[seat] = card.member;
    power += card.power;
  }
  winners[index] = Candidate(index, power);
}

@compute @workgroup_size(64)
fn searchTeams(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let batch = group.x + group.y * 1024u;
  let index = batch * 64u + lane;
  var result = Candidate(0xffffffffu, 0u);
  if (index < search.count) {
    var code = index;
    var members: array<u32,5>;
    var valid = true;
    var power = 0u;
    for (var i = 0u; i < 5u; i++) {
      let width = slots[i];
      let card = slotCard(i,code%width);
      code /= width;
      for (var j = 0u; j < i; j++) { valid = valid && members[j] != card.member; }
      members[i] = card.member;
      power += contribution(card);
    }
    if (valid) { result = Candidate(index, power); }
  }
  if (search.retainAll != 0u) {
    if (index < search.count) { winners[index] = result; }
    return;
  }
  candidates[lane] = result;
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride /= 2u) {
    if (lane < stride && better(candidates[lane+stride],candidates[lane])) {
      candidates[lane] = candidates[lane+stride];
    }
    workgroupBarrier();
  }
  if (lane == 0u && batch * 64u < search.count) { winners[batch] = candidates[0]; }
}

// The least-significant slot forms contiguous ranges within the original
// reduction batch. Evaluate those ranges against cards already sorted by
// exact contribution, without scoring every permutation in the range.
@compute @workgroup_size(64)
fn reduceTeamRanges(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let batch = (group.x + group.y*1024u)*64u+lane;
  let batchCount = (search.count-1u)/64u+1u;
  if (batch >= batchCount) { return; }
  let end = min(64u,search.count-batch*64u)+batch*64u;
  let width = slots[0u];
  let ranked = arrayLength(&slots)-width;
  var start = batch*64u;
  var result = Candidate(0xffffffffu,0u);
  for (; start < end;) {
    let offset = start%width;
    let size = min(width-offset,end-start);
    var code = start/width;
    let b = slotCard(1u,code%slots[1u]);
    code /= slots[1u];
    let c = slotCard(2u,code%slots[2u]);
    code /= slots[2u];
    let d = slotCard(3u,code%slots[3u]);
    code /= slots[3u];
    let e = slotCard(4u,code);
    if (b.member != c.member && b.member != d.member && b.member != e.member &&
        c.member != d.member && c.member != e.member && d.member != e.member) {
      for (var n = 0u; n < width; n++) {
        let position = slots[ranked+n];
        if (position < offset || position-offset >= size) { continue; }
        let a = slotCard(0u,position);
        if (a.member == b.member || a.member == c.member || a.member == d.member || a.member == e.member) { continue; }
        let value = Candidate(start-offset+position,contribution(a)+contribution(b)+
          contribution(c)+contribution(d)+contribution(e));
        if (better(value,result)) { result = value; }
        break;
      }
    }
    start += size;
  }
  winners[batch] = result;
}
`;

// One GPU lane per complete Board move. Positive finite f32 score bits sort
// in the same order as the scores. The CPU rescoring stage resolves ties.
const boardShader=`
struct Options { count: u32, materials: u32, unlimited: u32, reserved: u32 }
@group(0) @binding(0) var<storage,read> moves: array<u32>;
@group(0) @binding(1) var<storage,read> available: array<u32>;
@group(0) @binding(2) var<uniform> options: Options;
@group(0) @binding(3) var<storage,read_write> legal: array<u32>;

@compute @workgroup_size(64)
fn checkBoards(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  if (index >= options.count) { return; }
  let offset = index*(5u+options.materials);
  var valid = moves[offset] <= moves[offset+1u] && moves[offset+2u] <= available[0] &&
    moves[offset+3u] <= available[1];
  if (options.unlimited == 0u) {
    for (var material = 0u; material < options.materials; material++) {
      valid = valid && moves[offset+4u+material] <= available[2u+material];
    }
  }
  legal[index] = select(0u,moves[offset+4u+options.materials],valid);
}
`;

export const uint=value=>Number.isInteger(value)&&value>=0&&value<=0xffffffff;

const tradeShader=`
struct Size { count: u32, materials: u32, unlimited: u32, padding: u32 }
@group(0) @binding(0) var<storage,read> trades: array<u32>;
@group(0) @binding(1) var<storage,read> stock: array<u32>;
@group(0) @binding(2) var<uniform> size: Size;
@group(0) @binding(3) var<storage,read_write> winners: array<u32>;
@compute @workgroup_size(64)
fn checkTrades(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= size.count) { return; }
  let base = i * (4u + 2u * size.materials);
  var legal = trades[base] <= trades[base+1u] && trades[base+2u] <= stock[0];
  if (size.unlimited == 0u) {
    for (var m = 0u; m < size.materials; m++) {
      let debit = trades[base+4u+m];
      let credit = trades[base+4u+size.materials+m];
      legal = legal && debit-min(debit,credit) <= stock[m+1u];
    }
  }
  winners[i] = select(0u,trades[base+3u],legal);
}
`;

// Rectangular maximum-weight assignment. Each socket has a dummy column
// available so a zero-value placement can stay empty. Large matrices that
// exceed portable workgroup storage use the serial GPU implementation.
const connectShader=(rows,columns)=>`
struct Size { rows: u32, cards: u32, columns: u32, padding: u32 }
@group(0) @binding(0) var<storage,read> weights: array<i32>;
@group(0) @binding(1) var<storage,read> reserved: array<u32>;
@group(0) @binding(2) var<uniform> size: Size;
@group(0) @binding(3) var<storage,read_write> result: array<u32>;
@compute @workgroup_size(1)
fn matchConnects() {
  var rowPrice: array<i32, ${rows+1}>;
  var colPrice: array<i32, ${columns+1}>;
  var claim: array<u32, ${columns+1}>;
  var previous: array<u32, ${columns+1}>;
  var distance: array<i32, ${columns+1}>;
  var used: array<bool, ${columns+1}>;
  for (var row = 1u; row <= size.rows; row++) {
    result[row-1u] = 0u;
    claim[0] = row;
    var column = 0u;
    for (var j = 0u; j <= size.columns; j++) {
      distance[j] = 0x3fffffff;
      used[j] = false;
    }
    loop {
      used[column] = true;
      let owner = claim[column];
      var delta = 0x3fffffff;
      var next = 0u;
      for (var j = 1u; j <= size.columns; j++) {
        if (used[j]) { continue; }
        var weight = 0;
        if (j <= size.cards && reserved[j-1u] == 0u) {
          weight = weights[(owner-1u)*size.cards+j-1u];
        }
        let reduced = -weight-rowPrice[owner]-colPrice[j];
        if (reduced < distance[j]) {
          distance[j] = reduced;
          previous[j] = column;
        }
        if (distance[j] < delta) {
          delta = distance[j];
          next = j;
        }
      }
      for (var j = 0u; j <= size.columns; j++) {
        if (used[j]) {
          rowPrice[claim[j]] += delta;
          colPrice[j] -= delta;
        } else {
          distance[j] -= delta;
        }
      }
      column = next;
      if (claim[column] == 0u) { break; }
    }
    loop {
      let prior = previous[column];
      claim[column] = claim[prior];
      column = prior;
      if (column == 0u) { break; }
    }
  }
  for (var j = 1u; j <= size.cards; j++) {
    let row = claim[j];
    if (row != 0u && reserved[j-1u] == 0u && weights[(row-1u)*size.cards+j-1u] > 0) {
      result[row-1u] = j;
    }
  }
}
`;

// Search all columns of a Hungarian augmenting path in parallel. Carry
// reduced distances relative to the running price, then update duals
// once per path. Equal distances must still pick the lowest column.
const parallelConnectShader=(rows,columns)=>`
struct Size { rows: u32, cards: u32, columns: u32, padding: u32 }
@group(0) @binding(0) var<storage,read> weights: array<i32>;
@group(0) @binding(1) var<storage,read> reserved: array<u32>;
@group(0) @binding(2) var<uniform> size: Size;
@group(0) @binding(3) var<storage,read_write> result: array<u32>;
var<workgroup> rowPrice: array<i32, ${rows+1}>;
var<workgroup> colPrice: array<i32, ${columns+1}>;
var<workgroup> claim: array<u32, ${columns+1}>;
var<workgroup> previous: array<u32, ${columns+1}>;
var<workgroup> distance: array<i32, ${columns+1}>;
var<workgroup> entered: array<i32, ${columns+1}>;
var<workgroup> winners: array<vec2i, 32>;
var<workgroup> pivot: vec3i;
const INF = 0x3fffffff;
@compute @workgroup_size(32)
fn matchConnects(@builtin(local_invocation_index) lane: u32) {
  for (var row = 1u; row <= size.rows; row++) {
    if (lane == 0u) {
      claim[0] = row;
      entered[0] = 0;
    }
    for (var j = lane+1u; j <= size.columns; j+=32u) {
      distance[j] = INF;
      entered[j] = INF;
    }
    workgroupBarrier();
    var column = 0u;
    var owner = row;
    var price = 0;
    loop {
      let offset = price - rowPrice[owner];
      var best = vec2i(INF, INF);
      for (var j = lane+1u; j <= size.columns; j+=32u) {
        if (entered[j] != INF) { continue; }
        var weight = 0;
        if (j <= size.cards && reserved[j-1u] == 0u) {
          weight = weights[(owner-1u)*size.cards+j-1u];
        }
        let reduced = offset - weight - colPrice[j];
        if (reduced < distance[j]) {
          distance[j] = reduced;
          previous[j] = column;
        }
        if (distance[j] < best.x) { best = vec2i(distance[j], i32(j)); }
      }
      winners[lane] = best;
      workgroupBarrier();
      for (var step = 16u; step > 0u; step >>= 1u) {
        if (lane < step) {
          let other = winners[lane+step];
          if (other.x < best.x || (other.x == best.x && other.y < best.y)) {
            best = other;
            winners[lane] = best;
          }
        }
        workgroupBarrier();
      }
      if (lane == 0u) {
        pivot = vec3i(best, i32(claim[best.y]));
        if (pivot.z != 0) { entered[best.y] = best.x; }
      }
      let next = workgroupUniformLoad(&pivot);
      price = next.x;
      column = u32(next.y);
      owner = u32(next.z);
      if (owner == 0u) { break; }
    }
    for (var j = lane; j <= size.columns; j+=32u) {
      if (entered[j] == INF) { continue; }
      let delta = price - entered[j];
      rowPrice[claim[j]] += delta;
      colPrice[j] -= delta;
    }
    workgroupBarrier();
    if (lane == 0u) {
      loop {
        let prior = previous[column];
        claim[column] = claim[prior];
        column = prior;
        if (column == 0u) { break; }
      }
    }
    workgroupBarrier();
  }
  // Write every output once, including empty and reserved matches.
  for (var j = lane+1u; j <= size.columns; j+=32u) {
    let row = claim[j];
    if (row != 0u) {
      var card = 0u;
      if (j <= size.cards && reserved[j-1u] == 0u && weights[(row-1u)*size.cards+j-1u] > 0) { card = j; }
      result[row-1u] = card;
    }
  }
}
`;

export class OptimizerGpuError extends Error {
  constructor(message,cause){super(message,{cause});this.name='OptimizerGpuError';}
}

export async function createGpuDispatcher(gpu=globalThis.navigator?.gpu) {
  let device;
  try{
    const adapter=await gpu?.requestAdapter({powerPreference:'high-performance'});
    if(!adapter||adapter.info?.isFallbackAdapter)throw Error('Hardware adapter unavailable.');
    device=await adapter.requestDevice();
  }catch(cause){
    throw new OptimizerGpuError('WebGPU could not start on a hardware adapter. Try again or turn off Use GPU in Settings.',cause);
  }
  let lost=false;
  device.lost.then(()=>{lost=true;});
  const lostError=cause=>new OptimizerGpuError('The GPU stopped during the search. Try again or turn off Use GPU in Settings.',cause);
  const pipeline=async(code,entryPoint)=>{
    const module=device.createShaderModule({code});
    const {messages}=await module.getCompilationInfo();
    const errors=messages.filter(message=>message.type==='error');
    if(errors.length)throw Error(errors.map(error=>error.message).join('\n'));
    return device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint}});
  };
  const available=new Map();
  let cachedBytes=0;
  // Each independent worker owns a device. Keep the recurring trade and
  // readback buffers hot without retaining every historical dispatch size.
  const cacheLimit=16*1024*1024;

  async function dispatch(compute,inputs,words,groups){
    if(lost)throw lostError();
    if(!groups.every(size=>size<=device.limits.maxComputeWorkgroupsPerDimension)||
      [words,...inputs.map(data=>data.length)].some(size=>size*4>device.limits.maxStorageBufferBindingSize))
      throw Error('The GPU search batch exceeds the adapter limits.');
    const buffers=[];
    function buffer(words,usage){
      const size=Math.min(device.limits.maxBufferSize,2**Math.ceil(Math.log2(words*4)));
      const key=usage+':'+size;
      const free=available.get(key),reused=free?.pop();
      if(free?.length===0)available.delete(key);
      if(reused)cachedBytes-=reused.size;
      const next=reused??device.createBuffer({size,usage});
      buffers.push({next,key});
      return next;
    }
    let complete=false;
    try{
      const uploaded=inputs.map((data,index)=>{
        const usage=index===2?GPUBufferUsage.UNIFORM:GPUBufferUsage.STORAGE;
        const input=buffer(data.length,usage|GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(input,0,data instanceof Uint32Array?data:Uint32Array.from(data));
        return input;
      });
      const output=buffer(words,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC);
      const readback=buffer(words,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
      const bindGroup=device.createBindGroup({layout:compute.getBindGroupLayout(0),
        entries:[...uploaded,output].map((buffer,binding)=>({binding,resource:{buffer,
          size:(inputs[binding]?.length??words)*4}}))});
      const encoder=device.createCommandEncoder();
      // Each kernel writes every output word, including unassigned slots.
      const pass=encoder.beginComputePass();
      pass.setPipeline(compute);
      pass.setBindGroup(0,bindGroup);
      pass.dispatchWorkgroups(...groups);
      pass.end();
      encoder.copyBufferToBuffer(output,0,readback,0,words*4);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ,0,words*4);
      const result=new Uint32Array(readback.getMappedRange(0,words*4)).slice();
      readback.unmap();
      complete=true;
      return result;
    }catch(error){
      if(lost)throw lostError(error);
      throw error;
    }finally{
      for(const {next,key} of buffers){
        if(complete&&!lost&&cachedBytes+next.size<=cacheLimit){
          if(!available.has(key))available.set(key,[]);
          available.get(key).push(next);
          cachedBytes+=next.size;
        }else next.destroy();
      }
    }
  }
  return {pipeline,dispatch,close(){lost=true;available.clear();cachedBytes=0;device.destroy();}};
}

export async function createGpuSearchKernels(gpu,dispatcher) {
  const {pipeline,dispatch,close}=dispatcher??await createGpuDispatcher(gpu);
  let team,teamRanges,swaps,board,trade;
  const connectPipelines=new Map();
  const timings={teamDispatch:0,teamRead:0,teamPasses:0};
  async function checkBoardBatch(moves,available,{unlimited=false}={}){
    const width=available.length+3,count=moves.length/width;
    if(!count)return new Uint32Array();
    if(available.length<2||!available.every(uint)||!uint(count))
      throw Error('The Board search inputs exceed the GPU kernel range.');
    board??=pipeline(boardShader,'checkBoards');
    return dispatch(await board,[moves,available,[count,available.length-2,Number(unlimited),0]],
      count,[Math.ceil(count/workgroupSize)]);
  }
  return {
    timings,
    pipeline,dispatch,
    async searchSwaps(cards,orders){
      if(!orders.length)return {examined:0,teams:[]};
      const started=globalThis.performance.now();
      const packed=new Uint32Array(orders.length*5);
      for(const [i,order] of orders.entries()){
        if(order.length!==5||order.some(index=>!uint(index)||index>=cards.length))
          throw Error('Invalid GPU substitution.');
        packed.set(order,i*5);
      }
      swaps??=pipeline(teamShader,'searchSwaps');
      const result=await dispatch(await swaps,[cards.flat(),packed,[orders.length,0,0,0]],
        orders.length*2,[Math.ceil(orders.length/workgroupSize)]);
      timings.teamDispatch+=globalThis.performance.now()-started;
      timings.teamPasses++;
      const teams=[];
      for(let i=0;i<result.length;i+=2){
        if(result[i]!==0xffffffff)teams.push({order:orders[result[i]],power:result[i+1]});
      }
      return {examined:orders.length,teams};
    },
    async searchTeams(cards,slots,{attribute=0,performance=0,retainAll=false,deduplicate=false}={}){
      if(slots.length!==5)throw Error('GPU team search requires five slots.');
      if(slots.some(slot=>!slot.length))return {examined:0,teams:[]};
      if(!cards.every(card=>card.length===4&&card.every(uint)&&card[1]<=100000000)||
        !slots.every(slot=>slot.every(index=>uint(index)&&index<cards.length))||!uint(attribute)||
        !Number.isInteger(performance)||performance<0||performance>500)
        throw Error('The team search inputs exceed the GPU kernel range.');
      const count=slots.reduce((product,slot)=>product*slot.length,1);
      if(!uint(count))throw Error('The team search needs a smaller GPU batch.');
      const lookup=slots.map(slot=>slot.length);
      let offset=10;
      for(const slot of slots){lookup.push(offset);offset+=slot.length;}
      for(const slot of slots)for(const index of slot)lookup.push(index);
      const batches=Math.ceil(count/workgroupSize);
      // Only aggregate ranges when sums cannot wrap. This preserves the
      // original shader's unsigned arithmetic on unusual synthetic inputs.
      const contribution=([,power,type,perf])=>power+(attribute&&type===attribute?Math.floor(power/10):0)+
        Math.floor((Math.imul(perf,performance)>>>0)/100);
      const compact=!retainAll&&slots[0].length>=8&&cards.every(card=>contribution(card)<=0xffffffff/5);
      let compute,groups;
      if(compact){
        const ranked=slots[0].map((id,position)=>({position,value:contribution(cards[id])}))
          .sort((a,b)=>b.value-a.value||a.position-b.position);
        for(const {position} of ranked)lookup.push(position);
        teamRanges??=pipeline(teamShader,'reduceTeamRanges');
        compute=teamRanges;
        groups=Math.ceil(batches/workgroupSize);
      }else{
        team??=pipeline(teamShader,'searchTeams');
        compute=team;
        groups=batches;
      }
      let started=globalThis.performance.now();
      const result=await dispatch(await compute,[cards.flat(),lookup,[count,attribute,performance,Number(retainAll)]],
        (retainAll?count:batches)*2,[Math.min(1024,groups),Math.ceil(groups/1024)]);
      timings.teamDispatch+=globalThis.performance.now()-started;
      timings.teamPasses++;
      started=globalThis.performance.now();
      if(deduplicate&&!retainAll&&cards.length<=1024){
        // A valid shader winner always contains five distinct cards. Use
        // an exact set key for up to 53 distinct candidates across the five
        // slots, irrespective of catalog size or per-slot ordering. Sum the
        // powers of two since JS bitwise operators truncate to 32 bits.
        const groups=new Map(),bits=[];
        let width=0;
        const masks=slots.map(slot=>slot.map(id=>bits[id]??=2**(width++)));
        const compactKey=width<=53;
        const unpack=code=>{
          const order=new Array(5);
          for(let i=0;i<5;i++){
            order[i]=slots[i][code%slots[i].length];
            code=Math.floor(code/slots[i].length);
          }
          return order;
        };
        for(let i=0;i<result.length;i+=2){
          const code=result[i];
          if(code===0xffffffff)continue;
          let key=0;
          if(compactKey){
            let index=code;
            for(let j=0;j<5;j++){
              const slot=masks[j];
              key+=slot[index%slot.length];
              index=Math.floor(index/slot.length);
            }
          }else key=orderCode(unpack(code).sort((a,b)=>a-b),true);
          const existing=groups.get(key);
          if(existing)existing.lastCode=code;
          else groups.set(key,{firstCode:code,lastCode:code,power:result[i+1]});
        }
        const teams=[...groups.values()];
        for(const row of teams){
          row.order=unpack(row.firstCode);
          if(row.firstCode!==row.lastCode)row.lastOrder=unpack(row.lastCode);
        }
        timings.teamRead+=globalThis.performance.now()-started;
        return {examined:count,teams};
      }
      const teams=[];
      for(let index=0;index<result.length;index+=2){
        let code=result[index];
        if(code===0xffffffff)continue;
        const order=slots.map(slot=>{const id=slot[code%slot.length];code=Math.floor(code/slot.length);return id;});
        teams.push({order,power:result[index+1]});
      }
      timings.teamRead+=globalThis.performance.now()-started;
      return {examined:count,teams};
    },
    async checkBoards(moves,available,{unlimited=false}={}){
      if(!moves.length)return new Uint32Array();
      if(moves.some(move=>move.length!==available.length+3||!move.every(uint)))
        throw Error('The Board search inputs exceed the GPU kernel range.');
      return checkBoardBatch(Uint32Array.from(moves.flat()),available,{unlimited});
    },
    checkBoardBatch,
    async matchConnects(weights,reserved){
      const rows=weights.length,cards=reserved.length;
      if(!rows||!cards)return new Uint32Array(rows);
      const columns=rows+cards;
      if(!reserved.every(value=>value===0||value===1)||weights.some(row=>row.length!==cards||
        row.some(value=>!uint(value)||value>10000000)))throw Error('Connect assignment exceeds the GPU kernel range.');
      const capacity=n=>2**Math.ceil(Math.log2(n));
      const key=capacity(rows)+','+capacity(columns);
      const shader=columns<=512?parallelConnectShader:connectShader;
      if(!connectPipelines.has(key))connectPipelines.set(key,pipeline(shader(capacity(rows),capacity(columns)),'matchConnects'));
      return dispatch(await connectPipelines.get(key),[weights.flat(),reserved,[rows,cards,columns,0]],rows,[1]);
    },
    async checkTrades(trades,stock,{unlimited=false}={}){
      if(!trades.length)return new Uint32Array();
      const materials=stock.length-1;
      if(materials<0||!stock.every(uint)||trades.some(row=>row.length!==4+2*materials||!row.every(uint)))
        throw Error('The Board trade inputs exceed the GPU kernel range.');
      trade??=pipeline(tradeShader,'checkTrades');
      const compute=await trade;
      const result=new Uint32Array(trades.length);
      for(let offset=0;offset<trades.length;offset+=65536){
        const batch=trades.slice(offset,offset+65536);
        result.set(await dispatch(compute,[batch.flat(),stock,[batch.length,materials,Number(unlimited),0]],
          batch.length,[Math.ceil(batch.length/workgroupSize)]),offset);
      }
      return result;
    },
    close,
  };
}

function activeSkillLevel(skill,bloom){
  const levels=skill?.levels;
  return levels?.[skill.bloomUnlock&&bloom>=skill.bloomUnlock?levels.length-1:0];
}

const activeOutfit=outfit=>outfit?.effects?.some(({type})=>type==='LIVE_ACTIVE_SKILL_EFFECT_UP_PERMIL_UP');

function fitsOutfit(outfit,lineup){
  return (outfit.triggers??[]).every(trigger=>{
    const required=trigger.count??1;
    if(trigger.type==='DECK_CARD_ATTRIBUTE')return lineup.filter(card=>card.attribute===trigger.attr).length>=required;
    if(trigger.type==='DECK_CARD_CHARACTER_GROUPING')return lineup.filter(card=>
      card.groupingIds.includes(trigger.grouping)).length>=required;
    return true;
  });
}

// Five ten-bit indexes fit exactly in a JavaScript number. Larger catalogs
// use the full index sequence to avoid collisions.
const orderCode=(order,compact)=>compact?
  (((order[0]*1024+order[1])*1024+order[2])*1024+order[3])*1024+order[4]:order.join(',');

// A reward can change just one attribute pool. Cache reductions independently
// so all other pools can be merged without another dispatch or readback.
// The same card may have a different roster index on the next trial.
function sweepStore(settings,catalog){
  if(!settings)return null;
  if(settings.cache?.catalog!==catalog){
    settings.cache={catalog,index:new Map(catalog.map((card,i)=>[card.id,i])),
      selected:new Map(),charts:new Map(),entries:new Map(),size:0,maxRows:settings.maxRows};
  }
  return settings.cache;
}

async function statSweep(kernels,key,roster,features,slots,metric){
  const {cache}=roster;
  const hit=cache.entries.get(key);
  if(hit){
    cache.entries.delete(key);
    cache.entries.set(key,hit);
    return hit;
  }
  const result=await kernels.searchTeams(features,slots,metric);
  const cardId=i=>roster.cards[i].id;
  const catalogIndex=i=>roster.indexes[i];
  // Five 10-bit catalog positions fit exactly in one JS number. Only
  // expand winning orders, remapping them to this trial's roster indexes.
  const encode=order=>roster.compact?orderCode(order.map(catalogIndex),true):order.map(cardId);
  // Preserve all compositions, including the first occurrence of a weak
  // entry. It still determines insertion order if a later sweep improves it.
  const teams=result.teams.map(row=>{
    const indexes=row.order.map(catalogIndex);
    const order=roster.compact?orderCode(indexes,true):row.order.map(cardId);
    const key=orderCode(indexes.sort((a,b)=>a-b),roster.compact);
    return {order,lastOrder:row.lastOrder&&encode(row.lastOrder),power:row.power,key};
  });
  const reduced={examined:result.examined,teams};
  if(teams.length<=16000&&!cache.entries.has(key)){
    cache.entries.set(key,reduced);
    cache.size+=teams.length;
    while(cache.size>cache.maxRows||cache.entries.size>64){
      const oldest=cache.entries.keys().next().value;
      cache.size-=cache.entries.get(oldest).teams.length;
      cache.entries.delete(oldest);
    }
  }
  return reduced;
}

export async function shortlistGpuTeams(kernels,data,payload,context,score,{limit=24,width=16,boardScores=[],rounds=3,activeProjection=true,statProposals=true,unitValue,unitChallengers=false,report}={}){
  const timing={sweep:0,initialScore:0,swapScore:0,activeScore:0};
  let started=performance.now();
  const {account,options}=payload;
  const cards=data.cards.filter(card=>account.owned[card.id]?.owned&&isTeamCardEligible(card,options));
  const members=new Map(),attributes=new Map();
  const index=(map,value)=>{
    if(value==null)return 0;
    if(!map.has(value))map.set(value,map.size+1);
    return map.get(value);
  };
  const byId=new Map(cards.map((card,i)=>[card.id,i]));
  const stats=cards.map(card=>{
    const stat=context.stats.get(card.id);
    const power=stat.performance+stat.technique+stat.sense;
    return [index(members,card.characterId),power,index(attributes,card.attribute),stat.performance];
  });
  const skillWeights=cards.map(card=>{
    const bloom=account.owned[card.id].bloom;
    const active=activeSkillLevel(card.active,bloom),special=activeSkillLevel(card.special,bloom);
    const potential=active?.cooldown>0?
      Math.max(active.scoreUp,active.upScoreUp??0)*active.prob*active.duration/active.cooldown:0;
    const passive=activeSkillLevel(card.passive,bloom);
    const chance=[passive,...passive?.additionalEffects??[]].reduce((sum,effect)=>
      sum+(effect?.stat==='activeChance'?effect.value*(effect.targetCount??5):0),0);
    const support=Math.max(special?.scoreUp??0,special?.upScoreUp??0);
    return Math.round(potential*5+support*(special?.duration??0)*2+((special?.actRateUp??0)+chance)*25);
  });
  const locked=(options.focusCardIds??[]).map(id=>byId.get(id));
  if(locked.length>5||locked.some(id=>id==null)||new Set(locked.map(id=>stats[id][0])).size!==locked.length)
    return {examined:0,teams:[]};
  const eligibleOutfits=eligibleGpuOutfits(data,payload);
  if(!eligibleOutfits.length)return {examined:0,teams:[]};
  const broadOutfits=!options.leaderChar&&eligibleOutfits.length>12;
  // The integer screen already caches exact results. Its callers only
  // need the winner per lineup and per outfit, never every losing pairing.
  const unitOnly=unitValue&&options.scoringMode!=='chart'&&!options.lbCharts?.length&&!boardScores.length;
  const integerScore=unitOnly&&unitValue;
  const scored=new Map(),currentScored=integerScore?scored:new Map(),orders=new Map();
  const evaluated=new Map(),bestByOutfit=new Map(),activeOrders=new Map();
  const compact=cards.length<=1024;
  const composition=order=>orderCode(order.slice().sort((a,b)=>a-b),compact);
  const compare=(a,b)=>b.potential-a.potential||b.potentialTieScore-a.potentialTieScore||
    b.potentialOtherScore-a.potentialOtherScore||compareObjectives(a,b);
  function screenOutfits(){
    if(!broadOutfits)return eligibleOutfits;
    const fixed=new Set(locked.map(index=>cards[index].characterId));
    const base=locked.map(index=>cards[index]);
    const powers=new Map(cards.map((card,index)=>[card.id,stats[index][1]+skillWeights[index]]));
    if(options.challengeStage){
      const featured=new Set(options.challengeStage.bonusCharacterIds);
      const teamPower=stats.map(row=>row[1]).sort((a,b)=>b-a).slice(0,5).reduce((sum,n)=>sum+n,0);
      for(const card of cards)if(featured.has(card.characterId))
        powers.set(card.id,powers.get(card.id)+teamPower*options.challengeStage.bonusPermil/1000);
    }
    const candidates=cards.filter(card=>!fixed.has(card.characterId));
    const rankedPools=new Map();
    const match=(row,card)=>row.type==='DECK_CARD_ATTRIBUTE'?card.attribute===row.attr:
      row.type==='DECK_CARD_CHARACTER_GROUPING'?card.groupingIds.includes(row.grouping):true;
    function build(outfit,weighted){
      if(options.leaderNoOverlap&&fixed.has(outfit.characterId))return null;
      // Many outfits have the same stat weights. Triggers and leader
      // exclusion only affect selection from the stable ranking.
      const weights=weighted?outfit.effects.filter(effect=>outfitStatFields[effect.type]):[];
      const key=JSON.stringify(weights.map(({type,permil})=>[type,permil]));
      let pool=rankedPools.get(key);
      if(!pool){
        pool=candidates.map(card=>{
          const stats=context.stats.get(card.id);
          const bonus=weights.reduce((sum,effect)=>sum+stats[outfitStatFields[effect.type]]*effect.permil/1000,0);
          return {card,points:powers.get(card.id)+bonus};
        }).sort((a,b)=>b.points-a.points);
        rankedPools.set(key,pool);
      }
      const lineup=base.slice(),used=new Set(fixed);
      if(options.leaderNoOverlap)used.add(outfit.characterId);
      const take=choice=>{
        lineup.push(choice.card);
        used.add(choice.card.characterId);
      };
      for(const trigger of outfit.triggers??[]){
        const required=trigger.count??1;
        while(lineup.length<5&&lineup.filter(card=>match(trigger,card)).length<required){
          const choice=pool.find(({card})=>!used.has(card.characterId)&&match(trigger,card));
          if(!choice)break;
          take(choice);
        }
      }
      for(const choice of pool){
        if(lineup.length===5)break;
        if(!used.has(choice.card.characterId))take(choice);
      }
      return lineup.length===5&&(!weighted||fitsOutfit(outfit,lineup))?lineup:null;
    }
    const screened=[];
    for(const entry of eligibleOutfits){
      const [id,outfit]=entry;
      const lineups=[build(outfit,false),build(outfit,true)].filter(Boolean);
      const trials=new Map();
      let best;
      for(const lineup of lineups){
        for(const order of [lineup,lineup.slice().reverse()]){
          const key=order.map(card=>card.id).join(',');
          if(trials.has(key))continue;
          const row=projectedScore(order,id,outfit.characterId);
          trials.set(key,{order,row});
          if(!best||compare(row,best)<0)best=row;
        }
      }
      if(Number.isFinite(best?.potential))screened.push({entry,best,trials});
    }
    screened.sort((a,b)=>compare(a.best,b.best));
    const diverse=new Map();
    for(const row of screened){
      const [,outfit]=row.entry;
      const skill=outfit.effects.map(effect=>effect.type).sort().join('|');
      if(!diverse.has(skill)&&row.best.potential>=screened[0].best.potential*.9)diverse.set(skill,row);
    }
    const selected=[...new Set([...screened.slice(0,8),...diverse.values()])].slice(0,12);
    // These orders have already been fully scored. Seed only the selected
    // outfits, even when their winning order is outside the power sweep.
    for(const {entry:[id,outfit],trials} of selected){
      for(const {order,row} of trials.values()){
        const key=composition(order.map(card=>byId.get(card.id)));
        record(key,evaluate(order,id,outfit.characterId,row));
      }
    }
    return selected.map(({entry})=>entry);
  }
  const outfits=screenOutfits();
  if(!outfits.length)return {examined:0,teams:[]};
  const merged=activeProjection&&options.lbCharts?.length>0;
  const activeContext=merged?projectedActiveBoards(data,payload,context,cards):null;
  timing.activeScore+=performance.now()-started;
  started=performance.now();
  const activeCharts=activeContext?options.lbCharts.map(({songId,difficulty})=>{
    const song=data.songs.find(row=>row.id===songId);
    return withReferenceChart(activeContext,song,song.difficulties.find(row=>row.type===difficulty));
  }):[];
  const activeMetric=options.sortBy==='max'?'maxScore':'score';
  const activeOther=options.sortBy==='max'?'score':'maxScore';
  const supportByCard=activeContext?new Map(cards.map(card=>[card.id,activeSkillLevel(card.special,account.owned[card.id].bloom)])):null;
  const compareActive=(a,b)=>b.activePotential-a.activePotential||b.activeTieScore-a.activeTieScore||
    b.activeOtherScore-a.activeOtherScore||compare(a,b);
  const compareGrowth=(a,b)=>(b.activePotential-0.65*b.value)-(a.activePotential-0.65*a.value)||compareActive(a,b);
  const compareSynergy=(a,b)=>b.activeSynergy-a.activeSynergy||compareActive(a,b);
  const supportStrength=(lineup,card)=>{
    const support=supportByCard.get(card.id);
    if(!support?.actRateUp)return 0;
    const gate=support.actRateUpType==='ATTRIBUTE'?lineup.filter(other=>other.attribute===support.actRateUpAttr).length:
      support.actRateUpType==='GROUPING'?lineup.filter(other=>other.groupingIds.includes(support.actRateUpGrouping)).length:Infinity;
    return gate>=(support.actRateUpThreshold??0)?support.actRateUp*support.duration:0;
  };
  function projectedScore(lineup,outfitId,leader){
    const row=score(lineup,outfitId,leader);
    // Keep both tiebreaks from the same layout as the winning estimate.
    // Never replace the real current-Board result with a forecast.
    let best=row;
    for(const estimate of boardScores){
      const forecast=estimate(lineup,outfitId,leader);
      if(compareObjectives(forecast,best)<0)best=forecast;
    }
    return {...row,potential:best.value,potentialTieScore:best.tieScore??best.tie??best.score??0,
      potentialOtherScore:best.otherScore??0};
  }
  function evaluate(lineup,outfitId,leader,precomputed,code){
    // Each outfit reranks the same ordered swaps. Index those trials once
    // per outfit, preserving their original order on tied chart scores.
    let trials;
    if(!unitOnly){
      trials=evaluated.get(outfitId);
      if(!trials)evaluated.set(outfitId,trials=new Map());
      code??=orderCode(lineup.map(card=>byId.get(card.id)),compact);
      const hit=trials.get(code);
      if(hit)return hit;
    }
    const result=precomputed??projectedScore(lineup,outfitId,leader);
    if(trials)trials.set(code,result);
    const best=bestByOutfit.get(outfitId);
    if((!best||compare(result,best)<0)&&fitsOutfit(data.costumes[outfitId],lineup))bestByOutfit.set(outfitId,result);
    return result;
  }
  function evaluateActive(key,lineup,outfitId,leader,team){
    if(!activeCharts.length)return;
    if(team.activePotential===undefined){
      const scores=activeCharts.map(chart=>evaluateReferenceTeam(chart,lineup,outfitId,leader))
        .sort((a,b)=>compareSongResults(a,b,options)).slice(0,3);
      team.activePotential=scores.reduce((sum,row)=>sum+ratingFor(row[activeMetric]),0);
      team.activeTieScore=scores.reduce((sum,row)=>sum+Math.round(row[activeMetric]),0);
      team.activeOtherScore=scores.reduce((sum,row)=>sum+Math.round(row[activeOther]),0);
      team.activeSynergy=lineup.reduce((sum,card)=>sum+supportStrength(lineup,card),0);
    }
    if(!activeOrders.has(key)||compareActive(team,activeOrders.get(key))<0)activeOrders.set(key,team);
  }
  function record(key,team){
    if(!scored.has(key)||compare(team,scored.get(key))<0)scored.set(key,team);
    if(!integerScore&&(!currentScored.has(key)||compareObjectives(team,currentScored.get(key))<0))currentScored.set(key,team);
  }
  function scoreOutfits(order,code=orderCode(order,compact)){
    const lineup=order.map(i=>cards[i]),key=composition(order);
    let winner=scored.get(key),ids;
    for(const [outfitId,outfit] of outfits){
      const leaderChar=outfit.characterId;
      if(options.leaderNoOverlap&&lineup.some(card=>card.characterId===leaderChar))continue;
      if(!integerScore){
        record(key,evaluate(lineup,outfitId,leaderChar,undefined,code));
        continue;
      }
      // With a single integer objective both rankings are identical. Check
      // every pairing but allocate rows only for winners. Strict comparisons
      // retain the original first outfit and slot order on a tie.
      const value=integerScore(lineup,outfitId,leaderChar);
      const best=bestByOutfit.get(outfitId);
      const winsOutfit=(!best||value>best.value)&&fitsOutfit(outfit,lineup);
      const winsOrder=!winner||value>winner.value;
      if(!winsOutfit&&!winsOrder)continue;
      ids??=lineup.map(card=>card.id);
      const row={order:ids,outfitId,leaderChar,value,score:0,potential:value,potentialTieScore:0,potentialOtherScore:0};
      if(winsOutfit)bestByOutfit.set(outfitId,row);
      if(winsOrder)winner=row;
    }
    if(integerScore&&winner)scored.set(key,winner);
  }
  let examined=0;
  const lenses=[[0,0,0],...[...attributes.values()].map(value=>[value,0,0]),[0,150,0],
    ...[...attributes.values()].map(value=>[value,150,0])];
  for(const [,outfit] of outfits){
    for(const trigger of outfit.triggers??[]){
      if(trigger.type!=='DECK_CARD_ATTRIBUTE'||!attributes.has(trigger.attr)||trigger.count>5)continue;
      const type=attributes.get(trigger.attr);
      const performance=Math.max(0,...outfit.effects.filter(effect=>effect.type==='PERFORMANCE_UP_PERMIL_UP')
        .map(effect=>Math.min(500,Math.round(effect.permil/10))));
      if(!lenses.some(([a,p,n])=>a===type&&p===performance&&n===trigger.count))
        lenses.push([type,performance,trigger.count]);
    }
  }
  const outfitOrders=new Map();
  const sweeps=lenses.map(([attribute,performance,required])=>{
    const preferred=stats.map((row,id)=>({id,value:(row[1]+row[3]*performance/100)*(attribute&&row[2]===attribute?1.45:1)}))
      .sort((a,b)=>b.value-a.value).map(({id})=>id);
    const pool=preferred.filter(id=>!locked.some(fixed=>stats[id][0]===stats[fixed][0]));
    const requiredPool=required?pool.filter(id=>stats[id][2]===attribute):pool;
    const needed=Math.max(0,required-locked.filter(id=>stats[id][2]===attribute).length);
    const slots=Array.from({length:5},(_,slot)=>locked[slot]==null?
      (slot-locked.length<needed?requiredPool:pool).slice(0,width):[locked[slot]]);
    return {attribute,performance,required,slots};
  });
  const statPools=statProposals&&rounds>0&&locked.length<5&&!payload.ratingScout?
    outfitStatPools(outfits,cards,stats,skillWeights,locked,context,Math.min(width,14)):null;
  // A new card outside a sweep, or a Bloom which still misses every
  // participating slot, cannot change its GPU reductions. Key by ordered
  // slot membership and actual kernel inputs, independent of roster indexes.
  const cache=sweepStore(kernels.teamSweeps,data.cards);
  const roster=cache&&{cards,cache,indexes:cards.map(card=>cache.index.get(card.id)),compact:data.cards.length<=1024};
  const sweepCache=cache?.selected;
  // Attribute ordinals also depend on roster order. The kernel sees only
  // whether the preferred attribute matches, never the ordinal itself.
  const slotKey=(slots,features,attribute,performance)=>JSON.stringify([performance,
    slots.map(slot=>slot.map(i=>[roster.indexes[i],features[i][1],
      !!attribute&&features[i][2]===attribute,features[i][3]]))]);
  if(sweepCache){
    for(const sweep of sweeps)sweep.key=slotKey(sweep.slots,stats,sweep.attribute,sweep.performance);
    if(statPools)for(const pool of statPools.values())pool.key=slotKey(pool.slots,pool.features,0,pool.weight);
  }
  // Attribute and raw power sweeps use only their own slot inputs. Another
  // leader's different Technique or Sense outfit must not evict their result.
  const sweepKey=sweepCache&&JSON.stringify([limit,sweeps.map(({key,required})=>[key,required])]);
  const reused=sweepCache&&sweepCache.get(sweepKey);
  for(const {attribute,performance,required,slots,key:poolKey} of reused?[]:sweeps){
    const metric={attribute,performance,deduplicate:true};
    const result=sweepCache?await statSweep(kernels,poolKey,roster,stats,slots,metric):await kernels.searchTeams(stats,slots,metric);
    examined+=result.examined;
    const candidates=required?new Map():null;
    for(const {order,power,lastOrder,key:cachedKey} of result.teams){
      const key=cachedKey??[...order].sort((a,b)=>a-b).join(',');
      const normalized=power/(performance?1.5:1);
      if(!orders.has(key)||normalized>orders.get(key).power)orders.set(key,{key,order,power:normalized});
      if(candidates)candidates.set(key,{key,order:lastOrder??order,power});
    }
    // The lens is unique. Its local cut is independent of later sweeps.
    if(candidates){
      const lens=attribute+':'+performance+':'+required;
      outfitOrders.set(lens,selection(lens,candidates));
    }
  }
  function selection(lens,candidates){
    const gated=lens.startsWith('attribute:')||lens.startsWith('group:')||lens.startsWith('stat:');
    const ordered=[...candidates.values()].sort((a,b)=>b.power-a.power);
    const keep=ordered.slice(0,gated?24:limit*4);
    if(lens.startsWith('group:')&&!merged){
      const pair=({order})=>order.slice(0,2).map(id=>stats[id][0]).sort((a,b)=>a-b).join('|');
      const seen=new Set(keep.map(pair));
      for(const entry of ordered){
        const key=pair(entry);
        if(seen.has(key))continue;
        keep.push(entry);seen.add(key);
        if(keep.length>=36)break;
      }
    }
    return keep;
  }
  const selectedOrders=new Map(reused?.orders);
  if(reused)examined+=reused.examined;
  else{
    for(const {key,order} of [...orders.values()].sort((a,b)=>b.power-a.power).slice(0,limit*12))
      selectedOrders.set(key,order);
    orders.clear();
    for(const winners of outfitOrders.values()){
      for(const {order,key} of winners)selectedOrders.set(key,order);
    }
    outfitOrders.clear();
    if(sweepCache){
      sweepCache.set(sweepKey,{examined,orders:[...selectedOrders]});
      if(sweepCache.size>24)sweepCache.delete(sweepCache.keys().next().value);
    }
  }
  // Each stat sweep has its own cut and cannot replace an order already
  // chosen by a power sweep. Keep just that cut across leader changes.
  const challengerOrders=new Map();
  if(statPools){
    for(const [key,{slots,features,weight,key:poolKey}] of statPools){
      const cacheKey=cache&&'stat:'+poolKey;
      let kept=cache?.charts.get(cacheKey);
      if(!kept){
        const metric={performance:weight,deduplicate:true};
        const sweep=sweepCache?await statSweep(kernels,poolKey,roster,features,slots,metric):await kernels.searchTeams(features,slots,metric);
        const choices=new Map();
        for(const {order,power,key:cachedKey} of sweep.teams){
          const id=cachedKey??order.slice().sort((a,b)=>a-b).join(',');
          choices.set(id,{key:id,order,power});
        }
        kept={examined:sweep.examined,orders:selection('stat:'+key,choices)};
        if(cache){
          cache.charts.set(cacheKey,kept);
          if(cache.charts.size>96)cache.charts.delete(cache.charts.keys().next().value);
        }
      }
      examined+=kept.examined;
      const orders=unitChallengers?challengerOrders:selectedOrders;
      for(const {order,key} of kept.orders)if(!selectedOrders.has(key)&&!orders.has(key))orders.set(key,order);
    }
  }
  if(options.scoringMode==='chart'){
    const weighted=stats.map((row,id)=>[row[0],row[1]+skillWeights[id],row[2],row[3]]);
    const pool=weighted.map((_,id)=>id).filter(id=>!locked.some(fixed=>stats[id][0]===stats[fixed][0]))
      .sort((a,b)=>weighted[b][1]-weighted[a][1]);
    const slots=Array.from({length:5},(_,slot)=>locked[slot]==null?pool.slice(0,width):[locked[slot]]);
    // The chart-only skill and partner pools never compete with other
    // pools before their local cut. Save just their retained orders, after
    // resolving first/last permutations and the generation-pair diversity rule.
    async function chartSweep(lens,slots,performance=0){
      const id=cache&&JSON.stringify([lens,limit,merged,slotKey(slots,weighted,0,performance)]);
      let kept=cache?.charts.get(id);
      if(!kept){
        const result=await kernels.searchTeams(weighted,slots,{deduplicate:true,performance});
        const compositions=new Map();
        for(const row of result.teams){
          const indexes=cache?row.order.map(i=>roster.indexes[i]):row.order.slice();
          const key=orderCode(indexes.sort((a,b)=>a-b),roster?.compact);
          const order=lens.startsWith('challenge:')?row.order:row.lastOrder??row.order;
          compositions.set(key,{key,order,power:row.power});
        }
        const orders=selection(lens,compositions).map(({key,order})=>
          [key,cache?order.map(i=>cards[i].id):order]);
        kept={examined:result.examined,orders};
        if(cache&&orders.length<=512){
          cache.charts.set(id,kept);
          if(cache.charts.size>96)cache.charts.delete(cache.charts.keys().next().value);
        }
      }
      examined+=kept.examined;
      for(const [key,order] of kept.orders)selectedOrders.set(key,order);
    }
    await chartSweep('skill',slots);
    // Retain strong proposals at each attainable bonus-member count. A
    // weaker individual card can make an entire Challenge Live lineup win.
    if(options.challengeStage){
      const featured=new Set(options.challengeStage.bonusCharacterIds);
      const bonusPool=pool.filter(i=>featured.has(cards[i].characterId));
      const available=new Set(bonusPool.map(i=>cards[i].characterId)).size;
      const open=5-locked.length;
      for(let count=1;count<=Math.min(open,available);count++){
        const slots=[...locked.map(i=>[i]),...Array.from({length:open},(_,i)=>
          (i<count?bonusPool:pool).slice(0,width))];
        await chartSweep('challenge:'+count,slots);
      }
    }
    if(boardScores.length||payload.boardOpt&&!payload.ratingScout){
      // Explore lineups without requiring each skill to look strong in
      // isolation. Attribute- and generation-gated skills need partners.
      const groups=new Map();
      const outfitPerformance=new Map();
      for(const [,outfit] of outfits){
        const performance=Math.max(0,...outfit.effects.filter(effect=>effect.type==='PERFORMANCE_UP_PERMIL_UP')
          .map(effect=>Math.min(500,Math.round(effect.permil/10))));
        for(const trigger of outfit.triggers??[]){
          const key=trigger.type==='DECK_CARD_ATTRIBUTE'?'attribute:'+trigger.attr:
            trigger.type==='DECK_CARD_CHARACTER_GROUPING'?'group:'+trigger.grouping:null;
          if(key)outfitPerformance.set(key,Math.max(performance,outfitPerformance.get(key)??0));
        }
      }
      for(const [i,card] of cards.entries()){
        for(const key of ['attribute:'+card.attribute,...card.groupingIds.map(id=>'group:'+id)]){
          if(!boardScores.length&&!outfitPerformance.has(key))continue;
          const ids=groups.get(key)??[];
          ids.push(i);
          groups.set(key,ids);
        }
      }
      for(const [key,ids] of groups){
        const performance=outfitPerformance.get(key)??0;
        const strength=id=>weighted[id][1]+weighted[id][3]*performance/100;
        const core=performance?pool.slice().sort((a,b)=>strength(b)-strength(a)).slice(0,16):pool.slice(0,12);
        const partners=ids.filter(id=>!locked.some(fixed=>stats[id][0]===stats[fixed][0]))
          .sort((a,b)=>strength(b)-strength(a)).slice(0,10);
        if(new Set(partners.map(id=>stats[id][0])).size<2||locked.length>3)continue;
        const slots=Array.from({length:5},(_,slot)=>locked[slot]===undefined?
          (slot-locked.length<2?partners:core):[locked[slot]]);
        await chartSweep(key,slots,performance);
      }
    }
  }
  timing.sweep+=performance.now()-started;
  report?.(.36);
  started=performance.now();
  // Only the stat proposals are reusable. Rerank them and expand swaps
  // against *every* eligible card, including the newly acquired one.
  function scoreSelected(selected){
    let order=selected;
    if(typeof selected==='number'){
      let code=selected;
      order=new Array(5);
      for(let i=4;i>=0;i--){
        order[i]=byId.get(data.cards[code%1024].id);
        code=Math.floor(code/1024);
      }
    }else if(sweepCache)order=selected.map(id=>byId.get(id));
    scoreOutfits(order);
  }
  for(const selected of selectedOrders.values())scoreSelected(selected);
  timing.initialScore+=performance.now()-started;
  report?.(.52);
  started=performance.now();
  // Expand the highest-scoring compositions across the full owned roster.
  // This admits lower-power cards whose skills trigger a stronger outfit.
  const expanded=new Set(),tested=new Set();
  // Preserve the entire current-Board walk before testing stat-based
  // challengers. Several leaders often differ by only one slot, so prioritize
  // genuinely distinct 5-card cores for this extra set of substitutions.
  const passes=rounds+Number(unitChallengers&&rounds>0&&locked.length<5);
  for(let round=0;round<passes;round++){
    const challenge=round===rounds;
    if(challenge)for(const selected of challengerOrders.values())scoreSelected(selected);
    const ranked=[...scored.values()].sort(compare);
    const leadingOutfits=new Set(ranked.slice(0,6).map(row=>row.outfitId));
    const untested=row=>!expanded.has(row.order.join(','));
    const specialist=payload.boardOpt&&!merged&&options.scoringMode==='chart'?
      [...bestByOutfit.values()].filter(row=>row.outfitId!==ranked[0]?.outfitId&&
        data.costumes[row.outfitId]?.triggers?.length&&row.value>=ranked[0].value*.9&&untested(row))
        .sort(compare)[0]:undefined;
    const leaders=[];
    for(const row of ranked){
      if(!untested(row))continue;
      if(challenge&&leaders.some(other=>row.order.filter(id=>other.order.includes(id)).length>=4))continue;
      leaders.push(row);
      if(leaders.length===(challenge?4:specialist?5:6))break;
    }
    if(specialist&&!leaders.includes(specialist))leaders.push(specialist);
    const swaps=[],candidates=[];
    for(const leader of leaders){
      expanded.add(leader.order.join(','));
      const order=leader.order.map(id=>byId.get(id));
      const outfit=data.costumes[leader.outfitId];
      for(const [slot,id] of order.entries()){
        if(locked.includes(id))continue;
        const occupied=new Set(order.filter((_,position)=>position!==slot).map(index=>stats[index][0]));
        const available=[];
        for(let index=0;index<stats.length;index++){
          if(occupied.has(stats[index][0])||options.leaderNoOverlap&&cards[index].characterId===outfit.characterId)continue;
          available.push(index);
        }
        if(kernels.searchSwaps){
          for(const card of available){
            const trial=order.slice();
            trial[slot]=card;
            // Different parent lineups can propose the same ordered swap.
            // Filter before transfer. Its GPU eligibility and all outfits
            // depend on this exact order, never the path used to reach it.
            const key=orderCode(trial,compact);
            if(tested.has(key))continue;
            tested.add(key);
            swaps.push(trial);
          }
        }else{
          const slots=order.map((index,position)=>slot===position?available:[index]);
          const result=await kernels.searchTeams(stats,slots,{retainAll:true});
          examined+=result.examined;
          for(const row of result.teams)candidates.push(row);
        }
      }
    }
    const result=swaps.length?await kernels.searchSwaps(stats,swaps):{teams:candidates,examined:0};
    examined+=result.examined;
    for(const {order} of result.teams){
      const orderKey=orderCode(order,compact);
      if(!kernels.searchSwaps){
        if(tested.has(orderKey))continue;
        tested.add(orderKey);
      }
      scoreOutfits(order,orderKey);
    }
    report?.(.52+.44*(round+1)/passes);
    // The full Board search independently revisits nearby lineups around
    // its finalists. Before then, widen only where the initial walk gave
    // weak coverage or changed which outfits could compete.
    if(round<rounds-1&&merged&&boardScores.length&&scored.size>=limit&&
      options.sortBy!=='max'&&options.lbCharts.length>=5&&leadingOutfits.size>0&&
      [...scored.values()].sort(compare).slice(0,6).every(row=>leadingOutfits.has(row.outfitId)))break;
  }
  timing.swapScore+=performance.now()-started;
  started=performance.now();
  const ranked=[...scored.values()];
  if(activeCharts.length){
    // Two replacements can activate a gated Special together even if the
    // individual replacements both lose in the normal one-card walk.
    const diversity=new Set();
    const providers=cards.filter(card=>supportByCard.get(card.id)?.actRateUp>0).map(card=>{
      const special=supportByCard.get(card.id);
      const chance=activeContext.board.get(card.characterId)?.activeChance??0;
      const current=context.board.get(card.characterId)?.activeChance??0;
      const i=byId.get(card.id);
      return {card,priority:stats[i][1]+skillWeights[i]+special.actRateUp*special.duration*16+(chance-current)*18};
    }).sort((a,b)=>b.priority-a.priority).filter(({card})=>{
      if(diversity.has(card.characterId))return false;
      diversity.add(card.characterId);
      return true;
    }).slice(0,20).map(({card})=>card);
    const keyFor=lineup=>composition(lineup.map(card=>byId.get(card.id)));
    const seeds=new Set(ranked.sort(compare).slice(0,3));
    const fromBoard=cards.filter(card=>supportByCard.get(card.id)?.actRateUp>0).map(card=>{
      const current=context.board.get(card.characterId),projected=activeContext.board.get(card.characterId);
      return {card,gain:(projected?.activeChance??0)-(current?.activeChance??0)};
    }).filter(({gain})=>gain>0).sort((a,b)=>b.gain-a.gain).slice(0,10);
    const boardGains=new Map(fromBoard.map(({card,gain})=>[card.id,gain]));
    const grounded=new Map();
    for(const seed of seeds){
      const base=seed.order.map(id=>cards[byId.get(id)]);
      const outfit=data.costumes[seed.outfitId];
      const seen=new Set();
      const submit=lineup=>{
        const key=keyFor(lineup);
        if(seen.has(key))return;
        seen.add(key);
        const row=evaluate(lineup,seed.outfitId,seed.leaderChar);
        evaluateActive(key,lineup,seed.outfitId,seed.leaderChar,row);
      };
      submit(base);
      const replacements=[...new Set([...providers,...fromBoard.map(({card})=>card)])];
      const eligible=lineup=>fitsOutfit(outfit,lineup);
      // A Special provider can lose with imported Boards and win with
      // the projected Blue branch. The ordinary swap search sees only the
      // former, and requiring a pair can discard the right existing partner.
      for(const [slot,incumbent] of base.entries()){
        if(locked.includes(byId.get(incumbent.id)))continue;
        const occupied=new Set(base.filter((_,index)=>index!==slot).map(card=>card.characterId));
        for(const card of replacements){
          if(card===incumbent||occupied.has(card.characterId)||
            options.leaderNoOverlap&&card.characterId===seed.leaderChar)continue;
          const lineup=base.slice();
          lineup[slot]=card;
          if(!eligible(lineup))continue;
          submit(lineup);
        }
      }
      for(let left=0;left<base.length;left++)for(let right=left+1;right<base.length;right++){
        if(locked.includes(byId.get(base[left].id))||locked.includes(byId.get(base[right].id)))continue;
        const keep=base.filter((_,slot)=>slot!==left&&slot!==right);
        const occupied=new Set(keep.map(card=>card.characterId));
        const available=replacements
          .filter(card=>!occupied.has(card.characterId)&&
          (!options.leaderNoOverlap||card.characterId!==seed.leaderChar));
        const shortlist=[];
        for(let first=0;first<available.length;first++)for(let second=first+1;second<available.length;second++){
          if(available[first].characterId===available[second].characterId)continue;
          const supports=[supportByCard.get(available[first].id),supportByCard.get(available[second].id)];
          const lineup=base.slice();
          lineup[left]=available[first];
          lineup[right]=available[second];
          if(!eligible(lineup))continue;
          const support=lineup.reduce((sum,card)=>sum+supportStrength(lineup,card),0);
          const strength=lineup.reduce((sum,card)=>{
            const i=byId.get(card.id);
            const projected=activeContext.board.get(card.characterId);
            return sum+stats[i][1]+skillWeights[i]+(projected?.activeChance??0)*15;
          },0);
          const kinds=supports.map(skill=>skill?.actRateUpType??'ALWAYS');
          const gain=(boardGains.get(available[first].id)??0)+(boardGains.get(available[second].id)??0);
          shortlist.push({lineup,strength,support,gain,kinds:kinds.sort().join('|')});
        }
        const composites=shortlist.sort((a,b)=>(b.strength-a.strength)+(b.support-a.support)*24);
        const bestByKind=new Map();
        for(const row of composites)if(!bestByKind.has(row.kinds))bestByKind.set(row.kinds,row);
        const boardPair=shortlist.filter(row=>row.gain>0).sort((a,b)=>
          (b.strength-a.strength)+(b.support-a.support)*24+(b.gain-a.gain)*70)[0];
        if(boardPair)grounded.set(keyFor(boardPair.lineup),boardPair.gain);
        for(const {lineup} of new Set([...composites.slice(0,3),...bestByKind.values(),...(boardPair?[boardPair]:[])])){
          submit(lineup);
          const reversed=lineup.slice();
          [reversed[left],reversed[right]]=[reversed[right],reversed[left]];
          const key=keyFor(reversed);
          const row=evaluate(reversed,seed.outfitId,seed.leaderChar);
          evaluateActive(key,reversed,seed.outfitId,seed.leaderChar,row);
        }
      }
    }
    for(const [key,gain] of grounded){
      const row=activeOrders.get(key);
      if(row)row.activeBoardGain=gain;
    }
  }
  ranked.sort(compare);
  const current=(integerScore?ranked:[...currentScored.values()].sort(compareObjectives)).slice(0,Math.ceil(limit/3));
  const teams=new Map();
  const lineupKey=row=>row.order.slice().sort().join(',');
  // A composition often qualifies through several passes. Keep its best
  // order regardless of which pass supplied it, including Active projections.
  const add=row=>{
    if(row.activePotential!==undefined&&(row.activePotential-row.potential||
      row.activeTieScore-row.potentialTieScore||row.activeOtherScore-row.potentialOtherScore)>0){
      row={...row,potential:row.activePotential,potentialTieScore:row.activeTieScore,potentialOtherScore:row.activeOtherScore};
    }
    const key=lineupKey(row)+'|'+row.outfitId;
    const previous=teams.get(key);
    if(!previous||compare(row,previous)<0)teams.set(key,row);
  };
  for(const row of [...ranked.slice(0,limit-current.length),...current]){
    add(row);
  }
  // Preserve outfit diversity even if one outfit wins most base-board
  // comparisons. A full Board rebuild can change which outfit leads.
  for(const best of bestByOutfit.values())add(best);
  if(payload.boardOpt&&!merged&&options.scoringMode==='chart'){
    for(const [outfit,best] of bestByOutfit){
      if(!data.costumes[outfit]?.triggers?.length||best.value<ranked[0]?.value*.9)continue;
      const distinct=new Set([lineupKey(best)]);
      for(const row of [...evaluated.get(outfit).values()].sort(compare)){
        const key=lineupKey(row);
        if(distinct.has(key)||!fitsOutfit(data.costumes[outfit],row.order.map(id=>cards[byId.get(id)])))continue;
        add(row);
        distinct.add(key);
        if(distinct.size===3)break;
      }
    }
  }
  const active=[...activeOrders.values()];
  for(const row of active.sort(compareActive).slice(0,8))add(row);
  const grounded=active.filter(row=>row.activeBoardGain).sort((a,b)=>
    (b.activeTieScore-a.activeTieScore)+(b.activeBoardGain-a.activeBoardGain)*900);
  for(const row of grounded.slice(0,4))add(row);
  for(const row of active.sort(compareGrowth).slice(0,6))add(row);
  for(const row of active.sort(compareSynergy).slice(0,6))add(row);
  for(const row of ranked){
    if(teams.size>=limit)break;
    add(row);
  }
  timing.activeScore+=performance.now()-started;
  return {examined,teams:[...teams.values()].sort(compare),timing};
}
