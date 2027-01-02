import type { ChartTimelineReport, ExpectedScoreTimeline, ExactFraction, TimelineNoteCache } from './chart-timeline'
import { resolveExpectedScoreTimeline } from './chart-timeline'
import type { OptimizerDecodedChart } from './optimizer-chart-pack'
import { officialComboMultiplierPermil } from './optimizer-chart-pack'
import type { ChartDenominator, VerifiedChartDenominators } from './chart-denominators'
import type { ScoringData } from './scoring-data'
import { formationForSong } from './team-parameters'
import { inspectChartScoreEvidence } from './chart-score-baseline'
import { inspectScoreSkillChannels, expectedBoardSongBonus } from './recorded-score-trace'
import { resolveLiveSkillSchedule } from './live-skill-model'
import { estimatedModifierTypes, OPTIMIZER_MODIFIERS, resolveStaticSkillModifiers, type StaticModifierPolicy } from './static-skill-modifiers'
import { clientSupportedSkillRatio } from './live-skill-arithmetic'
import { calculateLiveNoteScore, LIVE_SCORE_CLIENT, projectedMobileNoteAward } from './live-score'

type Candidate = { strength: number; probability: ExactFraction }
type Outcomes = { denominator: bigint; outcomes: { strength: number; mass: bigint }[] }
// Lottery weights are pure functions of the exact probabilities and the
// client-rounded Active strengths. Many charts share the same small set.
type Lottery = { next?: Map<ExactFraction, Map<number, Lottery>>; result?: Outcomes }
const noSkill = {denominator: 1n, outcomes: [{strength: 0, mass: 1n}]}
let lotteries: Lottery = {}, lotterySize = 0
const numberOf = (value: ExactFraction) => value.denominator === '1'
  ? Number(value.numerator) : Number(value.numerator) / Number(value.denominator)

/** Exact masses for the strongest successful Active within a stable set of windows.
 * Every lottery threshold is a float32, so all denominators are powers of two. */
function strongestOutcomes(candidates: Candidate[]) {
  if (!candidates.length) return noSkill
  if (candidates.length > 1) candidates.sort((a, b) => b.strength - a.strength)
  // Live chance fractions are interned and immutable. Walk their identities
  // and exact float32 strengths without serializing floats for every interval.
  if (lotterySize >= 4096) { lotteries = {}; lotterySize = 0 }
  let leaf = lotteries
  for (const {strength, probability} of candidates) {
    const rates = leaf.next ??= new Map<ExactFraction, Map<number, Lottery>>()
    let strengths = rates.get(probability)
    if (!strengths) rates.set(probability, strengths = new Map())
    let next = strengths.get(strength)
    if (!next) { strengths.set(strength, next = {}); lotterySize++ }
    leaf = next
  }
  if (leaf.result) return leaf.result
  let denominator = 1n,
    survival = 1n
  const outcomes: { strength: number; mass: bigint }[] = []
  for (const candidate of candidates) {
    const top = BigInt(candidate.probability.numerator),
      bottom = BigInt(candidate.probability.denominator)
    if (top === 0n) continue
    for (const row of outcomes) row.mass *= bottom
    outcomes.push({ strength: candidate.strength, mass: survival * top })
    denominator *= bottom
    survival *= bottom - top
    if (!survival) break
  }
  if (survival) outcomes.push({ strength: 0, mass: survival })
  return leaf.result = { denominator, outcomes }
}

type Timeline = ChartTimelineReport | ExpectedScoreTimeline
type SegmentScore = { low: bigint; high: bigint; maximum: number; denominator: bigint }

