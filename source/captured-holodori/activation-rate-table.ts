import { clientActivationProbability } from '../hololive/vendor/shared/live-skill-arithmetic'

interface RateInput {
  id: string
  base: number | null
  passive: number | null
  permanent: number | null
}

/** The isolated columns compare the lineup's rate passives and one leader
 * node. Equipped also includes each member's own Board and other effects. */
export function activationRateTable(mobile: boolean, members: RateInput[], passiveIds: string[],
    board?: { id: string; value: number; equipped: boolean }) {
  const isolated = passiveIds.length > 0 && board != null
  const rows = members.map(({ id, base, passive, permanent }) => {
    const rate = (modifier: number | null) => base == null || modifier == null ? null :
      Math.min(1000, clientActivationProbability(base, modifier, [], []).effectivePermil)
    return {
      id, base, permanent: rate(permanent),
      ...(isolated && board ? {
        passiveOnly: rate(passive), boardOnly: rate(board.value),
        both: rate(passive == null ? null : passive + board.value)
      } : {})
    }
  })
  return { rows, mobile, isolated, passiveIds, boardId: board?.id, boardEquipped: board?.equipped }
}
