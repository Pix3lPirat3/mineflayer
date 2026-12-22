const { Vec3 } = require('vec3')

module.exports = inject

function inject (bot) {
  const Chunk = bot.registry.blockStates ? require('prismarine-chunk')(bot.registry) : null
  const World = require('prismarine-world')(bot.registry)
  let world = new World(null).sync
  const chunks = new Map()
  const loadedChunks = new Set()
  const pendingSections = new Map()
  let dimension = 0
  let blockDataSupported = false
  let blockDataUnsupportedReason = 'Bedrock block registry data is unavailable'
  bot._bedrockWorldSupport = { supported: false, reason: blockDataUnsupportedReason }
  let listener
  let listenerRemove

  bot.world = world
  startListenerProxy()
  // Parse a Bedrock sign block-entity NBT into line arrays (front/back). Bedrock stores the text under FrontText.Text /
  // BackText.Text as a single '\n'-joined string.
  const signLines = (nbt) => {
    const root = (nbt && nbt.value) || nbt || {}
    const readSide = (side) => {
      const entry = root[side]
      if (!entry) return null
      const s = (entry && entry.value) || entry
      const textEntry = s && s.Text
      const txt = textEntry && (textEntry.value ?? textEntry)
      return typeof txt === 'string' ? txt.split('\n') : null
    }
    return { front: readSide('FrontText'), back: readSide('BackText') }
  }
  // blockAt attaches block.signText (Java parity) for signs, derived on demand from the stored block-entity NBT. Blocks
  // are rebuilt per read, so this is computed each time rather than persisted. Never let this throw - blockAt is critical.
  bot.blockAt = (position, extraInfos) => {
    const b = world.getBlock(position)
    try {
      if (b && /sign/.test(b.name || '')) {
        const nbt = bot.blockEntityAt ? bot.blockEntityAt(position) : null
        if (nbt) {
          const t = signLines(nbt)
          // prismarine-block defines a signText GETTER that reads block.blockEntity (absent on Bedrock and throws), so
          // shadow it with an own data property carrying the parsed lines. front/back are Bedrock-specific extras.
          Object.defineProperty(b, 'signText', { value: t.front, configurable: true, enumerable: true, writable: true })
          Object.defineProperty(b, 'frontText', { value: t.front, configurable: true, enumerable: true, writable: true })
          Object.defineProperty(b, 'backText', { value: t.back, configurable: true, enumerable: true, writable: true })
        }
      }
    } catch { /* leave signText unset if the NBT shape is unexpected */ }
    return b
  }
  bot.waitForChunksToLoad = waitForChunksToLoad

  // World-query helpers, matching the Java plugin's API. Pure reads over loaded chunks (no packets), so they are safe
  // on a server-authoritative Bedrock connection.
  function blockMatcher (matching) {
    if (typeof matching === 'function') return matching
    const wanted = Array.isArray(matching) ? matching : [matching]
    const ids = new Set()
    for (const m of wanted) {
      if (m == null) continue
      if (typeof m === 'number') ids.add(m)
      else if (typeof m === 'string') { const id = bot.registry.blocksByName[m.replace(/^minecraft:/, '')]?.id; if (id != null) ids.add(id) }
    }
    return (block) => !!block && block.name !== 'air' && ids.has(block.type)
  }

  let Block = null // made at the first search
  const airState = () => bot.registry.blocksByName.air.defaultState
  // The states a chunk section can hold, from its palette. A section never sent, or all air, isn't kept.
  const sectionStates = section => section?.palette?.[0]?.map(entry => entry.stateId) ?? [airState()]
  // A block with water in it holds the water in a second layer, and says so itself (getProperties().waterlogged),
  // which a block made from its state alone can't: such a block is always looked at.
  const holdsWater = section => section?.palette?.[1]?.some(entry => entry.stateId !== airState()) ?? false

  // Searched a chunk section at a time, the nearest first, as the Java plugin does: a section whose palette holds
  // nothing that matches is passed over whole, and of the others only the blocks of a matching state are made.
  // As on Java, a matching function is first asked about a block with no position, one of the palette.
  bot.findBlocks = (options = {}) => {
    const match = blockMatcher(options.matching)
    const point = (options.point || bot.entity.position).floored()
    const maxDistance = options.maxDistance || 16
    const count = options.count || 1
    Block ??= require('prismarine-block')(bot.registry)
    // How far the point is from the nearest block of a section, along one axis.
    const gap = (at, start) => Math.max(start - at, at - (start + 15), 0)
    const sections = []
    for (let cx = (point.x - maxDistance) >> 4; cx <= (point.x + maxDistance) >> 4; cx++) {
      for (let cz = (point.z - maxDistance) >> 4; cz <= (point.z + maxDistance) >> 4; cz++) {
        const column = world.getColumn(cx, cz)
        if (!column) continue
        const lowest = column.minCY ?? -(column.co ?? 0)
        const highest = column.maxCY ?? lowest + column.sections.length
        for (let cy = Math.max(lowest, (point.y - maxDistance) >> 4); cy <= Math.min(highest - 1, (point.y + maxDistance) >> 4); cy++) {
          const away = Math.hypot(gap(point.x, cx * 16), gap(point.y, cy * 16), gap(point.z, cz * 16))
          if (away <= maxDistance) sections.push({ cx, cy, cz, away, section: column.sections[cy - lowest] })
        }
      }
    }
    sections.sort((a, b) => a.away - b.away)

    const wanted = new Map() // state id -> whether a block of it can match
    const canMatch = stateId => {
      if (!wanted.has(stateId)) wanted.set(stateId, Boolean(match(Block.fromStateId(stateId, 0))))
      return wanted.get(stateId)
    }
    let found = []
    for (const { cx, cy, cz, away, section } of sections) {
      // Enough found, and none in this section or the ones after it is nearer than the last of them.
      if (found.length >= count && found[count - 1].distance <= away) break
      const wet = holdsWater(section)
      if (!wet && !sectionStates(section).some(canMatch)) continue
      let more = false
      for (let y = 0; y < 16; y++) {
        for (let z = 0; z < 16; z++) {
          for (let x = 0; x < 16; x++) {
            if (section && !canMatch(section.getBlockStateId(0, x, y, z)) && !(wet && section.getBlockStateId(1, x, y, z) !== airState())) continue
            const position = new Vec3(cx * 16 + x, cy * 16 + y, cz * 16 + z)
            const distance = position.distanceTo(point)
            if (distance > maxDistance) continue
            let block
            try { block = world.getBlock(position) } catch (e) { continue }
            if (block && match(block)) { found.push({ position, distance }); more = true }
          }
        }
      }
      if (more) {
        found.sort((a, b) => a.distance - b.distance)
        found = found.slice(0, count)
      }
    }
    return found.map(({ position }) => position)
  }

  bot.findBlock = (options = {}) => {
    const points = bot.findBlocks({ ...options, count: 1 })
    return points.length ? world.getBlock(points[0]) : null
  }

  // Line-of-sight test from the bot's eyes to a block, matching the Java plugin. Pure computation over loaded chunk
  // shapes, so it is safe on a server-authoritative connection.
  bot.canSeeBlock = (block) => {
    if (!block || !bot.entity) return false
    const headPos = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
    const range = headPos.distanceTo(block.position)
    const dir = block.position.offset(0.5, 0.5, 0.5).minus(headPos)
    const match = (inputBlock, iter) => {
      if (iter.intersect(inputBlock.shapes, inputBlock.position)) return true
      return block.position.equals(inputBlock.position)
    }
    const hit = world.raycast(headPos, dir.normalize(), range, match)
    return !!hit && hit.position.equals(block.position)
  }

  bot._client.on('start_game', packet => {
    dimension = normalizeDimension(packet.dimension)
    blockDataUnsupportedReason = blockDataSupportReason(packet)
    blockDataSupported = blockDataUnsupportedReason === null
    updateWorldSupport()
  })

  bot._client.on('level_chunk', packet => {
    decodeLevelChunk(packet).catch(disableBlockData)
  })

  bot._client.on('subchunk', packet => {
    decodeSubChunks(packet).catch(disableBlockData)
  })

  bot._client.on('update_block', packet => {
    const position = packet.position ?? packet.coordinates
    const layer = packet.layer ?? packet.storage ?? 0
    if (position && layer === 0) updateBlock(position, packet.block_runtime_id)
  })

  bot._client.on('update_block_synced', packet => {
    if (packet.position && (packet.layer ?? 0) === 0) updateBlock(packet.position, packet.block_runtime_id)
  })

  bot._client.on('update_subchunk_blocks', packet => {
    for (const update of packet.blocks || []) updateBlock(update.position, update.runtime_id)
  })

  bot._client.on('block_entity_data', packet => {
    const column = packet.position && getColumnAt(packet.position)
    if (!column) return
    column.setBlockEntity(localPosition(packet.position), packet.nbt)
    // Mirror the Java 'blockEntityData' event (the block whose block-entity NBT the server just sent).
    try { const b = bot.blockAt(new Vec3(packet.position.x, packet.position.y, packet.position.z)); if (b) bot.emit('blockEntityData', b) } catch {}
  })

  // Read the block-entity NBT the server has sent for a block (signs, chests, ...), or null if none is known.
  bot.blockEntityAt = (posOrBlock) => {
    const p = posOrBlock && posOrBlock.position ? posOrBlock.position : posOrBlock
    if (!p) return null
    const column = getColumnAt(p)
    if (!column || typeof column.getBlockEntity !== 'function') return null
    return column.getBlockEntity(localPosition(p)) || null
  }

  // Set a sign's text on Bedrock. The client owns sign text: it sends the sign block-entity NBT via block_entity_data
  // with the new FrontText/BackText.Text; the server accepts it and echoes it to nearby clients. text may contain '\n'
  // for multiple lines. Verified live on BDS 1.26.45 (the echoed block_entity_data carries the new text back).
  bot.updateSign = (block, text, back = false) => {
    if (!block || !block.position) throw new Error('updateSign: a sign block with a position is required')
    // Java-parity validation: a sign is at most 4 lines of 45 characters each (the server truncates/rejects beyond that).
    const lines = String(text ?? '').split('\n')
    if (lines.length > 4) throw new Error('updateSign: a sign has at most 4 lines')
    if (lines.some(l => l.length > 45)) throw new Error('updateSign: each sign line is at most 45 characters')
    const pos = { x: Math.floor(block.position.x), y: Math.floor(block.position.y), z: Math.floor(block.position.z) }
    const side = (t) => ({
      type: 'compound',
      value: {
        FilteredText: { type: 'string', value: '' },
        HideGlowOutline: { type: 'byte', value: 0 },
        IgnoreLighting: { type: 'byte', value: 0 },
        PersistFormatting: { type: 'byte', value: 1 },
        SignTextColor: { type: 'int', value: -16777216 },
        Text: { type: 'string', value: t },
        TextOwner: { type: 'string', value: '' }
      }
    })
    const nbt = {
      type: 'compound',
      name: '',
      value: {
        BackText: side(back ? text : ''),
        BlockEntityVersion: { type: 'int', value: 0 },
        FrontText: side(back ? '' : text),
        IsWaxed: { type: 'byte', value: 0 },
        LockedForEditingBy: { type: 'long', value: -1n },
        id: { type: 'string', value: 'Sign' },
        x: { type: 'int', value: pos.x },
        y: { type: 'int', value: pos.y },
        z: { type: 'int', value: pos.z }
      }
    }
    bot._client.queue('block_entity_data', { position: pos, nbt })
  }

  bot._client.on('change_dimension', packet => {
    dimension = normalizeDimension(packet.dimension)
    resetWorld()
  })

  async function decodeLevelChunk (packet) {
    if (!blockDataSupported) return
    const key = chunkKey(packet.x, packet.z)
    const column = getOrCreateColumn(packet.x, packet.z)
    // Bedrock 1.18+ can defer subchunks: a NEGATIVE sub_chunk_count is the subchunk-request mode (-1 LIMITED, where
    // highest_subchunk_count is the count; -2 LIMITLESS, where the client requests the dimension's whole vertical range).
    // Older/1.26 fresh worlds send sub_chunk_count >= 0 (full payload) or the 0-with-highest form. Treating -2 as a literal
    // count (the previous `=== 0`-only check) meant networkDecodeNoCache(payload, -2) decoded nothing and no subchunks were
    // ever requested, so 1.19.80-1.21.x worlds came through as all-air.
    const requestMode = packet.sub_chunk_count < 0
    const polling = requestMode || (packet.highest_subchunk_count != null && packet.sub_chunk_count === 0)

    if (packet.cache_enabled) {
      throw new Error('Cached Bedrock chunks are not supported yet')
    }

    if (!polling) {
      column.networkDecodeNoCache(packet.payload, packet.sub_chunk_count)
      world.setColumn(packet.x, packet.z, column)
      loadedChunks.add(key)
      pendingSections.delete(key)
      return
    }

    let sectionCount
    if (packet.sub_chunk_count === -2) {
      // LIMITLESS: highest_subchunk_count is not the count here; request the full dimension height in sections.
      const height = (bot.game && bot.game.height) || 384
      sectionCount = Math.ceil(height / 16)
    } else {
      sectionCount = packet.highest_subchunk_count // LIMITED (-1) or the 0-with-highest legacy form
    }
    if (!Number.isInteger(sectionCount) || sectionCount < 0 || sectionCount > 256) {
      throw new Error(`Invalid Bedrock subchunk count: ${sectionCount}`)
    }

    const minimumSection = Math.floor(bot.game.minY / 16)
    const sections = new Set(Array.from({ length: sectionCount }, (_, index) => minimumSection + index))
    pendingSections.set(key, sections)
    if (sections.size === 0) {
      loadedChunks.add(key)
      return
    }

    bot._client.queue('subchunk_request', {
      dimension: packet.dimension ?? dimension,
      origin: { x: packet.x, y: minimumSection, z: packet.z },
      requests: [...sections].map(sectionY => ({ x: 0, y: sectionY - minimumSection, z: 0 }))
    })
  }

  async function decodeSubChunks (packet) {
    if (!blockDataSupported) return
    for (const entry of packet.entries || []) {
      const chunkX = packet.origin.x + entry.dx
      const sectionY = packet.origin.y + entry.dy
      const chunkZ = packet.origin.z + entry.dz
      const key = chunkKey(chunkX, chunkZ)
      const column = getOrCreateColumn(chunkX, chunkZ)

      if (entry.result === 'success' || entry.result === 1) {
        if (packet.cache_enabled) throw new Error('Cached Bedrock subchunks are not supported yet')
        if (!entry.payload) throw new Error(`Bedrock subchunk ${chunkX},${sectionY},${chunkZ} has no payload`)
        await column.networkDecodeSubChunkNoCache(sectionY, entry.payload)
        // Commit the column PROGRESSIVELY: in LIMITLESS (-2) mode the server sends only the sections that exist (far
        // fewer than requested), so pendingSections never reaches 0 and waiting for it would leave the world empty.
        // Setting the column each time a section decodes makes blocks visible as they arrive (idempotent - same ref).
        world.setColumn(chunkX, chunkZ, column)
        loadedChunks.add(key)
      } else if (entry.result !== 'success_all_air' && entry.result !== 6) {
        continue
      }

      const pending = pendingSections.get(key)
      pending?.delete(sectionY)
      if (pending?.size === 0) {
        pendingSections.delete(key)
        world.setColumn(chunkX, chunkZ, column)
        loadedChunks.add(key)
      }
    }
  }

  function getOrCreateColumn (chunkX, chunkZ) {
    const key = chunkKey(chunkX, chunkZ)
    let column = chunks.get(key)
    if (column) return column
    column = new Chunk({ x: chunkX, z: chunkZ })
    chunks.set(key, column)
    return column
  }

  function updateBlock (position, runtimeId) {
    if (!blockDataSupported) return
    const point = new Vec3(position.x, signedCoordinate(position.y), position.z)
    const column = getColumnAt(point)
    const block = bot.registry.blocksByRuntimeId?.[runtimeId]
    if (!column) return
    if (!block) {
      if (bot._bedrockWorldSupport) bot._bedrockWorldSupport.lastWarning = `Unknown block runtime ID ${runtimeId}`
      bot.emit('blockUpdateError', point, runtimeId)
      return
    }
    if (world.getColumnAt(point)) world.setBlockStateId(point, block.stateId)
    else column.setBlockStateId(localPosition(point), block.stateId)
  }

  function waitForChunksToLoad () {
    const center = bot.entity.position
    const expected = new Set()
    for (let x = -2; x <= 2; x++) {
      for (let z = -2; z <= 2; z++) {
        expected.add(chunkKey(Math.floor(center.x / 16) + x, Math.floor(center.z / 16) + z))
      }
    }
    for (const key of loadedChunks) expected.delete(key)
    if (expected.size === 0) return Promise.resolve()

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        clearInterval(interval)
        reject(new Error(`Timeout waiting for ${expected.size} Bedrock chunks to load`))
      }, 10000)
      const interval = setInterval(() => {
        for (const key of loadedChunks) expected.delete(key)
        if (expected.size !== 0) return
        clearTimeout(timeout)
        clearInterval(interval)
        resolve()
      }, 50)
    })
  }

  function startListenerProxy () {
    if (listener) {
      bot.off('newListener', listener)
      bot.off('removeListener', listenerRemove)
    }
    for (const event of ['blockUpdate', 'chunkColumnLoad', 'chunkColumnUnload']) {
      world.on(event, (...args) => bot.emit(event, ...args))
    }
    const blockUpdate = /^blockUpdate:\(-?\d+, -?\d+, -?\d+\)$/
    listener = (event, handler) => {
      if (blockUpdate.test(event)) world.on(event, handler)
    }
    listenerRemove = (event, handler) => {
      if (blockUpdate.test(event)) world.off(event, handler)
    }
    bot.on('newListener', listener)
    bot.on('removeListener', listenerRemove)
  }

  function blockDataSupportReason (packet) {
    if (!Chunk) return 'minecraft-data has no block registry for this version'
    if (!bot.registry.blocksByRuntimeId) return 'prismarine-registry did not create a runtime block table'
    if (!packet.block_network_ids_are_hashes) return null
    if (!bot.registry.supportFeature('blockHashes')) return 'minecraft-data does not mark this hashed-runtime version'
    // With hashed runtime ids the block index tables are keyed by the state hash, so blocksByStateId (not the
    // index-ordered blockStates array) is the correct lookup for a block's default state.
    const table = bot.registry.blocksByStateId
    const aligned = Object.values(bot.registry.blocksByName).every(block => {
      return table[block.defaultState]?.name === block.name
    })
    return aligned ? null : 'minecraft-data blockStates and blocksByStateId are misaligned'
  }

  function disableBlockData (error) {
    if (!blockDataSupported) return
    blockDataSupported = false
    blockDataUnsupportedReason = error.message
    resetWorld()
    bot._warn(`Bedrock block data is unavailable for ${bot.version}: ${error.message}`)
  }

  function updateWorldSupport () {
    bot._bedrockWorldSupport = {
      supported: blockDataSupported,
      reason: blockDataUnsupportedReason
    }
  }

  function getColumnAt (position) {
    return world.getColumnAt(position) || chunks.get(chunkKey(Math.floor(position.x / 16), Math.floor(position.z / 16)))
  }

  function resetWorld () {
    for (const key of loadedChunks) {
      const [chunkX, chunkZ] = key.split(',').map(Number)
      world.unloadColumn(chunkX, chunkZ)
    }
    chunks.clear()
    loadedChunks.clear()
    pendingSections.clear()
    world = new World(null).sync
    bot.world = world
    updateWorldSupport()
    startListenerProxy()
  }
}

function chunkKey (x, z) {
  return `${x},${z}`
}

function localPosition (position) {
  return new Vec3(position.x & 15, signedCoordinate(position.y), position.z & 15)
}

function signedCoordinate (value) {
  return value > 0x7fffffff ? value - 0x100000000 : value
}

function normalizeDimension (value) {
  if (typeof value === 'number') return value
  if (value === 'nether' || value === 'the_nether' || value === 'minecraft:nether') return 1
  if (value === 'end' || value === 'the_end' || value === 'minecraft:end') return 2
  return 0
}