// Immutable charts share the same contiguous PERFECT weights and combo
// bands across teams. A simultaneous group crossing a boundary stays intact
// until the exact lottery average determines its lower and upper scores.
type Tie = { from: number; to: number; bonus: number; highSlots: number }
type AwardRun = { to: number; key: number; tie?: Tie }
const chartRuns = new WeakMap<OptimizerDecodedChart, AwardRun[]>()
function awardRuns(chart: OptimizerDecodedChart, immutable: boolean) {
  const cached = immutable && chartRuns.get(chart)
  if (cached) return cached
  const runs: AwardRun[] = []
  const times = chart.eventTimesMicroseconds, weights = chart.eventWeightsPermil
  for (let index = 0; index < times.length;) {
    const start = index++
    while (index < times.length && times[index] === times[start]) index++
    const bonus = officialComboMultiplierPermil(start + 1) - 1000
    const high = officialComboMultiplierPermil(index) - 1000
    if (high - bonus > 10) throw Error('Simultaneous group spans more than two combo bands')
    if (bonus !== high) {
      const tie = { from: start, to: index, bonus, highSlots: index - (high / 10) * 100 + 1 }
      runs.push({ to: index, key: -1, tie })
      continue
    }
    for (let i = start; i < index; i++) {
      const key = weights[i] * 128 + bonus
      const prior = runs[runs.length - 1]
      if (prior?.key === key) prior.to++
      else runs.push({ to: i + 1, key })
    }
  }
  if (immutable) chartRuns.set(chart, runs)
  return runs
}

type SegmentAwards = { counts: number[]; ties?: Tie[] }
function awardCounter(runs: AwardRun[]) {
  let cursor = 0, from = 0
  return (to: number): SegmentAwards => {
    // Most intervals have one or two distinct weights.
    const counts: number[] = []
    let ties: Tie[] | undefined
    while (from < to) {
      const run = runs[cursor]
      const end = Math.min(run.to, to)
      if (run.tie) (ties ??= []).push(run.tie)
      else {
        let i = 0
        while (i < counts.length && counts[i] !== run.key) i += 2
        if (i === counts.length) counts.push(run.key, end - from)
        else counts[i + 1] += end - from
      }
      if (end === run.to) cursor++
      from = end
    }
    return { counts, ties }
  }
}

type ResolvedInterval = { awards: SegmentAwards; lottery: Outcomes }
function segmentScorer(chart: OptimizerDecodedChart, evidence: ChartDenominator, song: number, power: number,
  board: number, projected: true | undefined, useMobile: boolean) {
  // Awards depend only on the native strength, PERFECT weight and combo band at this fixed formation power.
  // Move the constant chart-side float32 stages out of each award. The
  // immutable Mobile pack has already validated the integer coefficients.
  const mobile = useMobile
    ? projectedMobileNoteAward(power, song, chart.difficultyLevel,
      evidence.completePerfectSumPermil, evidence.chartScoreCoefficientPermyriad ?? 10_000, board) : null
  const awardCache = mobile ? null : new Map<number, Map<number, number>>()
  function checked(score: number) {
    if (!Number.isSafeInteger(score) || score < 0 || score > 2_147_483_647)
      throw Error('Note award exceeds the client integer range')
    return score
  }
  // The compiled Mobile product is cheaper than two hash lookups.
  function award(strength: number, weight: number, bonus: number) {
    if (!awardCache) return checked(mobile!(bonus / 1000, strength, weight))
    let values = awardCache.get(strength)
    if (!values) {
      values = new Map()
      awardCache.set(strength, values)
    }
    const key = weight * 128 + bonus
    const prior = values.get(key)
    if (prior !== undefined) return prior
    const score = checked(calculateLiveNoteScore({
      platform: chart.platform,
      overallPower: power,
      evaluationCoefficientPermil: LIVE_SCORE_CLIENT.evaluationCoefficientPermil,
      songCoefficientPermil: song,
      difficultyLevel: chart.difficultyLevel,
      notesPerfectCoefficientSumPermil: evidence.completePerfectSumPermil,
      chartScoreCoefficientPermyriad: evidence.chartScoreCoefficientPermyriad,
      boardSongBonusPermil: board,
      projectedBoardSongBonus: projected,
      comboBonusRatio: Math.fround(bonus / 1000),
      noteJudgementCoefficientPermil: weight,
      skillScoreUpRatio: strength,
    }).points)
    values.set(key, score)
    return score
  }

  return function scoreSegment(awards: SegmentAwards, { outcomes, denominator }: Outcomes): SegmentScore {
    let low = 0n, high = 0n, maximum = 0
    function expected(weight: number, bonus: number) {
      let points = 0n
      for (const row of outcomes) points += row.mass * BigInt(award(row.strength, weight, bonus))
      return points
    }
    // Distribute each exact lottery mass over the segment's integer awards
    // once, leaving simultaneous-note bounds separate below.
    for (const row of outcomes) {
      let subtotal = 0
      const counts = awards.counts
      for (let i = 0; i < counts.length; i += 2) {
        const key = counts[i]
        subtotal += award(row.strength, key >> 7, key & 127) * counts[i + 1]
      }
      if (!Number.isSafeInteger(subtotal)) throw Error('Segment score exceeds the safe integer range')
      if (row === outcomes[0]) maximum = subtotal
      low += row.mass * BigInt(subtotal)
    }
    high = low
    if (awards.ties) for (const tie of awards.ties) {
      const deltas: bigint[] = []
      for (let i = tie.from; i < tie.to; i++) {
        const weight = chart.eventWeightsPermil[i], base = expected(weight, tie.bonus)
        low += base
        high += base
        deltas.push(expected(weight, tie.bonus + 10) - base)
        maximum += award(outcomes[0].strength, weight, officialComboMultiplierPermil(i + 1) - 1000)
      }
      deltas.sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
      for (let i = 0; i < tie.highSlots; i++) {
        low += deltas[i]
        high += deltas[deltas.length - 1 - i]
      }
    }
    return { low, high, maximum, denominator }
  }
}

