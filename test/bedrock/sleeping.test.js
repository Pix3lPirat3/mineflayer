/* eslint-env mocha */
// bot.sleep clicks the bed and waits for the server to say that the player lies in it. A click that fails is the
// call's own failure, and nothing of the wait is left behind: a rejection nobody hears ends the Node process.
// Mock bot, no server.
const assert = require('assert')
const { EventEmitter } = require('events')
const { bedrockTestedVersions } = require('../../lib/version')
const injectBed = require('../../lib/bedrock_plugins/bed')

const bed = { name: 'bed', position: { x: 1, y: 64, z: 1 } }

function makeBot (activateBlock) {
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot._client.write = () => {}
  bot.entity = { id: 1, metadata: {} }
  bot.activateBlock = activateBlock
  injectBed(bot)
  return bot
}

for (const version of bedrockTestedVersions) {
  describe(`bedrock ${version} sleeping`, function () {
    const unheard = []
    const onUnheard = err => unheard.push(err.message)
    const realSetTimeout = global.setTimeout
    let others
    beforeEach(function () {
      unheard.length = 0
      others = process.listeners('unhandledRejection')
      process.removeAllListeners('unhandledRejection')
      process.on('unhandledRejection', onUnheard)
      // The wait of 3 seconds, a hundred times as fast.
      global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms / 100, ...rest)
    })
    afterEach(function () {
      global.setTimeout = realSetTimeout
      process.removeListener('unhandledRejection', onUnheard)
      for (const listener of others) process.on('unhandledRejection', listener)
    })
    const later = ms => new Promise(resolve => realSetTimeout(resolve, ms))

    it('fails with the reason the bed could not be clicked, and only once', async function () {
      const bot = makeBot(async () => { throw new Error('it is out of sight') })
      await assert.rejects(bot.sleep(bed), /it is out of sight/)
      assert.strictEqual(bot.listenerCount('sleep'), 0)
      await later(60)
      assert.deepStrictEqual(unheard, [])
    })

    it('fails once when a slow click fails after the wait would have been over', async function () {
      const bot = makeBot(async () => { await later(60); throw new Error('the click was stopped') })
      await assert.rejects(bot.sleep(bed), /the click was stopped/)
      await later(60)
      assert.deepStrictEqual(unheard, [])
    })

    it('fails when the server does not put the bot in the bed', async function () {
      const bot = makeBot(async () => {})
      await assert.rejects(bot.sleep(bed), /did not sleep/)
      assert.strictEqual(bot.listenerCount('sleep'), 0)
      assert.deepStrictEqual(unheard, [])
    })

    it('is done once the bot lies in the bed, whether the server says so during the click or after it', async function () {
      const during = makeBot(async () => { during.emit('entitySleep', during.entity) })
      await during.sleep(bed)
      assert.strictEqual(during.isSleeping, true)
      const after = makeBot(async () => { realSetTimeout(() => after.emit('entitySleep', after.entity), 5) })
      await after.sleep(bed)
      assert.strictEqual(after.isSleeping, true)
      await later(60)
      assert.deepStrictEqual(unheard, [])
    })
  })
}
