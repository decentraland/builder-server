import { utils } from 'decentraland-commons'
import { server } from 'decentraland-server'

import { Router } from '../common/Router'
import { withCors } from '../middleware/cors'
import { getCommittee } from './utils'

export class CommitteeRouter extends Router {
  mount() {
    /**
     * CORS for the OPTIONS header
     */
    this.router.options('/committee', withCors)

    /**
     * Returns the addresses for the current committee
     */
    this.router.get(
      '/committee',
      withCors,
      server.handleRequest(this.getCommittee)
    )
  }

  async getCommittee() {
    const committee = await getCommittee()
    return utils.mapOmit(committee, ['isCommitteeMember'])
  }
}