function addPart(total: SegmentScore, part: SegmentScore) {
  // Every chance is a binary float, so the largest denominator is a
  // multiple of every other one. Preserve exact masses until the end.
  if (part.denominator > total.denominator) {
    const scale = part.denominator / total.denominator
    total.low *= scale
    total.high *= scale
    total.denominator = part.denominator
  }
  if (part.denominator === total.denominator) {
    total.low += part.low
    total.high += part.high
  } else {
    const scale = total.denominator / part.denominator
    total.low += part.low * scale
    total.high += part.high * scale
  }
  total.maximum += part.maximum
}

function finish({low, high, maximum, denominator}: SegmentScore, overallPower: number, estimatedModifiers: string[]) {
  const truncate = (numerator: bigint) => Number((numerator * 1000n) / denominator) / 1000
  return { low: truncate(low), high: truncate(high), maximum, overallPower,
    ...(estimatedModifiers.length ? { estimatedModifiers: estimatedModifiers.slice() } : {}) }
}

function compileTotals(
  timeline: Timeline, chart: OptimizerDecodedChart, data: ScoringData, denominators: VerifiedChartDenominators,
  staticModifiers: StaticModifierPolicy, noteCache?: TimelineNoteCache, permutations = false, record?: ResolvedInterval[],
) {
  inspectScoreSkillChannels(timeline.team.skills, data)
  const evidence = inspectChartScoreEvidence(chart, denominators).denominator
  if (!evidence) throw Error('Expected score totals require verified chart coefficients')
  // SP order cannot affect the Active clock or raw strengths. Capture the
  // no-SP lotteries here, then add each order's actual SP boosts below.
  const schedule = resolveLiveSkillSchedule({ ...timeline, specialSlots: [] }, chart, data, staticModifiers, false, denominators.identity, noteCache)
  const power = timeline.team.overallPower.total,
    board = expectedBoardSongBonus(timeline.team.contributions, chart.platform, staticModifiers)
  const reasons = new Set(schedule.scheduleReasons)
  if (power.status === 'unresolved') power.reasons.forEach((reason) => reasons.add(reason))
  if (board.status === 'unresolved') board.reasons.forEach((reason) => reasons.add(reason))
  if (reasons.size) throw Error([...reasons].join('; '))
  const estimatedModifiers = estimatedModifierTypes(schedule.modifierReports, timeline.team, board.projected)
  const attempts = schedule.attempts.map((attempt, index) => ({
    attempt, index,
    start: numberOf(attempt.startMicroseconds), end: numberOf(attempt.endMicroseconds),
    probability: attempt.probability,
    rate: 0,
  }))
  const special = (slot: Timeline['specialSlots'][number]) => {
    const window = schedule.specialWindow(slot)
    return {
      start: numberOf(window.start), end: numberOf(window.end),
      support: schedule.effectValue(window.skill, 'SCORE_UP_EFFECT_UP_PERMIL_UP', window.start),
      rate: schedule.effectValue(window.skill, 'LIVE_ACTIVE_SKILL_ACTIVATION_PROBABILITY_UP_PERMIL_UP', window.start),
    }
  }
  type Special = ReturnType<typeof special>
  const edges = new Set([0, ...attempts.flatMap(row => [row.start, row.end])])
  const times = chart.eventTimesMicroseconds
  function prepareSegments() {
    const boundaries = [...edges].sort((a, b) => a - b)
    const intervals = []
    const countAwards = awardCounter(awardRuns(chart, !!noteCache && 'noteCache' in timeline && timeline.noteCache === noteCache))
    let offset = 0
    for (let index = 0; index < boundaries.length && offset < times.length; index++) {
      const time = boundaries[index], next = boundaries[index + 1] ?? Infinity
      if (times[offset] >= next) continue
      while (offset < times.length && times[offset] < next) offset++
      const active = attempts.filter(row => row.start <= time && time < row.end && row.attempt.rawScoreUpPermil.value?.numerator !== '0')
      intervals.push({ time, active, awards: countAwards(offset), scores: new Map<string, SegmentScore>() })
    }
    return intervals
  }
  const scoreSegment = segmentScorer(chart, evidence, timeline.team.song.scoreCoefficientPermil,
    power.value!, board.value!, board.projected, !!(chart.platform === 'mobile' && noteCache && 'noteCache' in timeline && timeline.noteCache === noteCache))
  type Interval = ReturnType<typeof prepareSegments>[number]
  function subtotal(intervals: Interval[], checks: typeof attempts, specials: Special[]): SegmentScore {
    for (const row of checks) {
      row.rate = 0
      row.probability = row.attempt.probability
      for (const sp of specials) {
        // Active checks precede SP activation and expiration at the same instant.
        if (sp.start >= row.start || row.start > sp.end) continue
        if (sp.rate.status === 'unresolved') {
          row.probability = sp.rate
          break
        }
        const rate = numberOf(sp.rate.value)
        if (rate > row.rate) {
          row.rate = rate
          row.probability = schedule.lotteries[row.index](sp.rate).probability
        }
      }
    }
    const total = { low: 0n, high: 0n, maximum: 0, denominator: 1n }
    const errors = new Set<string>()
    for (const { time, active, awards, scores } of intervals) {
      let support = 0
      if (active.some(row => row.probability.value?.numerator !== '0')) {
        for (const sp of specials) {
          if (sp.start > time || time >= sp.end) continue
          if (sp.support.status === 'unresolved') sp.support.reasons.forEach(reason => errors.add(reason))
          else support = Math.max(support, numberOf(sp.support.value))
        }
      }
      // Within one immutable formation and interval, only SP support at note
      // time and SP rates at the individual Active checks can change the score.
      let key = String(support)
      for (const row of active) {
        key += '/' + row.rate
        if (row.probability.value?.numerator === '0') continue
        for (const value of [row.attempt.rawScoreUpPermil, row.probability, row.attempt.staticSupportPermil])
          if (value.status === 'unresolved') value.reasons.forEach(reason => errors.add(reason))
      }
      if (errors.size) continue
      let part = scores.get(key)
      if (!part) {
        const candidates: Candidate[] = []
        for (const { attempt, probability } of active) {
          if (probability.value!.numerator === '0') continue
          candidates.push({ probability: probability.value!, strength: clientSupportedSkillRatio(
            numberOf(attempt.rawScoreUpPermil.value!), numberOf(attempt.staticSupportPermil.value!), Math.fround(support / 1000),
          ) })
        }
        const lottery = strongestOutcomes(candidates)
        record?.push({awards, lottery})
        part = scoreSegment(awards, lottery)
        scores.set(key, part)
      }
      addPart(total, part)
    }
    if (errors.size) throw Error([...errors].join('; '))
    return total
  }

  // A Special can affect a note only through support at the note itself
  // or a rate bonus at an overlapping Active check. Prepare all possible SP
  // endpoints once for an order sweep. Extra cuts preserve the exact sums.
  function prepareSweep(slots: Timeline['specialSlots']) {
    const candidates = timeline.team.skills.filter(skill => skill.kind === 'special')
    const choices = slots.map(slot => {
      const byOwner = new Map<string, Special & { id: number }>()
      const ids = new Map<string, number>()
      if (slot.timeMicroseconds !== null) for (const skill of candidates) {
        const effect = special({ ...slot, ownerId: skill.ownerId, skillId: skill.skillId, level: skill.level })
        edges.add(effect.start)
        edges.add(effect.end)
        // Reuse the interval only for identical resolved windows, including
        // both SP effects. Unresolved windows keep their own diagnostics.
        const key = effect.support.status === 'resolved' && effect.rate.status === 'resolved'
          ? effect.end + '/' + numberOf(effect.support.value) + '/' + numberOf(effect.rate.value)
          : 'unknown/' + skill.ownerId
        if (!ids.has(key)) ids.set(key, ids.size + 1)
        byOwner.set(skill.ownerId, { ...effect, id: ids.get(key)! })
      }
      return byOwner
    })
    const influence = choices.map(variants => {
      const list = [...variants.values()]
      return {
        start: list[0]?.start ?? Infinity,
        supportEnd: Math.max(...list.filter(sp => sp.support.value?.numerator !== '0').map(sp => sp.end)),
        rateEnd: Math.max(...list.filter(sp => sp.rate.value?.numerator !== '0').map(sp => sp.end)),
      }
    })
    type Group = { indices: number[]; segments: Interval[]; checks: typeof attempts; totals: Map<number, SegmentScore> }
    const groups = new Map<number, Group>()
    for (const segment of prepareSegments()) {
      let mask = 0
      if (segment.active.length) for (const [i, sp] of influence.entries()) {
        if ((sp.start <= segment.time && segment.time < sp.supportEnd) ||
          segment.active.some(row => sp.start < row.start && row.start <= sp.rateEnd)) mask |= 1 << i
      }
      let group = groups.get(mask)
      if (!group) groups.set(mask, group = { indices: choices.map((_,i) => i).filter(i => mask & 1 << i),
        segments: [], checks: [], totals: new Map() })
      group.segments.push(segment)
      for (const row of segment.active) if (!group.checks.includes(row)) group.checks.push(row)
    }
    return (order: string[]): SegmentScore => {
      const total = { low: 0n, high: 0n, maximum: 0, denominator: 1n }
      const selected = order.map((owner,i) => choices[i].get(owner)!)
      for (const group of groups.values()) {
        let key = 0
        for (const i of group.indices) key = key * (candidates.length + 1) + selected[i].id
        let part = group.totals.get(key)
        if (!part) {
          part = subtotal(group.segments, group.checks, group.indices.map(i => selected[i]))
          group.totals.set(key, part)
        }
        addPart(total, part)
      }
      return total
    }
  }

  const sweep = permutations ? prepareSweep(timeline.specialSlots) : undefined
  function single(slots: Timeline['specialSlots']) {
    const specials: Special[] = []
    for (const slot of slots) {
      if (slot.timeMicroseconds === null) continue
      const effect = special(slot)
      edges.add(effect.start)
      edges.add(effect.end)
      specials.push(effect)
    }
    return subtotal(prepareSegments(), attempts, specials)
  }
  return function scoreOrder(slots: Timeline['specialSlots'], order?: string[]) {
    return finish(sweep ? sweep(order ?? slots.map(s => s.ownerId)) : single(slots), power.value!, estimatedModifiers)
  }
}

