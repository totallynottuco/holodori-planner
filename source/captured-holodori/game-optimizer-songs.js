import {decodeOptimizerChart,OPTIMIZER_CHART_DIFFICULTIES} from '../hololive/vendor/shared/optimizer-chart-pack';

const comboCurve = Array.from({length:11},(_,i)=>[i*100,i*10]);
const catalogPcNoteWeights = [1000,1000,1000,100,100,1000,1000];

const releaseTime = (resources, song) => resources?.previewSongStarts?.[song.id] ?? song.startTime ?? 0;

export function nextGameOptimizerSongRelease(resources, now = Date.now(), referenceSongs = []) {
  let next = Infinity;
  for (const time of Object.values(resources?.previewSongStarts??{})) {
    if (time > now && time < next) next = time;
  }
  // Either catalog can learn about a new song first. Use the same release
  // boundary here as in the overlay, including when the two dates differ.
  for (const song of referenceSongs) {
    const time = releaseTime(resources,song);
    if (Number.isSafeInteger(time) && time > now && time < next) next = time;
  }
  return next;
}

/** Project a verified chart into the coarse scoring representation used to rank proposals. */
function compactChart(pack, summary, song, pcDenominator, fallbackChart) {
  const mobile = decodeOptimizerChart(pack, summary.key, 'mobile');
  const pc = decodeOptimizerChart(pack, summary.key, 'pc');
  const {duration:seconds, difficultyLevel:level, total_notes:notes, eventTimesMicroseconds:times} = mobile;
  const weights = mobile.cumulativeEventWeightsPermil;
  const mobileTotal = weights.at(-1);
  const mobileCombo = mobile.cumulativeComboWeightedEventWeightsPermilSquared;
  const pcCombo = pc.cumulativeComboWeightedEventWeightsPermilSquared;
  const pcAwardedWeight = pc.cumulativeEventWeightsPermil.at(-1);
  const scoreMult = mobileCombo.at(-1)/(1000*mobileTotal);
  if (!Number.isFinite(scoreMult)) return null;
  let count = 0;
  const curve = [], pcCurve = [], countCurve = [];
  for (let second = 0; second <= Math.ceil(seconds); second++) {
    while (count < times.length && times[count] <= second*1_000_000) count++;
    curve.push(weights[count]/mobileTotal);
    pcCurve.push(pcCombo[count]/pcCombo.at(-1));
    countCurve.push(count);
  }
  return {type:summary.difficulty, level, notes, seconds, slots:mobile.special_points, curve, countCurve,
    coefficient:1+song.scoreCoefficientPermil*(level-5)/1000, scoreMult,
    ...(fallbackChart?{fallbackChart}:{gameOnly:true}),
    ...(pcDenominator?{scoreMultPc:pcCombo.at(-1)/(1000*(pcAwardedWeight+pcDenominator.inactiveHoldRelayCount*100)),pcCurve}:{})};
}

/** Reconcile released charts before either solver selects candidates. Preserve the
 * original curves separately for a whole-run fallback, including in worker shards. */
export function overlayGameOptimizerSongs(reference, resources, now = Date.now()) {
  if (!resources?.revision) return reference;
  const songs = new Map(reference.songs.filter(song=>releaseTime(resources,song)<=now).map(song=>[song.id,song]));
  const pcSupported = catalogPcNoteWeights.every((weight,index)=>resources.pack.pcNoteWeightsPermil.get(index+1)===weight);
  let changed = songs.size !== reference.songs.length;
  for (const row of resources.songs) {
    const song = resources.data.songs[row.id];
    const existing = songs.get(row.id);
    // Existing songs can keep their catalog date. Game-only rows need a verified release date.
    const startTime = existing ? releaseTime(resources,existing) : resources.previewSongStarts?.[row.id];
    if (!song || !Number.isSafeInteger(startTime) || startTime > now) continue;
    const group = resources.data.comboGroups[song.comboGroupId];
    if (group?.length !== comboCurve.length || !group.every(({comboCountFrom,scoreUpPermil},index)=>
      comboCountFrom===comboCurve[index][0]&&scoreUpPermil===comboCurve[index][1])) continue;
    const current = new Map(existing?.difficulties.filter(chart=>chart.seconds>0).map(chart=>[chart.type,chart]));
    const additions = [];
    const chartCoefficients=new Map();
    for(const summary of row.charts){
      const entry=resources.denominators.get(summary.key);
      if(!entry)continue;
      const prior=current.get(summary.difficulty);
      // Replace the entire projection, not just the fields checked for coverage.
      if(!prior||prior.level!==summary.difficultyLevel||prior.notes!==summary.totalNotes){
        const fallback=prior?.gameOnly?undefined:prior?.fallbackChart??prior;
        const projected=compactChart(resources.pack,summary,song,pcSupported?entry:null,fallback);
        if(projected)additions.push(projected);
      }
      if(entry.chartScoreCoefficientPermyriad!=null)
        chartCoefficients.set(summary.difficulty,{level:summary.difficultyLevel,notes:summary.totalNotes,
          value:(1+song.scoreCoefficientPermil*(entry.difficultyLevel-5)/1000)*entry.chartScoreCoefficientPermyriad/10000});
    }
    if (!existing && !additions.length) continue;
    const addedKinds = new Set(additions.map(chart=>chart.type));
    const official = resources.optimizerSongRules?.[row.id];
    const rateTarget = official?.rateTarget ?? (existing ? existing.rateTarget : false);
    const singerType = song.singerType.toUpperCase();
    const metadataMatches = existing && existing.startTime===startTime && existing.title===row.title &&
      existing.singerType===singerType && existing.rateTarget===rateTarget &&
      existing.characterIds?.length===song.characterIds.length &&
      song.characterIds.every((id,index)=>existing.characterIds[index]===id);
    const difficulties=[...existing?.difficulties.filter(chart=>!addedKinds.has(chart.type))??[],...additions].map(chart=>{
      const factor=chartCoefficients.get(chart.type);
      if(!factor||factor.level!==chart.level||factor.notes!==chart.notes||
        (chart.coefficient===factor.value&&(chart.pcCoefficient??factor.value)===factor.value)) return chart;
      return {...chart,coefficient:factor.value,pcCoefficient:factor.value};
    });
    if(metadataMatches && !additions.length && difficulties.every((chart,i)=>chart===existing.difficulties[i])) continue;
    changed = true;
    difficulties.sort((a,b)=>OPTIMIZER_CHART_DIFFICULTIES.indexOf(a.type)-OPTIMIZER_CHART_DIFFICULTIES.indexOf(b.type));
    songs.set(row.id,{...(existing??{id:row.id,comboCurve}),title:row.title,startTime,
      characterIds:song.characterIds,singerType,rateTarget,difficulties});
  }
  return changed?{...reference,songs:[...songs.values()]}:reference;
}
