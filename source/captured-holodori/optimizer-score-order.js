export const ratingFor = score => Math.ceil(score / 5000);

const resetOwners=plan=>plan.resetMembers??plan.changes?.reduce((n,c)=>n+Number(!!c.resets?.length),0)??1;
const resets=plan=>plan?.resetCount??plan?.changes?.reduce((n,c)=>n+(c.resets?.length??0),0)??0;
const edits=plan=>plan?.editCount??plan?.changes?.reduce((n,c)=>n+(c.buys?.length??0)+(c.connects?.length??0),0)??0;
const topologyPoints=new WeakMap();

function purchasePoints(plan,data){
  if(plan?.purchasePoints!=null)return plan.purchasePoints;
  if(!data?.boards)return 0;
  let total=0;
  for(const {owner,buys} of plan?.changes??[]){
    const nodes=data.boards[owner];
    if(!nodes||!buys?.length)continue;
    let points=topologyPoints.get(nodes);
    if(!points){
      points=new Map(nodes.map(node=>[node.id,node.pts]));
      topologyPoints.set(nodes,points);
    }
    for(const id of buys)total+=points.get(id)??0;
  }
  return total;
}

// Compare independent song plans without copying their layouts or charging
// for suggested songs outside the three that contribute to the rating.
export function boardCostSummary(plans,data){
  const bought={},owners=new Set();
  let resetCount=0,editCount=0,points=0;
  for(const plan of plans){
    if(!plan)continue;
    resetCount+=resets(plan);
    editCount+=edits(plan);
    points+=purchasePoints(plan,data);
    for(const change of plan.changes??[])if(change.resets?.length)owners.add(change.owner);
    for(const id in plan.bought)bought[id]=(bought[id]??0)+plan.bought[id];
  }
  return {resetCount,resetMembers:owners.size,editCount,bought,purchasePoints:points};
}

// Compare the actual purchase bill. Crediting refunds here would reward
// dismantling an expensive branch. ptsSpent includes pre-existing nodes.
export function compareEffort(a,b,options,data){
  if(a===b)return 0;
  const left=resets(a),right=resets(b);
  if(options?.preferFewerResetBoards&&left&&right){
    const owners=resetOwners(a)-resetOwners(b);
    if(owners)return owners;
  }
  if(left!==right)return left-right;
  if(a?.bought!==b?.bought){
    let hexas=0,other=0;
    for(const plan of [a,b]){
      const sign=plan===a?1:-1;
      for(const id in plan?.bought){
        const qty=plan.bought[id];
        if(!(qty>0))continue;
        if(data?.boardItems?.[id]?.kind==='hexa'||id.startsWith('item-skill_tree_')&&id.endsWith('-2')||/hexa$/i.test(id))hexas+=sign*qty;
        else other+=sign*qty;
      }
    }
    if(hexas||other)return hexas||other;
  }
  const count=edits(a)-edits(b);
  return count||purchasePoints(a,data)-purchasePoints(b,data);
}

// Explicit reset counts are used by score-only trials, including 0,0 when
// the caller still needs to compare a different pair of funded layouts.
function compareRowCost(a,b,aResets,bResets,options){
  if(aResets!==undefined||bResets!==undefined)
    return (aResets??resets(a.plan))-(bResets??resets(b.plan));
  return compareEffort(a.plan,b.plan,options);
}

// Negative means the left result ranks first. Rating uses the game's raw
// threshold, then the two whole song scores that the player actually sees.
export function compareSongResults(a,b,options,aResets,bResets){
  const byMax=options.sortBy==='max';
  const aAvg=a.reviewedScore?.average??a.score, bAvg=b.reviewedScore?.average??b.score;
  const aMax=a.reviewedScore?.maximum??a.maxScore, bMax=b.reviewedScore?.maximum??b.maxScore;
  const primaryA=byMax?aMax:aAvg,primaryB=byMax?bMax:bAvg;
  const otherA=byMax?aAvg:aMax,otherB=byMax?bAvg:bMax;
  const score=options.ratingSearch?ratingFor(primaryB)-ratingFor(primaryA)||
    Math.round(primaryB)-Math.round(primaryA)||Math.round(otherB)-Math.round(otherA):
    primaryB-primaryA||otherB-otherA;
  return score||compareRowCost(a,b,aResets,bResets,options);
}

// In a merged Rating search both score totals refer to the very same three
// contributing songs. A fourth chart cannot break a tie between those plans.
export function ratingTotals(charts){
  const top=charts.slice(0,3);
  return {rating:top.reduce((n,c)=>n+c.rating,0),tieScore:top.reduce((n,c)=>n+Math.round(c.score),0),
    otherScore:top.reduce((n,c)=>n+Math.round(c.otherScore??0),0)};
}

export function compareRatingTotals(a,b){
  return b.rating-a.rating||b.tieScore-a.tieScore||b.otherScore-a.otherScore;
}

export function compareObjectives(a,b,aResets,bResets){
  return (b.value??b.score)-(a.value??a.score)||(b.tieScore??b.tie??b.score)-(a.tieScore??a.tie??a.score)||
    (b.otherScore??0)-(a.otherScore??0)||compareRowCost(a,b,aResets,bResets);
}

export function compareBoardPlans(a,b,options,boardOpt=options){
  if(!a||!b)return Number(!a)-Number(!b);
  const score=options.lbCharts?.length&&a.after.tieScore!=null&&b.after.tieScore!=null?
    compareObjectives(a.after,b.after,0,0):compareSongResults(a.after,b.after,options,0,0);
  return score||compareEffort(a,b,boardOpt);
}