// The optimizer validates the entire set of permutations once, then
// evaluates one such set for each distinct group of passive recipients.
export function prepareExpectedOrders(team: Timeline['team'], chart: OptimizerDecodedChart,
  data: ScoringData, denominators: VerifiedChartDenominators, noteCache: TimelineNoteCache) {
  const timeline = resolveExpectedScoreTimeline(team, chart, data, noteCache)
  const score = compileTotals(timeline, chart, data, denominators, OPTIMIZER_MODIFIERS, noteCache, true)
  return (order: string[]) => score(timeline.specialSlots, order)
}

// Price a changed Board against the same validated, ordered skill windows.
// Never reuse a rounded chart score for a new power or song bonus. Store
// only the interval note counts and exact chances, not the live objects.
function mobileInputs(team: Timeline['team']) {
  const power = team.overallPower.total
  const board = expectedBoardSongBonus(team.contributions, 'mobile', OPTIMIZER_MODIFIERS)
  if (power.status !== 'resolved' || board.status !== 'resolved') return
  const modifiers = resolveStaticSkillModifiers(team, OPTIMIZER_MODIFIERS)
  if (modifiers.some(row => row.value.status !== 'resolved')) return
  const labels = estimatedModifierTypes(modifiers, team, board.projected)
  const timing = JSON.stringify([team.selection.memberCardIds,
    team.skills.map(s => [s.ownerId, s.source, s.kind, s.skillId, s.level, s.branches.map(b => b.status)]),
    modifiers.map(m => m.value.value)])
  return { timing, power: power.value, board: board.value, labels,
    key: timing + JSON.stringify([power.value, board.value, labels]) }
}

