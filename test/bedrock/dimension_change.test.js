/* eslint-env mocha */
// Offline test for the end of a dimension change. The server takes up the player's movement again once the client says
// it is there, and the client says so when it has the land it stands on.
const assert = require('assert')
const { EventEmitter } = require('events')
const registryLoader = require('prismarine-registry')
const injectBlocks = require('../../lib/bedrock_plugins/blocks')

function makeBot (version) {
  const registry = registryLoader('bedrock_' + version)
  const bot = new EventEmitter()
  const sent = []
  Object.assign(bot, { registry, version, _warn: () => {}, entity: { id: 7 }, sent })
  bot._client = Object.assign(new EventEmitter(), { queue: (name, params) => sent.push({ name, params }) })
  injectBlocks(bot)
  const Chunk = require('prismarine-chunk')(registry)
  bot.landArrives = (x, z) => bot.world.setColumn(x, z, new Chunk({ x, z }))
  return bot
}
const change = (position, dimension = 1) => ({ dimension, position, respawn: false })
const answers = bot => bot.sent.filter(({ name, params }) => name === 'player_action' && params.action === 'dimension_change_ack')

for (const version of ['1.21.70', '1.26.45']) {
  describe(`bedrock ${version} dimension change`, function () {
    it('is answered once, when the column the player is put in has come', function () {
      const bot = makeBot(version)
      bot._client.emit('change_dimension', change({ x: -3.5, y: 70, z: 20.5 }))
      assert.deepStrictEqual(answers(bot), [], 'nothing has come yet')
      bot.landArrives(0, 0)
      assert.deepStrictEqual(answers(bot), [], 'another column')
      bot.landArrives(-1, 1)
      bot.landArrives(-1, 1) // the same column again, with its next section
      assert.strictEqual(answers(bot).length, 1)
      assert.strictEqual(Number(answers(bot)[0].params.runtime_entity_id), 7)
    })

    it('is answered each time, there and back', function () {
      const bot = makeBot(version)
      for (const dimension of [1, 0]) {
        bot._client.emit('change_dimension', change({ x: 0.5, y: 70, z: 0.5 }, dimension))
        bot.landArrives(0, 0)
      }
      assert.strictEqual(answers(bot).length, 2)
    })

    it('is all that is answered: land that comes with no change says nothing', function () {
      const bot = makeBot(version)
      bot.landArrives(0, 0)
      assert.deepStrictEqual(bot.sent, [])
    })
  })
}
