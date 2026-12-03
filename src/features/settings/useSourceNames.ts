import { useMemo } from 'react';

import { useTeam } from '../../lib/TeamContext';
import type { SourceNames } from './settingsCopy';

/** Names for "Inherited from …" / "Locked by …"; absent when the viewer can't see them. */
export function useSourceNames(orgId: string | null | undefined): SourceNames {
  const { organizations, enterprises } = useTeam();
  return useMemo(() => {
    const org = organizations.find((o) => o.id === orgId);
    return {
      org: org?.name,
      enterprise: enterprises.find((e) => e.id === org?.enterpriseId)?.name,
    };
  }, [organizations, enterprises, orgId]);
}
