/* eslint-env mocha */
// The calls that open a block for themselves (craft at a table, smelt, openStation, openBlock and the like) wait for
// bot.openContainer. It hands back a promise, and one that fails is the call's own failure: left alone, it is an
// unhandled rejection, which ends the Node process. Mock bot, no server.
const assert = require('assert')
const { EventEmitter } = require('events')
const { bedrockTestedVersions } = require('../../lib/version')

const plugins = ['crafting', 'furnace', 'stations', 'parity'].map(name => require(`../../lib/bedrock_plugins/${name}`))

function makeBot (openContainer) {
  const bot = new EventEmitter()
  bot.registry = { itemsByName: {} }
  bot.inventory = { slots: new Array(46).fill(null), items: () => [], updateSlot: () => {} }
  bot._client = new EventEmitter()
  bot._client.write = () => {}
  bot.currentWindow = null
  bot.openContainer = openContainer
  for (const inject of plugins) inject(bot)
  return bot
}

const block = { name: 'crafting_table', position: { x: 1, y: 64, z: 1 } }
const recipe = { id: 1, type: 'shaped', width: 1, height: 1, result: { type: 5, count: 1 }, ingredients: [], shape: [], requiresTable: true }

for (const version of bedrockTestedVersions) {
  describe(`bedrock ${version} opening a block`, function () {
    const unheard = []
    const onUnheard = err => unheard.push(err.message)
    let others
    beforeEach(function () {
      unheard.length = 0
      others = process.listeners('unhandledRejection')
      process.removeAllListeners('unhandledRejection')
      process.on('unhandledRejection', onUnheard)
    })
    afterEach(function () {
      process.removeListener('unhandledRejection', onUnheard)
      for (const listener of others) process.on('unhandledRejection', listener)
    })

    const calls = {
      craft: bot => bot.craft(recipe, 1, block),
      smelt: bot => bot.smelt(block, 'raw_iron', 'coal'),
      openBlock: bot => bot.openBlock(block)
    }
    for (const [name, call] of Object.entries(calls)) {
      it(`${name} fails with the reason the block did not open`, async function () {
        const bot = makeBot(async () => { throw new Error('it is out of reach') })
        await assert.rejects(call(bot), /it is out of reach/)
        await new Promise(resolve => setImmediate(resolve))
        assert.deepStrictEqual(unheard, [])
      })
    }

    it('openStation answers null for a block that did not open', async function () {
      const bot = makeBot(async () => { throw new Error('it is out of reach') })
      assert.strictEqual(await bot.openStation(block, 50), null)
      assert.deepStrictEqual(unheard, [])
    })

    it('openBlock hands back the window, whether it is there before openContainer is done or after', async function () {
      const window = { id: 3, type: 'container' }
      const before = makeBot(async () => { before.currentWindow = window })
      assert.strictEqual(await before.openBlock(block), window)
      const after = makeBot(async () => { setTimeout(() => { after.currentWindow = window }, 20) })
      assert.strictEqual(await after.openBlock(block), window)
    })
  })
}
