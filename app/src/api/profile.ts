// The signed-in person's display name and household slot (my_profile(); docs/data-model.md §1
// "Household member slots"). The slot names the secrets that are theirs: the Enable Banking key
// EB_PRIVATE_KEY_<slot>_B64 and the Trading 212 keys T212_<slot>. A login made before slots has
// none, and may choose among the four.
import { useQuery } from '@tanstack/react-query'
import { check } from '../lib/errors'
import { useDb, type Db } from './db'

export interface MyProfile {
  display_name: string
  member_slot: number | null
}

export const SLOTS = [1, 2, 3, 4] as const

export const profileKeys = { mine: ['my-profile'] as const }

export async function fetchMyProfile(db: Db): Promise<MyProfile | null> {
  const rows = check(await db.rpc('my_profile')) as MyProfile[] | null
  return rows?.[0] ?? null
}

export function useMyProfile() {
  const db = useDb()
  return useQuery({ queryKey: profileKeys.mine, queryFn: () => fetchMyProfile(db), staleTime: 5 * 60_000 })
}

/** The slots a person may choose secrets for: their own, or all four before slots. */
export function slotsOf(profile: MyProfile | null | undefined): { slot: number; owner: string }[] {
  if (profile?.member_slot) return [{ slot: profile.member_slot, owner: profile.display_name }]
  return SLOTS.map((slot) => ({ slot, owner: `Member ${slot}` }))
}
