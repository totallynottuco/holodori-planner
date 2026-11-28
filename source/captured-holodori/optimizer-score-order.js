export const ratingFor = score => Math.ceil(score / 5000);
const resets = row => row?.plan?.resetCount ?? 0;

// Negative means the left result ranks first. Rating uses the game's raw
// threshold, then the two whole song scores that the player actually sees.
export function compareSongResults(a,b,options,aResets=resets(a),bResets=resets(b)){
  const byMax=options.sortBy==='max';
  const aAvg=a.reviewedScore?.average??a.score, bAvg=b.reviewedScore?.average??b.score;
  const aMax=a.reviewedScore?.maximum??a.maxScore, bMax=b.reviewedScore?.maximum??b.maxScore;
  const primaryA=byMax?aMax:aAvg,primaryB=byMax?bMax:bAvg;
  const otherA=byMax?aAvg:aMax,otherB=byMax?bAvg:bMax;
  if(options.ratingSearch)return ratingFor(primaryB)-ratingFor(primaryA)||
    Math.round(primaryB)-Math.round(primaryA)||Math.round(otherB)-Math.round(otherA)||aResets-bResets;
  return primaryB-primaryA||otherB-otherA||aResets-bResets;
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

export function compareObjectives(a,b,aResets=resets(a),bResets=resets(b)){
  return (b.value??b.score)-(a.value??a.score)||(b.tieScore??b.tie??b.score)-(a.tieScore??a.tie??a.score)||
    (b.otherScore??0)-(a.otherScore??0)||aResets-bResets;
}

export function compareBoardPlans(a,b,options){
  if(!a||!b)return Number(!a)-Number(!b);
  if(options.lbCharts?.length&&a.after.tieScore!=null&&b.after.tieScore!=null)
    return compareObjectives(a.after,b.after,a.resetCount,b.resetCount);
  return compareSongResults(a.after,b.after,options,a.resetCount,b.resetCount);
}
