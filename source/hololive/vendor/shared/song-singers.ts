// Music uses ALL for the game-wide Group Song category. It carries no
// individual credits. A singer-type bonus and a named owner bonus are
// distinct conditions even on the same Board.
type Song = { singerType: string; characterIds: readonly string[] }

export function isAllSong(song: Song) {
  return (song.singerType === 'all' || song.singerType === 'ALL') && song.characterIds.length === 0
}

export function matchesSongCharacters(song: Song, characters: readonly string[]) {
  return characters.length > 0 && (isAllSong(song) || song.characterIds.some(id => characters.includes(id)))
}

export function matchesSongOwner(song: Song, owner: string, requiredType?: string | null) {
  // Untyped red effects require an actual credit. Typed yellow ALL nodes
  // apply to Group Songs without adding anyone to the song's rating roster.
  if (requiredType === undefined) return song.characterIds.includes(owner)
  if (!requiredType || song.singerType !== requiredType) return false
  if (isAllSong(song)) return true
  if (requiredType === 'GROUP' || requiredType === 'group') return song.characterIds.length > 1 && song.characterIds.includes(owner)
  return (requiredType === 'SOLO' || requiredType === 'solo') && song.characterIds.includes(owner)
}