/** One immutable catalog and one search. The reader supplies the same
 * formation object only for equivalent singer and skill conditions. */
export function createMobileRangeScorer(data: ScoringData, denominators: VerifiedChartDenominators, notes: TimelineNoteCache) {
  const signatures = new WeakMap<Timeline['team'], ReturnType<typeof mobileInputs>>()
  const byChart = new Map<OptimizerDecodedChart, {
    timing?: string; intervals?: ResolvedInterval[]; totals: Map<string, ReturnType<typeof finish>>
  }>()
  let storedIntervals = 0
  return (chart: OptimizerDecodedChart, group: Timeline['team']) => {
    if (chart.platform !== 'mobile') throw Error('Expected a Mobile chart')
    if (!signatures.has(group)) signatures.set(group, mobileInputs(group))
    const inputs = signatures.get(group)
    let recent = byChart.get(chart)
    if (!recent) byChart.set(chart, recent = { totals: new Map() })
    const prior = inputs && recent.totals.get(inputs.key)
    if (prior) return prior
    let result
    if (inputs && recent.timing === inputs.timing && recent.intervals) {
      // The exact same chart passed all evidence and timing checks when
      // recorded. Reapply the client float32 stages including the ceiling.
      const price = segmentScorer(chart, denominators.get(chart.key)!, data.songs[chart.music_id].scoreCoefficientPermil,
        inputs.power, inputs.board, undefined, true)
      const total = { low: 0n, high: 0n, maximum: 0, denominator: 1n }
      for (const part of recent.intervals) addPart(total, price(part.awards, part.lottery))
      result = finish(total, inputs.power, inputs.labels)
    } else {
      const team = formationForSong(group, chart.music_id, data)
      const timeline = resolveExpectedScoreTimeline(team, chart, data, notes)
      const record: ResolvedInterval[] = []
      result = compileTotals(timeline, chart, data, denominators, OPTIMIZER_MODIFIERS, notes, false, record)(timeline.specialSlots)
      storedIntervals -= recent.intervals?.length ?? 0
      recent.intervals = undefined
      // Bound memory even if a future chart has thousands of skill checks.
      if (inputs && storedIntervals + record.length <= 40000) {
        recent.timing = inputs.timing
        recent.intervals = record
        storedIntervals += record.length
      }
    }
    if (inputs) {
      if (recent.totals.size >= 4) recent.totals.delete(recent.totals.keys().next().value!)
      recent.totals.set(inputs.key, result)
    }
    return result
  }
}

