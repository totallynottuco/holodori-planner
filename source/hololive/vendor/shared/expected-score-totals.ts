import type { ChartTimelineReport, ExpectedScoreTimeline, ExactFraction, TimelineNoteCache } from './chart-timeline'
import type { OptimizerDecodedChart } from './optimizer-chart-pack'
import { officialComboMultiplierPermil } from './optimizer-chart-pack'
import type { VerifiedChartDenominators } from './chart-denominators'
import type { ScoringData } from './scoring-data'
import { inspectChartScoreEvidence } from './chart-score-baseline'
import { inspectScoreSkillChannels, expectedBoardSongBonus } from './recorded-score-trace'
import { resolveLiveSkillSchedule } from './live-skill-model'
import { estimatedModifierTypes, type StaticModifierPolicy } from './static-skill-modifiers'
import { clientSupportedSkillRatio } from './live-skill-arithmetic'
import { calculateLiveNoteScore, LIVE_SCORE_CLIENT } from './live-score'

type Candidate = { strength: number; probability: ExactFraction }
const numberOf = (value: ExactFraction) => Number(value.numerator) / Number(value.denominator)

/** Exact masses for the strongest successful Active within a stable set of windows.
 * Every lottery threshold is a float32, so all denominators are powers of two. */
function strongestOutcomes(candidates: Candidate[]) {
  let denominator = 1n,
    survival = 1n
  const outcomes: { strength: number; mass: bigint }[] = []
  for (const candidate of candidates.sort((a, b) => b.strength - a.strength)) {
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
  return { denominator, outcomes }
}

type Timeline = ChartTimelineReport | ExpectedScoreTimeline
type SegmentScore = { low: bigint; high: bigint; maximum: number; denominator: bigint }

/** Collapse identical PERFECT awards within a skill interval. Keep simultaneous
 * groups crossing a combo boundary separate: their assignment is resolved only
 * after averaging over the successful lotteries. */
function countAwards(chart: OptimizerDecodedChart, from: number, to: number) {
  const counts = new Map<number, number>()
  const ties: { from: number; to: number; bonus: number; highSlots: number }[] = []
  const times = chart.eventTimesMicroseconds, weights = chart.eventWeightsPermil
  for (let index = from; index < to;) {
    const start = index++
    while (index < to && times[index] === times[start]) index++
    const bonus = officialComboMultiplierPermil(start + 1) - 1000
    const high = officialComboMultiplierPermil(index) - 1000
    if (high - bonus > 10) throw Error('Simultaneous group spans more than two combo bands')
    if (bonus !== high) {
      ties.push({ from: start, to: index, bonus, highSlots: index - (high / 10) * 100 + 1 })
      continue
    }
    for (let i = start; i < index; i++) {
      const key = weights[i] * 128 + bonus
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return { counts, ties }
}

function compileTotals(
  timeline: Timeline, chart: OptimizerDecodedChart, data: ScoringData, denominators: VerifiedChartDenominators,
  staticModifiers: StaticModifierPolicy, noteCache?: TimelineNoteCache,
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
  const specialCache = new Map<string, Special>()
  const edges = new Set([0, ...attempts.flatMap(row => [row.start, row.end])])
  const times = chart.eventTimesMicroseconds
  function prepareSegments() {
    const boundaries = [...edges].sort((a, b) => a - b)
    const intervals = []
    let offset = 0
    for (let index = 0; index < boundaries.length && offset < times.length; index++) {
      const time = boundaries[index], next = boundaries[index + 1] ?? Infinity
      if (times[offset] >= next) continue
      const from = offset
      while (offset < times.length && times[offset] < next) offset++
      const active = attempts.filter(row => row.start <= time && time < row.end && row.attempt.rawScoreUpPermil.value?.numerator !== '0')
      intervals.push({ time, active, awards: countAwards(chart, from, offset), scores: new Map<string, SegmentScore>() })
    }
    return intervals
  }
  let intervals: ReturnType<typeof prepareSegments> | undefined
  // Awards depend only on the native strength, PERFECT weight and combo band at this fixed formation power.
  const awardCache = new Map<number, Map<number, number>>()
  function award(strength: number, weight: number, bonus: number) {
    let values = awardCache.get(strength)
    if (!values) {
      values = new Map()
      awardCache.set(strength, values)
    }
    const key = weight * 128 + bonus
    const prior = values.get(key)
    if (prior !== undefined) return prior
    const score = calculateLiveNoteScore({
      platform: chart.platform,
      overallPower: power.value!,
      evaluationCoefficientPermil: LIVE_SCORE_CLIENT.evaluationCoefficientPermil,
      songCoefficientPermil: timeline.team.song.scoreCoefficientPermil,
      difficultyLevel: chart.difficultyLevel,
      notesPerfectCoefficientSumPermil: evidence!.completePerfectSumPermil,
      chartScoreCoefficientPermyriad: evidence!.chartScoreCoefficientPermyriad,
      boardSongBonusPermil: board.value!,
      projectedBoardSongBonus: board.projected,
      comboBonusRatio: Math.fround(bonus / 1000),
      noteJudgementCoefficientPermil: weight,
      skillScoreUpRatio: strength,
    }).points
    values.set(key, score)
    return score
  }

  function scoreSegment(awards: ReturnType<typeof countAwards>, candidates: Candidate[]): SegmentScore {
    const { outcomes, denominator } = strongestOutcomes(candidates)
    let low = 0n, high = 0n, maximum = 0
    function expected(weight: number, bonus: number) {
      let points = 0n
      for (const row of outcomes) points += row.mass * BigInt(award(row.strength, weight, bonus))
      return points
    }
    for (const [key, count] of awards.counts) {
      const weight = key >> 7, bonus = key & 127
      low += expected(weight, bonus) * BigInt(count)
      maximum += award(outcomes[0].strength, weight, bonus) * count
    }
    high = low
    for (const tie of awards.ties) {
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

  return function scoreOrder(slots: Timeline['specialSlots']) {
    const specials: Special[] = []
    const oldSize = edges.size
    for (const slot of slots) {
      if (slot.timeMicroseconds === null) continue
      const key = slot.timeMicroseconds + '/' + slot.ownerId
      let effect = specialCache.get(key)
      if (!effect) {
        effect = special(slot)
        specialCache.set(key, effect)
        edges.add(effect.start)
        edges.add(effect.end)
      }
      specials.push(effect)
    }
    // SP end times can move when cards have different effect durations.
    // Splitting a previous interval at an extra boundary leaves its sum unchanged.
    if (!intervals || edges.size !== oldSize) intervals = prepareSegments()
    for (const row of attempts) {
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
    let low = 0n, high = 0n, maximum = 0, totalDenominator = 1n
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
        part = scoreSegment(awards, candidates)
        scores.set(key, part)
      }
      if (part.denominator > totalDenominator) {
        low *= part.denominator / totalDenominator
        high *= part.denominator / totalDenominator
        totalDenominator = part.denominator
      }
      const scale = totalDenominator / part.denominator
      low += part.low * scale
      high += part.high * scale
      maximum += part.maximum
    }
    if (errors.size) throw Error([...errors].join('; '))
    const truncate = (numerator: bigint) => Number((numerator * 1000n) / totalDenominator) / 1000
    return { low: truncate(low), high: truncate(high), maximum, overallPower: power.value!,
      ...(estimatedModifiers.length ? { estimatedModifiers: estimatedModifiers.slice() } : {}) }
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
  const score = compileTotals(timeline, chart, data, denominators, staticModifiers, noteCache)
  cache.set(timeline.team, { chart, data, denominators, staticModifiers, score })
  return score(timeline.specialSlots)
}
