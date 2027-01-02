// Mobile ranges decode per-note data in each participant. Bound this group
// separately from the lighter solver tasks, using only ports already open.
export function rangeHelperCount(available,deviceMemory) {
  const free=available??Infinity;
  if(free<4096||deviceMemory<=2)return 0;
  if(free<6144||deviceMemory<=4)return 1;
  return free<8192||!deviceMemory?2:3;
}

// Keep a complete chart range on each lane, never round or combine partial
// chart averages. The coordinator joins the helpers and also drains replies.
export async function mapRangeJobs(ports,items,run,report){
  let next=0,done=0,failure;
  const output=new Array(items.length);
  async function lane(port){
    try{
      while(next<items.length&&!failure){
        const index=next++;
        output[index]=await run(items[index],port);
        report?.(++done,items.length);
        if(!port&&ports.length&&next<items.length)await new Promise(resolve=>setTimeout(resolve,0));
      }
    }catch(error){failure??=error;}
  }
  // An early rejection must not leave replies outstanding on a port that
  // the whole-run coverage fallback may immediately reuse.
  const helpers=ports.slice(0,Math.max(0,items.length-1));
  await Promise.all([...helpers,null].map(lane));
  if(failure)throw failure;
  return output;
}