type Compiled = {
  chart: OptimizerDecodedChart; data: ScoringData; denominators: VerifiedChartDenominators
  staticModifiers: StaticModifierPolicy; score: ReturnType<typeof compileTotals>
}
// Only a single finalist's order sweep can reuse its immutable formations.
// One-off Board trials should never enter a search-wide table.
export const createOrderScoreCache = () => new Map<Timeline['team'], Compiled>()

export function calculateExpectedScoreTotals(
  timeline: Timeline, chart: OptimizerDecodedChart, data: ScoringData, denominators: VerifiedChartDenominators,
  staticModifiers: StaticModifierPolicy = 'verified-only', noteCache?: TimelineNoteCache,
  cache?: ReturnType<typeof createOrderScoreCache>,
) {
  if (timeline.activeMode !== 'unobserved') throw Error('Expected totals require an unobserved play')
  if (timeline.chart.identity !== chart.identity) throw Error('Expected score timeline uses a different chart')
  if (!cache || !noteCache || !('noteCache' in timeline) || timeline.noteCache !== noteCache)
    return compileTotals(timeline, chart, data, denominators, staticModifiers, noteCache)(timeline.specialSlots)
  const prior = cache.get(timeline.team)
  if (prior && prior.chart === chart && prior.data === data && prior.denominators === denominators && prior.staticModifiers === staticModifiers)
    return prior.score(timeline.specialSlots)
  const score = compileTotals(timeline, chart, data, denominators, staticModifiers, noteCache, true)
  cache.set(timeline.team, { chart, data, denominators, staticModifiers, score })
  return score(timeline.specialSlots)
}
