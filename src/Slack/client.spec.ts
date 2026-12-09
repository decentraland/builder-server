import fetch from 'node-fetch'
import { env } from 'decentraland-commons'
import {
  addReaction,
  escapeSlackText,
  postSlackMessage,
  removeReaction,
} from './client'

jest.mock('node-fetch')
jest.mock('decentraland-commons', () => ({
  env: { get: jest.fn() },
}))

const mockFetch = fetch as jest.MockedFunction<typeof fetch>
const mockEnvGet = env.get as jest.Mock

function mockSlackResponse(body: unknown, status = 200) {
  mockFetch.mockResolvedValueOnce({
    ok: status < 400,
    status,
    text: () =>
      Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  } as any)
}

afterEach(() => {
  jest.resetAllMocks()
})

describe('when escaping text for Slack', () => {
  it('should neutralize the markup characters', () => {
    expect(escapeSlackText('<!channel> Tom & Jerry <http://x.y|x>')).toBe(
      '&lt;!channel&gt; Tom &amp; Jerry &lt;http://x.y|x&gt;'
    )
  })
})

describe('when sending a Slack message', () => {
  const message = { channel: 'a-channel', text: 'hello' }

  describe('and the bot token is not configured', () => {
    beforeEach(() => {
      mockEnvGet.mockReturnValue('')
    })

    it('should not call Slack and answer that it was not posted', async () => {
      await expect(postSlackMessage(message)).resolves.toEqual(
        expect.objectContaining({ ok: false })
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('and the bot token is configured', () => {
    beforeEach(() => {
      mockEnvGet.mockImplementation((key: string) =>
        key === 'SLACK_BOT_TOKEN' ? 'xoxb-example123' : ''
      )
    })

    describe('and Slack accepts the message', () => {
      beforeEach(() => {
        mockSlackResponse({
          ok: true,
          channel: 'C0123456789',
          ts: '1765000000.000100',
        })
      })

      it('should post the message with the bot token, without link previews, and resolve to where it landed', async () => {
        await expect(postSlackMessage(message)).resolves.toEqual({
          ok: true,
          channel: 'C0123456789',
          ts: '1765000000.000100',
        })
        expect(mockFetch).toHaveBeenCalledWith(
          'https://slack.com/api/chat.postMessage',
          expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({
              Authorization: 'Bearer xoxb-example123',
            }),
            body: JSON.stringify({
              ...message,
              unfurl_links: false,
              unfurl_media: false,
            }),
          })
        )
      })
    })

    describe('and Slack refuses the message', () => {
      beforeEach(() => {
        mockSlackResponse({ ok: false, error: 'not_in_channel' })
      })

      it('should answer that it was not posted without throwing', async () => {
        await expect(postSlackMessage(message)).resolves.toEqual(
          expect.objectContaining({ ok: false })
        )
      })
    })

    describe('and the message is a reply in a thread', () => {
      beforeEach(() => {
        mockSlackResponse({
          ok: true,
          channel: 'C0123456789',
          ts: '1765000000.000200',
        })
      })

      it('should post it with the thread ts', async () => {
        await postSlackMessage({ ...message, thread_ts: '1765000000.000100' })
        expect(JSON.parse(String(mockFetch.mock.calls[0][1]?.body))).toEqual(
          expect.objectContaining({ thread_ts: '1765000000.000100' })
        )
      })
    })

    describe('and the thread it replies in is gone', () => {
      beforeEach(() => {
        mockSlackResponse({ ok: false, error: 'thread_not_found' })
      })

      it("should answer Slack's error code", async () => {
        await expect(
          postSlackMessage({ ...message, thread_ts: '1765000000.000100' })
        ).resolves.toEqual({ ok: false, error: 'thread_not_found' })
      })
    })

    describe('and Slack answers an HTML error page', () => {
      beforeEach(() => {
        mockSlackResponse('<html>Bad Gateway</html>', 502)
      })

      it('should answer that it was not posted and log the HTTP status', async () => {
        const stderr = jest
          .spyOn(process.stderr, 'write')
          .mockImplementation(() => true)
        await expect(postSlackMessage(message)).resolves.toEqual(
          expect.objectContaining({ ok: false })
        )
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining('502'))
      })
    })

    describe('and the request fails', () => {
      beforeEach(() => {
        mockFetch.mockRejectedValueOnce(new Error('network down'))
      })

      it('should answer that it was not posted without throwing', async () => {
        await expect(postSlackMessage(message)).resolves.toEqual(
          expect.objectContaining({ ok: false })
        )
      })
    })
  })
})

describe('when reacting to a Slack message', () => {
  const reaction = {
    channel: 'C0123456789',
    timestamp: '1765000000.000100',
    name: 'eyes',
  }

  describe('and the bot token is not configured', () => {
    beforeEach(() => {
      mockEnvGet.mockReturnValue('')
    })

    it('should not call Slack and report it was not added', async () => {
      await expect(addReaction(reaction)).resolves.toEqual({
        ok: false,
        error: 'not_configured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('and the bot token is configured', () => {
    beforeEach(() => {
      mockEnvGet.mockImplementation((key: string) =>
        key === 'SLACK_BOT_TOKEN' ? 'xoxb-example123' : ''
      )
    })

    describe('and Slack adds the reaction', () => {
      beforeEach(() => {
        mockSlackResponse({ ok: true })
      })

      it('should add it with reactions.add', async () => {
        await expect(addReaction(reaction)).resolves.toEqual({ ok: true })
        expect(mockFetch).toHaveBeenCalledWith(
          'https://slack.com/api/reactions.add',
          expect.objectContaining({ body: JSON.stringify(reaction) })
        )
      })
    })

    describe('and the reaction was already there', () => {
      beforeEach(() => {
        mockSlackResponse({ ok: false, error: 'already_reacted' })
      })

      it('should count it as added', async () => {
        await expect(addReaction(reaction)).resolves.toEqual({ ok: true })
      })
    })

    describe('and the message is gone', () => {
      beforeEach(() => {
        mockSlackResponse({ ok: false, error: 'message_not_found' })
      })

      it("should answer Slack's error code", async () => {
        await expect(addReaction(reaction)).resolves.toEqual({
          ok: false,
          error: 'message_not_found',
        })
      })
    })

    describe('and the request fails', () => {
      beforeEach(() => {
        mockFetch.mockRejectedValueOnce(new Error('network down'))
      })

      it('should report it without throwing', async () => {
        await expect(addReaction(reaction)).resolves.toEqual({
          ok: false,
          error: 'request_failed',
        })
      })
    })

    describe('and Slack removes the reaction', () => {
      beforeEach(() => {
        mockSlackResponse({ ok: true })
      })

      it('should remove it with reactions.remove', async () => {
        await expect(removeReaction(reaction)).resolves.toEqual({ ok: true })
        expect(mockFetch).toHaveBeenCalledWith(
          'https://slack.com/api/reactions.remove',
          expect.objectContaining({ body: JSON.stringify(reaction) })
        )
      })
    })

    describe('and the reaction to remove was not there', () => {
      beforeEach(() => {
        mockSlackResponse({ ok: false, error: 'no_reaction' })
      })

      it('should count it as removed', async () => {
        await expect(removeReaction(reaction)).resolves.toEqual({ ok: true })
      })
    })
  })
})
