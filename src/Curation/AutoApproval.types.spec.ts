import { getMaxDailyApprovals, MAX_DAILY_APPROVALS } from './AutoApproval.types'

describe('when getting the daily limit of automatic approvals', () => {
  afterEach(() => {
    delete process.env.AUTO_APPROVAL_DAILY_LIMIT
  })

  describe('and AUTO_APPROVAL_DAILY_LIMIT is not set', () => {
    it('should return the default limit', () => {
      expect(getMaxDailyApprovals()).toBe(MAX_DAILY_APPROVALS)
    })
  })

  describe.each(['3', '1'])('and AUTO_APPROVAL_DAILY_LIMIT is %s', (value) => {
    it('should return it', () => {
      process.env.AUTO_APPROVAL_DAILY_LIMIT = value
      expect(getMaxDailyApprovals()).toBe(Number(value))
    })
  })

  describe.each(['', ' ', '0', '100', '50', '-1', '2.5', 'abc'])(
    'and AUTO_APPROVAL_DAILY_LIMIT is "%s"',
    (value) => {
      it('should return the default limit', () => {
        process.env.AUTO_APPROVAL_DAILY_LIMIT = value
        expect(getMaxDailyApprovals()).toBe(MAX_DAILY_APPROVALS)
      })
    }
  )
})
