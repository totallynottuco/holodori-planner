import { limitBoardEffectValue, resolveBoardNodes } from '../hololive/vendor/shared/account-data'
import { OPTIMIZER_MODIFIERS, resolveStaticSkillModifier } from '../hololive/vendor/shared/static-skill-modifiers'
import type { TeamParameterReport } from '../hololive/vendor/shared/team-parameters'
import { activationRateTable } from './activation-rate-table'

const rateType = 'LIVE_ACTIVE_SKILL_ACTIVATION_PROBABILITY_UP_PERMIL_UP'
const boardType = 'SkillTreeEffectType_SKILL_TREE_EFFECT_TYPE_' + rateType

function leaderRateNode(team: TeamParameterReport) {
  const leader = team.leader.characterId
  const nodes = resolveBoardNodes(leader).filter(({ effect }) => effect?.type === boardType &&
    effect.target?.kind === 'all' && effect.characterTriggerType.endsWith('_SET_LIVE_LEADER') && !effect.passiveCondition)
  if (nodes.length !== 1 || !nodes[0].effect) return
  const id = nodes[0].groupId
  const equipped = team.contributions.find(row => row.id === `board:${leader}:${id}` && row.type === rateType)
  if (equipped && equipped.status !== 'active') return
  return { id, value: limitBoardEffectValue(boardType, equipped?.value ?? nodes[0].effect.value), equipped: Boolean(equipped) }
}

export function formationActivationRates(team: TeamParameterReport, mobile: boolean) {
  const passives = team.contributions.filter(row => row.system === 'passive' && row.type === rateType)
  const passiveIds = team.skills.filter(skill => skill.kind === 'passive' &&
    passives.some(row => row.sourceId === skill.skillId)).map(skill => skill.ownerId)
  const members = team.selection.memberCardIds.map(id => {
    const skill = team.skills.find(row => row.kind === 'active' && row.source === 'member' && row.ownerId === id)
    const base = skill?.definition.activationProbabilityPermil ?? null
    const modifier = skill && resolveStaticSkillModifier(team, skill, rateType, OPTIMIZER_MODIFIERS).value
    // Show the exact recipients the timeline used, even when selection is projected.
    const received = passives.filter(row => row.status !== 'inactive' && row.recipientCardIds.includes(id))
    const passive = received.some(row => row.status === 'unresolved') ? null :
      received.reduce((sum, row) => sum + row.value, 0)
    return { id, base, passive, permanent: modifier?.value ?? null }
  })
  return activationRateTable(mobile, members, passiveIds, passives.length ? leaderRateNode(team) : undefined)
}
