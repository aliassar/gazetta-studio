import { useRouter } from 'vue-router'
import { useSiteStore } from '../stores/site.js'

/**
 * After a purge the item no longer exists: refresh the site tree and
 * leave its editor for the site root, keeping the query (target,
 * locale), as switching to a target without the item does.
 */
export function useLeavePurgedItem(): () => Promise<void> {
  const router = useRouter()
  const site = useSiteStore()
  return async () => {
    await site.load()
    await router.push({ path: '/', query: router.currentRoute.value.query })
  }
}
