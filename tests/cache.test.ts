import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { DEFAULT_TTL, WARM_TEXT, cacheCells, cacheClock, cacheHints, cacheLine, cacheNotice, cachePhase, cacheRates, cacheWord, hasLapsedActions, judgePause, keepPauses, learnedTtl, nextChange, saneReply } from '../hooks/cache'
import { CACHE_BAR_MIN_PX, CACHE_BAR_PX, fit, told, widthOf } from '../hooks/fit'
import type { Wish } from '../hooks/fit'
import { beneathBand, TYPED, openCard } from './kit'

// Warn before the prompt cache lapses: the time it lasts is learned from the
// pauses themselves, as the first response after each says what it read.

const MINUTE = 60_000
const read = (cacheRead: number, input = 2000, cacheWrite = 0) => ({ input, output: 100, cacheRead, cacheWrite })

test('a pause is kept where the next turn read most of its input from the cache, lapsed where it read little', () => {
  expect(judgePause(4 * MINUTE, 140_000, read(138_000), 10)).toEqual({ gap: 4 * MINUTE, isKept: true, at: 10 })
  expect(judgePause(7 * MINUTE, 140_000, read(1000, 2000, 139_000), 10)).toEqual({ gap: 7 * MINUTE, isKept: false, at: 10 })
  // A share between says neither.
  expect(judgePause(5 * MINUTE, 140_000, read(50_000, 2000, 90_000), 10)).toBeNull()
  // A small context says little; a context that shrank was compacted or cleared.
  expect(judgePause(5 * MINUTE, 8000, read(0, 8000), 10)).toBeNull()
  expect(judgePause(5 * MINUTE, 140_000, read(0, 30_000), 10)).toBeNull()
})

test('the cache lasts 5 minutes or an hour: the one the pauses kept and lapsed leave room for', () => {
  const pauses = [
    { gap: 2 * MINUTE, isKept: true, at: 1 },
    { gap: 4.5 * MINUTE, isKept: true, at: 2 },
    { gap: 6 * MINUTE, isKept: false, at: 3 },
    { gap: 12 * MINUTE, isKept: false, at: 4 },
    // A lapse under a kept pause was something else: a change early in the
    // conversation, not the time.
    { gap: 1 * MINUTE, isKept: false, at: 5 },
  ]

  // Kept through 4m30s, lapsed after 6m: the 5 minutes.
  expect(learnedTtl(pauses)).toEqual({ ttl: 5 * MINUTE, isLearned: true, source: 'learned', kept: 4.5 * MINUTE, pauses: 5 })
  // Kept through 4m30s and no lapse: it may be either, so the default hour.
  expect(learnedTtl(pauses.filter(({ isKept }) => isKept))).toEqual({ ttl: 60 * MINUTE, isLearned: false, source: 'default', kept: 4.5 * MINUTE, pauses: 2 })
  expect(learnedTtl([])).toEqual({ ttl: 60 * MINUTE, isLearned: false, source: 'default', kept: 0, pauses: 0 })
  // This machine's: kept through 24m, lapsed after 4h31m. The hour, not 4h31m.
  const hour = [
    { gap: 24.2 * MINUTE, isKept: true, at: 1 },
    { gap: 271.4 * MINUTE, isKept: false, at: 2 },
  ]

  expect(learnedTtl(hour).ttl).toBe(60 * MINUTE)
  // Kept through 24m alone rules out the 5 minutes already.
  expect(learnedTtl(hour.slice(0, 1)).ttl).toBe(60 * MINUTE)
  // A range that holds both is the shorter: a warning early beats one late.
  expect(learnedTtl([{ gap: 3 * MINUTE, isKept: true, at: 1 }, { gap: 90 * MINUTE, isKept: false, at: 2 }]).ttl).toBe(5 * MINUTE)
  // One that holds neither keeps its own end.
  expect(learnedTtl([{ gap: 10 * MINUTE, isKept: true, at: 1 }, { gap: 20 * MINUTE, isKept: false, at: 2 }]).ttl).toBe(20 * MINUTE)
  expect(learnedTtl([{ gap: 70 * MINUTE, isKept: true, at: 1 }])).toMatchObject({ ttl: 60 * MINUTE, isLearned: false })
})

test('with no pause yet the cache lasts the default hour; the first short lapse replaces it with 5 minutes', () => {
  expect(DEFAULT_TTL).toBe(60 * MINUTE)
  expect(learnedTtl([])).toMatchObject({ ttl: DEFAULT_TTL, isLearned: false })
  // A lapse after 7 minutes, nothing kept before it: the 5 minutes, learned.
  expect(learnedTtl([{ gap: 7 * MINUTE, isKept: false, at: 1 }])).toEqual({ ttl: 5 * MINUTE, isLearned: true, source: 'learned', kept: 0, pauses: 1 })
  // One under 5 minutes keeps its own end.
  expect(learnedTtl([{ gap: 3 * MINUTE, isKept: false, at: 1 }])).toMatchObject({ ttl: 3 * MINUTE, isLearned: true })
  // A pause past the 5 minutes that kept the cache settles the hour.
  expect(learnedTtl([{ gap: 12 * MINUTE, isKept: true, at: 1 }])).toMatchObject({ ttl: 60 * MINUTE, isLearned: true })
  // The default prices a write at the hour's rate, as an hour learned does.
  expect(cacheRates(null, learnedTtl([]).ttl).write).toBe(2)
  expect(cacheRates(null, 5 * MINUTE).write).toBe(1.25)
})

test('fifty pauses are kept, the latest', () => {
  const many = Array.from({ length: 60 }, (_, at) => ({ gap: MINUTE, isKept: true, at }))

  expect(keepPauses(many.slice(0, 59), many[59]!).map(({ at }) => at)).toEqual(many.slice(10).map(({ at }) => at))
})

test('the band says nothing just after a turn, counts down calm, warns near the end, and says when it lapsed', () => {
  const ttl = 5 * MINUTE

  expect(cachePhase(10_000, ttl)).toBeNull()
  expect(cachePhase(60_000, null)).toBeNull()
  expect(cachePhase(60_000, ttl)).toEqual({ phase: 'calm', left: 4 * MINUTE })
  expect(cachePhase(3.5 * MINUTE, ttl)).toEqual({ phase: 'near', left: 1.5 * MINUTE })
  expect(cachePhase(6 * MINUTE, ttl)).toEqual({ phase: 'gone', left: 0 })
  // A cache of two minutes is near for its last 40%.
  expect(cachePhase(80_000, 2 * MINUTE)?.phase).toBe('near')
  expect(cachePhase(60_000, 2 * MINUTE)?.phase).toBe('calm')

  expect(cacheWord({ phase: 'calm', left: 4 * MINUTE + 50_000 }, 148_000)).toBe('cache 4m')
  expect(cacheWord({ phase: 'near', left: 90_000 }, 148_000)).toBe('cache lapses in 1m30s')
  expect(cacheWord({ phase: 'near', left: 45_000 }, 148_000)).toBe('cache lapses in 45s')
  expect(cacheWord({ phase: 'gone', left: 0 }, 148_000)).toBe('cache lapsed · next turn re-reads 148k')
  expect(cacheWord({ phase: 'gone', left: 0 }, null)).toBe('cache lapsed')
})

test('before the lapse the crab offers a way out: compact a large context, keep a small one warm', () => {
  const keys = (context: number | null) => (cacheNotice(90_000, 5 * MINUTE, context).choices ?? []).map(({ key }) => key)

  expect(keys(148_000)).toEqual(['compact', 'warm', 'lapse'])
  expect(cacheNotice(90_000, 5 * MINUTE, 148_000).text).toBe("Leaving? Compact now while it's cached: the next turn re-reads a summary, not 148k.")
  expect(keys(30_000)).toEqual(['warm', 'lapse', 'compact'])
  expect(keys(null)).toEqual(['warm', 'lapse', 'compact'])

  // Once lapsed, the band's ways out stand for a large context alone.
  expect(hasLapsedActions({ phase: 'gone' }, 140_000)).toBe(true)
  expect(hasLapsedActions({ phase: 'gone' }, 30_000)).toBe(false)
  expect(hasLapsedActions({ phase: 'near' }, 140_000)).toBe(false)
  expect(hasLapsedActions(null, 140_000)).toBe(false)

  // Each says what it costs at the API's price, in tokens at the full input
  // price: where the cache's time is not learned yet, an hour's write.
  expect(cacheHints(148_000).lapse).toBe('Nothing is sent. Your next turn writes 148k to the cache again (about 296k at full price).')
  expect(cacheHints(148_000).why).toContain('20 times a cached step')
  expect(cacheHints(null).lapse).toBe('Nothing is sent. Your next turn writes the context to the cache again.')
  expect(cacheNotice(90_000, 5 * MINUTE, 148_000).choices?.every(({ hint }) => typeof hint === 'string')).toBe(true)
})

test("a cache read is priced by the model's own rate, a write by how long the cache lasts", () => {
  // Opus 5.5 and Sonnet 5.5 read at a twentieth, by id, display name or a
  // context-window suffix alike.
  expect(cacheRates('claude-sonnet-5-5', 60 * MINUTE)).toEqual({ read: 0.05, write: 2 })
  expect(cacheRates('claude-sonnet-5-5', 5 * MINUTE)).toEqual({ read: 0.05, write: 1.25 })
  expect(cacheRates('Claude Sonnet 5.5', null)).toEqual({ read: 0.05, write: 2 })
  expect(cacheRates('claude-opus-5-5', 60 * MINUTE)).toEqual({ read: 0.05, write: 2 })
  expect(cacheRates('claude-opus-5-5[1m]', 60 * MINUTE)).toEqual({ read: 0.05, write: 2 })
  // Mythos 5.2 reads as Fable 5.2 does; Opus 5.6 and Sonnet 5.6 as 5.5
  // (the pricing page, 2026-12-22).
  expect(cacheRates('claude-mythos-5-2', 60 * MINUTE)).toEqual({ read: 0.025, write: 2 })
  expect(cacheRates('claude-opus-5-6', 60 * MINUTE)).toEqual({ read: 0.05, write: 2 })
  expect(cacheRates('claude-opus-5-6[1m]', 60 * MINUTE)).toEqual({ read: 0.05, write: 2 })
  expect(cacheRates('claude-sonnet-5-6', 5 * MINUTE)).toEqual({ read: 0.05, write: 1.25 })
  expect(cacheRates('Claude Sonnet 5.6', null)).toEqual({ read: 0.05, write: 2 })
  expect(cacheRates('Claude Fable 5.1', null)).toEqual({ read: 0.025, write: 2 })
  expect(cacheRates('claude-mythos-5-1', 60 * MINUTE)).toEqual({ read: 0.025, write: 2 })
  // Haiku 5.5, Fable 5 and a model not known read at the usual tenth; no
  // model yet, the usual tenth too.
  expect(cacheRates('claude-haiku-5-5', 5 * MINUTE)).toEqual({ read: 0.1, write: 1.25 })
  expect(cacheRates('claude-fable-5', 60 * MINUTE)).toEqual({ read: 0.1, write: 2 })
  expect(cacheRates('some-other-model', 60 * MINUTE)).toEqual({ read: 0.1, write: 2 })
  expect(cacheRates(null, null)).toEqual({ read: 0.1, write: 2 })

  const short = cacheHints(148_000, { rates: cacheRates('claude-haiku-5-5', 5 * MINUTE) })

  expect(short.lapse).toBe('Nothing is sent. Your next turn writes 148k to the cache again (about 185k at full price).')
  expect(short.why).toContain('12 times a cached step')
  expect(short.compact).toContain('read at a tenth of the price')

  const sonnet = cacheHints(148_000, { rates: cacheRates('claude-sonnet-5-5', 5 * MINUTE) })

  expect(sonnet.why).toContain('25 times a cached step')
  expect(sonnet.compact).toContain('read at a twentieth of the price')
  expect(sonnet.warm).toContain('(about 7.4k at full price)')
  expect(cacheHints(148_000, { rates: cacheRates('claude-opus-5-5', 60 * MINUTE) }).why).toContain('40 times a cached step')
  expect(cacheHints(148_000, { rates: cacheRates('claude-opus-5-5', 60 * MINUTE) }).compact).toContain('read at a twentieth of the price')

  const fable = cacheHints(148_000, { rates: cacheRates('claude-fable-5-1', 60 * MINUTE) })

  expect(fable.why).toContain('80 times a cached step')
  expect(fable.compact).toContain('read at a fortieth of the price')
  expect(fable.warm).toContain('(about 3.7k at full price)')
  // A resumed session's own dollars go beside a write's tokens.
  expect(cacheHints(148_000, { usd: 4.01 }).gone).toContain('(about 296k at full price, $4.01 at API price)')
})

test('the pane says what was learned, or that the hour is the default until a pause says otherwise', () => {
  expect(cacheLine({ ttl: 5 * MINUTE, isLearned: true, source: 'learned', kept: 4.5 * MINUTE, pauses: 9 })).toBe('cache lapses after ~5m idle · learned from 9 pauses')
  expect(cacheLine({ ttl: 60 * MINUTE, isLearned: false, source: 'default', kept: 2 * MINUTE, pauses: 3 })).toBe(
    'cache lapses after ~1h idle · the default until a pause says otherwise · kept through 2m so far, 3 pauses',
  )
  expect(cacheLine({ ttl: 60 * MINUTE, isLearned: true, source: 'learned', kept: 24 * MINUTE, pauses: 42 })).toBe('cache lapses after ~1h idle · learned from 42 pauses')
  expect(cacheLine({ ttl: 271 * MINUTE, isLearned: true, source: 'learned', kept: 24 * MINUTE, pauses: 42 })).toBe('cache lapses after ~4h31m idle · learned from 42 pauses')
  expect(cacheLine(learnedTtl([]))).toBe('cache lapses after ~1h idle · the default until a pause says otherwise')
})

test('the time the last reply set wins over the pauses and the default; one it cannot hold is passed over', () => {
  const lapsedShort = [{ gap: 7 * MINUTE, isKept: false, at: 1 }]

  // The reply says the hour though the pauses taught 5 minutes: the reply.
  expect(learnedTtl(lapsedShort, { ttl: 60 * MINUTE, at: 9 })).toEqual({ ttl: 60 * MINUTE, isLearned: true, source: 'reply', kept: 0, pauses: 1 })
  // The reply says 5 minutes where nothing was learned yet.
  expect(learnedTtl([], { ttl: 5 * MINUTE, at: 9 })).toMatchObject({ ttl: 5 * MINUTE, isLearned: true, source: 'reply' })
  // No reply read: the pauses, then the default.
  expect(learnedTtl(lapsedShort, null)).toMatchObject({ ttl: 5 * MINUTE, source: 'learned' })
  expect(learnedTtl([], null)).toMatchObject({ ttl: 60 * MINUTE, source: 'default' })
  // A time that is neither of the cache's two, or no time at all, is no reply.
  expect(learnedTtl(lapsedShort, { ttl: 20 * MINUTE, at: 9 }).source).toBe('learned')
  expect(saneReply({ ttl: 60 * MINUTE, at: 9 })).toEqual({ ttl: 60 * MINUTE, at: 9 })
  expect(saneReply({ ttl: 20 * MINUTE, at: 9 })).toBeNull()
  expect(saneReply({ ttl: 60 * MINUTE })).toBeNull()
  expect(saneReply(null)).toBeNull()
  expect(saneReply('{"ttl":3600000}')).toBeNull()
  // The pane says where the time came from.
  expect(cacheLine(learnedTtl(lapsedShort, { ttl: 60 * MINUTE, at: 9 }))).toBe('cache lapses after ~1h idle · as the last reply set it')
  expect(cacheLine(learnedTtl([], { ttl: 5 * MINUTE, at: 9 }))).toBe('cache lapses after ~5m idle · as the last reply set it')
})

// In the session.

const SITE = { scroll: { offset: 0, bodyRows: 10 }, view: {} }
const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 140, ...SITE },
} as const
const usage = (input: number, cacheRead: number, cacheWrite: number) => ({
  model: 'm',
  input_tokens: input,
  output_tokens: 100,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
})
const world = (on: On, stored: Record<string, unknown> = {}) => {
  const kept = new Map(Object.entries(stored))
  const clock = mock.clock(on, { now: new Date(2026, 9, 16, 12, 0).getTime() })
  const answers = new Map<number, ReturnType<typeof usage>>()

  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => {
    kept.set(e.key, JSON.parse(JSON.stringify(e.value)))

    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000 }, rateLimits: [] } }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  beneathBand(on)
  on('turn.step', async function* (_, e) {
    const used = answers.get(e.index) ?? usage(2000, 0, 0)

    yield { kind: 'stop', stopReason: 'end_turn', usage: used } as never

    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: used }
  })
  const step = async (turnId: string, index: number, used: ReturnType<typeof usage>) => {
    answers.set(index, used)

    const stream = $step(turnId, index)
    let next = await stream.next()

    while (next.done !== true) {
      next = await stream.next()
    }
  }
  let $step: (turnId: string, index: number) => AsyncGenerator<unknown, unknown> = () => {
    throw new Error('unset')
  }

  return {
    kept,
    clock,
    step,
    bind: (run: (turnId: string, index: number) => AsyncGenerator<unknown, unknown>) => {
      $step = run
    },
  }
}
const measure = (tokens: number, window = 200000) => ({
  context: { window, tokens, percent: Math.round((tokens / window) * 100) },
  rateLimits: [],
  changed: ['context' as const],
})
const done = (turnId: string) =>
  ({
    answer: '',
    durationMs: 1,
    isAborted: false,
    reason: 'answer',
    turnId,
    usage: { model: 'm', input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }) as const
const words = async (ui: { findAll: (query: { type: 'Text' }) => Promise<readonly { text: string; props: Record<string, unknown> }[]> }) =>
  await ui.findAll({ type: 'Text' })

test('the session learns the cache from its pauses, and the band counts down to the lapse', { timeoutMs: 20_000 }, async ($, on) => {
  const { kept, clock, step, bind } = world(on)

  bind((turnId, index) => $.turn.step({ turnId, index, model: 'm', messageCount: 3 } as never))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure(measure(140_000))
  await $.turn.complete(done('t1'))

  // A pause of 4 minutes, the cache kept; then one of 7, the cache lapsed.
  await clock.advance(4 * MINUTE)
  await step('t2', 0, usage(2000, 138_000, 0))
  await $.turn.complete(done('t2'))
  await clock.advance(7 * MINUTE)
  await step('t3', 0, usage(2000, 0, 138_000))
  await $.turn.complete(done('t3'))
  expect(kept.get('cachePauses')).toMatchObject([
    { gap: 4 * MINUTE, isKept: true },
    { gap: 7 * MINUTE, isKept: false },
  ])

  // Now idle: the band counts down from what was learned, the 5 minutes
  // that kept through 4 and lapsed after 7.
  await clock.advance(2 * MINUTE)

  const calm = await words(await $.ui.mount({ plugin: 'token-usage', surface: 'terminal', ...BAND }))
  const said = calm.find(({ text }) => text.startsWith('cache '))

  expect(said?.text).toBe('cache 03:00')
  expect(said?.props.color).toBe('success')

  await clock.advance(2 * MINUTE)

  const near = await words(await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND }))
  const warned = near.find(({ text }) => text.startsWith('cache '))

  expect(warned?.text).toBe('cache 01:00')
  expect(warned?.props.color).toBe('warning')

  await clock.advance(2 * MINUTE)

  const lapsed = await $.ui.mount({ plugin: 'token-usage', surface: 'terminal', ...BAND, requestId: 'b2' } as never)
  const gone = await words(lapsed)

  expect(gone.find(({ text }) => text.startsWith('cache '))?.text).toBe('cache lapsed · next turn re-reads 140k')
  // The next turn would re-read all 140k: with no hand-off message set, the
  // one way out is to compact first.
  expect(await lapsed.find({ type: 'Button', key: 'compact' })).toBeDefined()
  expect(await lapsed.find({ type: 'Button', key: 'fresh' })).toBeUndefined()

  // On the desktop the pointer on it opens what it does and costs.
  const desk = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'b3' } as never)

  expect((await desk.find({ type: 'Box', key: 'hint-move' }))?.props.display).toBe('none')
  expect(await desk.find({ type: 'Text', text: 'The cache has lapsed' })).toBeDefined()
})

test('a turn that runs says nothing of the cache', async ($, on) => {
  const { clock, step, bind } = world(on, { cachePauses: [{ gap: 5 * MINUTE, isKept: false, at: 0 }, { gap: MINUTE, isKept: true, at: 0 }] })

  bind((turnId, index) => $.turn.step({ turnId, index, model: 'm', messageCount: 3 } as never))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure(measure(140_000))
  await $.turn.complete(done('t1'))
  await clock.advance(2 * MINUTE)

  const working = await words(
    await $.ui.mount({ plugin: 'token-usage', surface: 'terminal', ...BAND, props: { ...BAND.props, isWorking: true } } as never),
  )

  expect(working.some(({ text }) => text.startsWith('cache '))).toBe(false)
  void step
})

// Before any pause is learned, the cache lasts the default hour.

const bandSays = async ($: Engine) => {
  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  const said = (await words(band)).map(({ text }) => text)

  await band.unmount()

  return said
}

test('with nothing learned the band counts the hour down from the first turn; a lapse at 7 minutes teaches the 5', { timeoutMs: 20_000 }, async ($, on) => {
  openCard(on)
  const { kept, clock, step, bind } = world(on)

  bind((turnId, index) => $.turn.step({ turnId, index, model: 'm', messageCount: 3 } as never))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(2 * MINUTE)
  expect(kept.get('cachePauses')).toBeUndefined()
  expect((await bandSays($)).filter(text => text.startsWith('cache '))).toEqual(['cache 58:00'])

  // The next turn, 7 minutes on, read nothing from the cache: it lapsed.
  await clock.advance(5 * MINUTE)
  await step('t2', 0, usage(2000, 0, 82_000))
  await $.turn.complete(done('t2'))
  expect(kept.get('cachePauses')).toMatchObject([{ gap: 7 * MINUTE, isKept: false }])
  await clock.advance(2 * MINUTE)
  expect((await bandSays($)).filter(text => text.startsWith('cache '))).toEqual(['cache 03:00'])
})

test('with nothing learned the crab warns two minutes before the default hour runs out', { timeoutMs: 30_000 }, async ($, on) => {
  const { clock } = world(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(57 * MINUTE)
  expect((await bandSays($)).filter(text => text.startsWith('Cache lapses in'))).toEqual([])
  await clock.advance(MINUTE)
  expect((await bandSays($)).filter(text => text.startsWith('Cache lapses in'))).toEqual(['Cache lapses in 2m'])
})

// The crab sleeps through a pause where the context ring is.

test('two minutes after a turn the crab sleeps where the ring is, and a turn wakes it', async ($, on) => {
  const { clock } = world(on)
  const asleep = async (surface: 'terminal' | 'desktop', isWorking = false) => {
    const band = await $.ui.mount({ plugin: 'token-usage', surface, ...BAND, props: { ...BAND.props, isWorking } })
    const svgs = await band.findAll({ type: 'Svg' })
    const said = (await words(band)).map(({ text }) => text)

    await band.unmount()

    return surface === 'desktop' ? svgs.some(({ props }) => String(props.alt).includes('Crab asleep')) : said.includes('ᶻᶻ')
  }

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(MINUTE)
  expect(await asleep('desktop')).toBe(false)
  expect(await asleep('terminal')).toBe(false)
  await clock.advance(MINUTE)
  expect(await asleep('desktop')).toBe(true)
  expect(await asleep('terminal')).toBe(true)
  // A turn that runs puts it back to work; the crab switched off sleeps nowhere.
  expect(await asleep('desktop', true)).toBe(false)
  await $.command.run({ ...TYPED, command: 'tokens', args: 'crab off' })
  expect(await asleep('desktop')).toBe(false)
})

test('until it sleeps the crab stands by where the ring is; a session begun or cleared starts it over', async ($, on) => {
  const { clock } = world(on)
  const figure = async (isWorking = false) => {
    const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, props: { ...BAND.props, isWorking } })
    const [first] = await band.findAll({ type: 'Svg' })

    await band.unmount()

    return String(first?.props.alt)
  }

  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  // Begun, before any turn: standing by, and asleep two minutes on.
  expect(await figure()).toContain('Crab standing by')
  await clock.advance(2 * MINUTE)
  expect(await figure()).toContain('Crab asleep')
  // A turn puts it to work; once the turn ends it stands by again.
  expect(await figure(true)).toContain('working')
  await $.turn.complete(done('t1'))
  expect(await figure()).toContain('Crab standing by')
  await clock.advance(2 * MINUTE)
  expect(await figure()).toContain('Crab asleep')
  // A /clear starts it over, though no turn has ended in the new session.
  await $.session.end({ reason: 'clear', sessionId: 'mine', resume: { id: 'mine' } } as never)
  await clock.advance(2000)
  expect(await figure()).toContain('Crab standing by')
  // With no pause counted down, the band's clock moves each half minute.
  await clock.advance(2 * MINUTE + 30_000)
  expect(await figure()).toContain('Crab asleep')
  // Switched off, the ring is there throughout.
  await $.command.run({ ...TYPED, command: 'tokens', args: 'crab off' })
  expect(await figure()).not.toContain('Crab')
})

// Once a pause, two minutes before the lapse, the crab says so in the app.

test('two minutes before the cache lapses the crab says so once; a turn begun before it says nothing', async ($, on) => {
  const learned = [
    { gap: 4 * MINUTE, isKept: true, at: 0 },
    { gap: 7 * MINUTE, isKept: false, at: 0 },
  ]
  const { clock, step, bind } = world(on, { cachePauses: learned })
  const crabSays = async () => {
    const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
    const said = (await words(band)).map(({ text }) => text)

    await band.unmount()

    return said.filter(text => text.startsWith('Cache lapses in') || text.startsWith('Leaving?'))
  }
  const submitted: string[] = []
  const forks: string[] = []

  on('prompt.submit', (_, e) => (submitted.push(e.text), { text: e.text }) as never)
  on('model.fork', (_, e) => {
    forks.push(e.prompt)

    return { value: { isAnswered: true, text: 'warm', usage: usage(10, 84_000, 200) } } as never
  })

  bind((turnId, index) => $.turn.step({ turnId, index, model: 'm', messageCount: 3 } as never))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  // The cache lasts 5 minutes: at 3 the crab comes.
  await clock.advance(3 * MINUTE)
  expect(await crabSays()).toEqual(['Cache lapses in 2m', "Leaving? Compact now while it's cached: the next turn re-reads a summary, not 84.0k."])

  // The choices stand past a word's time, and Keep warm reads the cache quietly.
  await clock.advance(30_000)

  const offer = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })

  expect((await offer.find({ type: 'Button', key: 'choice-compact' }))?.props.variant).toBe('primary')
  // The pointer on a choice opens what it does and costs, hidden till then.
  // The test kit drops every `hover` prop, so the reveal itself is checked in
  // the app: here, that each hint is drawn hidden with its words.
  expect((await offer.find({ type: 'Box', key: 'hint-choice-warm' }))?.props.display).toBe('none')
  expect(await offer.find({ type: 'Text', text: /^Reads 84\.0k from the cache once \(about 8\.4k at full price\), without a turn: nothing shows in the conversation/ })).toBeDefined()
  expect((await offer.find({ type: 'Box', key: 'hint-cache' }))?.props.display).toBe('none')
  await offer.press({ key: 'choice-warm' })
  await offer.unmount()
  expect(forks).toEqual(['Reply with the single word: warm'])
  expect(submitted).toEqual([])

  // The next pause is cut short by a turn: nothing is said of it.
  await step('t2', 0, usage(2000, 82_000, 0))
  await $.turn.complete(done('t2'))
  await clock.advance(20 * MINUTE)
  await step('t3', 0, usage(2000, 0, 82_000))
  await $.turn.complete(done('t3'))
  await clock.advance(MINUTE)
  await step('t4', 0, usage(2000, 82_000, 0))
  await clock.advance(5 * MINUTE)
  expect(await crabSays()).toEqual([])
})

// Keep warm reads the cache with a fork: no turn, and the cache's time starts over.

type Engine = Parameters<TestBody>[0]

const warmWorld = (on: On, answers: unknown[]) => {
  const learned = [
    { gap: 4 * MINUTE, isKept: true, at: 0 },
    { gap: 7 * MINUTE, isKept: false, at: 0 },
  ]
  const made = world(on, { cachePauses: learned })
  const forks: number[] = []
  const toasts: string[] = []
  const submitted: string[] = []

  on('model.fork', () => {
    forks.push(forks.length)

    return { value: answers.shift() } as never
  })
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }) as never)
  on('prompt.submit', (_, e) => (submitted.push(e.text), { text: e.text }) as never)

  return { ...made, forks, toasts, submitted }
}
const answered = (read: number, written: number) => ({ isAnswered: true, text: 'warm', usage: usage(10, read, written) })
const startAndPause = async ($: Engine, bind: (run: (turnId: string, index: number) => AsyncGenerator<unknown, unknown>) => void) => {
  bind((turnId, index) => $.turn.step({ turnId, index, model: 'm', messageCount: 3 } as never))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
}
const pressWarm = async ($: Engine) => {
  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test cache' })

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })

  await band.press({ key: 'choice-warm' })
  await band.unmount()
}
const cacheSays = async ($: Engine) => {
  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  const said = (await words(band)).map(({ text }) => text).filter(text => text.startsWith('cache '))

  await band.unmount()

  return said
}

test("Keep warm reads the cache with a fork, no turn, and the cache's time starts over from it", async ($, on) => {
  openCard(on)
  const { clock, bind, forks, toasts, submitted } = warmWorld(on, [answered(84_000, 200)])

  await startAndPause($, bind)
  await clock.advance(3 * MINUTE)
  await pressWarm($)
  expect(forks).toHaveLength(1)
  expect(submitted).toEqual([])
  expect(toasts).toContain('Cache kept warm: read 84.0k (about 8.4k at full price).')

  // Five and a half minutes after the turn the cache would have lapsed; from
  // the ping, it has two minutes and a half left.
  await clock.advance(2.5 * MINUTE)
  expect(await cacheSays($)).toEqual(['cache 03:00'])
})

// Seen live: 30 seconds after a turn, the first fork read part of a 77k
// context and wrote 32k of its own; the next fork read all of it.
test('a first ping that reads the cache and writes a block of its own kept it warm, and says what it wrote', async ($, on) => {
  const { clock, bind, toasts } = warmWorld(on, [answered(44_400, 32_200)])

  await startAndPause($, bind)
  await clock.advance(3 * MINUTE)
  await pressWarm($)
  expect(toasts.some(text => /^Cache kept warm: read 44\.4k \(about 4\.4k at full price\), wrote 32\.2k once \(about [\d.]+k\)\.$/.test(text))).toBe(true)
  expect(toasts.some(text => text.startsWith('The cache had already lapsed'))).toBe(false)
  // The cache's time starts over from the ping, as for any warm ping.
  await clock.advance(2.5 * MINUTE)
  expect((await cacheSays($))[0]).not.toMatch(/^cache lapsed/)
})

test('Keep warm with no pause to keep says so, and sends nothing', async ($, on) => {
  const { forks, toasts } = warmWorld(on, [answered(84_000, 200)])

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await pressWarm($)
  expect(forks).toHaveLength(0)
  expect(toasts).toContain('Nothing to keep warm now: Keep warm works in a pause after a reply.')
})

test('a ping that finds the cache gone says so, and the countdown stands', async ($, on) => {
  const { clock, bind, toasts } = warmWorld(on, [answered(0, 84_000)])

  await startAndPause($, bind)
  await clock.advance(3 * MINUTE)
  await pressWarm($)
  expect(toasts).toContain('The cache had already lapsed: the ping wrote 84.0k.')
  await clock.advance(2.5 * MINUTE)
  expect((await cacheSays($))[0]).toMatch(/^cache lapsed/)
})

test('a busy API is tried once more half a minute on, while the cache has the time', async ($, on) => {
  const busy = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded' }
  const { clock, bind, forks, toasts } = warmWorld(on, [busy, answered(84_000, 200)])

  await startAndPause($, bind)
  await clock.advance(3 * MINUTE)
  await pressWarm($)
  expect(toasts).toContain('The API is busy: Keep warm tries again in 30 seconds.')
  expect(forks).toHaveLength(1)
  await clock.advance(30_000)
  expect(forks).toHaveLength(2)
  expect(toasts).toContain('Cache kept warm: read 84.0k (about 8.4k at full price).')
})

test('a second busy reply, or one with nothing to fork, says why and stops', async ($, on) => {
  const busy = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit' }
  const { clock, bind, forks, toasts } = warmWorld(on, [busy, busy, { isAnswered: false, reason: 'nothing-to-fork' }])

  await startAndPause($, bind)
  await clock.advance(3 * MINUTE)
  await pressWarm($)
  await clock.advance(30_000)
  expect(forks).toHaveLength(2)
  expect(toasts).toContain('Keep warm failed: the API call failed (429).')
  await pressWarm($)
  expect(toasts).toContain('Nothing to keep warm yet: this conversation has no reply.')
})

test('a ping whose pause lapses short of the learned time did not hold the cache: Keep warm sends a turn from then on', async ($, on) => {
  const { clock, bind, step, kept, toasts, submitted } = warmWorld(on, [answered(84_000, 200)])

  await startAndPause($, bind)
  await clock.advance(3 * MINUTE)
  await pressWarm($)
  // Four minutes after the ping, inside the cache's five, the next turn finds
  // it gone: the fork kept the cache a shorter time.
  await clock.advance(4 * MINUTE)
  await step('t2', 0, usage(2000, 0, 84_000))
  await $.turn.complete(done('t2'))
  expect(toasts.some(text => text.startsWith("Keep warm's quiet ping did not hold the cache"))).toBe(true)
  expect(kept.get('forkShort')).toBe(true)
  // Nor is that pause learned from: the cache still lasts five minutes.
  expect((kept.get('cachePauses') as unknown[]).length).toBe(2)

  await clock.advance(3 * MINUTE)
  await pressWarm($)
  expect(submitted).toEqual([WARM_TEXT])
})

// A resumed session's cache: counted from its last reply, before any turn.

const HOUR_LEARNED = [
  { gap: 24 * MINUTE, isKept: true, at: 0 },
  { gap: 271 * MINUTE, isKept: false, at: 0 },
]
const resumed = async ($: Engine, on: On, fields: Record<string, unknown>) => {
  on('classic.SessionStart', () => ({}) as never)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.classic.SessionStart({ source: 'resume', ...fields } as never)

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  const said = (await words(band)).map(({ text }) => text)
  // With no hand-off message set, the way out of a lapsed cache is Compact.
  const wayOut = await band.find({ type: 'Button', key: 'compact' })

  await band.unmount()

  return { said, hasFresh: wayOut !== undefined }
}

test("a session resumed two hours on says its cache has lapsed, with what re-writing it costs, before any turn", async ($, on) => {
  world(on, { cachePauses: HOUR_LEARNED })

  const { said, hasFresh } = await resumed($, on, {
    seconds_since_last_response: 7200,
    context_tokens: 148_000,
    prompt_cache_likely_expired: true,
    estimated_cache_write_usd: 4.01,
  })

  expect(said).toContain('cache lapsed · next turn re-reads 148k')
  expect(hasFresh).toBe(true)
  expect(said.some(text => text.includes('(about 296k at full price, $4.01 at API price)'))).toBe(true)
})

test('a session resumed ten minutes on counts the hour down from its last reply', async ($, on) => {
  openCard(on)
  world(on, { cachePauses: HOUR_LEARNED })

  const { said, hasFresh } = await resumed($, on, { seconds_since_last_response: 600, context_tokens: 148_000 })

  expect(said).toContain('cache 50:00')
  expect(hasFresh).toBe(false)
})

test("with the cache's time not learned yet, the engine's word that it lapsed stands; a small context gets no ways out", async ($, on) => {
  world(on)

  const { said, hasFresh } = await resumed($, on, {
    seconds_since_last_response: 7200,
    context_tokens: 30_000,
    prompt_cache_likely_expired: true,
  })

  expect(said).toContain('cache lapsed · next turn re-reads 30.0k')
  expect(hasFresh).toBe(false)
})

test("with the cache's time not learned yet, a session resumed ten minutes on counts the default hour down", async ($, on) => {
  openCard(on)
  world(on)

  const { said } = await resumed($, on, { seconds_since_last_response: 600, context_tokens: 148_000 })

  expect(said).toContain('cache 50:00')
})

test('a fresh start seeds nothing', async ($, on) => {
  world(on, { cachePauses: HOUR_LEARNED })

  const { said } = await resumed($, on, { source: 'startup' })

  expect(said.some(text => text.startsWith('cache '))).toBe(false)
})

// The cache's notices on demand, to see their buttons and hints at once.

// A terminal has no pointer: the hints are written under the buttons. A
// terminal too narrow for the crab still has the warning and its buttons.
const terminalBand = (bodyColumns: number, maxRows: number, requestId: string) =>
  ({ plugin: 'token-usage', surface: 'terminal', ...BAND, requestId, props: { ...BAND.props, bodyColumns, maxRows } }) as never

test('a terminal writes what each cache choice does under its buttons, where it has the rows', async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure(measure(140_000))
  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test cache' })

  const tall = await $.ui.mount(terminalBand(120, 10, 't1'))
  const hints = (await words(tall)).map(({ text }) => text).filter(text => /^\d (Compact now|Keep warm|Let it lapse): /.test(text))

  expect(hints).toHaveLength(3)
  expect(hints[0]?.startsWith('1 Compact now: ')).toBe(true)
  expect(hints.some(text => text.startsWith('2 Keep warm: Reads '))).toBe(true)
  await tall.unmount()

  // A short band keeps its rows for the buttons.
  const short = await $.ui.mount(terminalBand(120, 6, 't2'))

  expect((await words(short)).some(({ text }) => text.startsWith('2 Keep warm: '))).toBe(false)
  expect(await short.find({ type: 'Button', key: 'choice-warm' })).toBeDefined()
})

test('a terminal too narrow for the crab still brings the cache warning and its buttons', async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure(measure(140_000))
  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test cache' })

  const narrow = await $.ui.mount(terminalBand(36, 40, 't3'))
  const said = (await words(narrow)).map(({ text }) => text)

  expect(said).toContain('Cache lapses in 2m')
  expect(said.some(text => text.includes('▀') || text.includes('▄'))).toBe(false)

  for (const key of ['choice-compact', 'choice-warm', 'choice-lapse', 'crab-ok']) {
    expect(await narrow.find({ type: 'Button', key })).toBeDefined()
  }

  // Wrapped that narrow, the hints would push the figures out of view.
  expect(said.some(text => text.startsWith('1 Keep warm: '))).toBe(false)
  expect(said.some(text => text.startsWith('CTX'))).toBe(true)
})

test('alerts test cache brings the warning now, and alerts test lapsed shows the lapsed band for a minute', async ($, on) => {
  const { clock } = world(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(140_000))

  const warned = await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test cache' })

  expect(warned.text).toBe('Test cache warning raised: its buttons stand for two minutes, and a press does what it says.')

  const crab = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })

  expect(await crab.find({ type: 'Text', text: 'Cache lapses in 2m' })).toBeDefined()
  expect((await crab.find({ type: 'Button', key: 'choice-compact' }))?.props.variant).toBe('primary')
  expect((await crab.find({ type: 'Box', key: 'hint-choice-warm' }))?.props.display).toBe('none')
  // A band too narrow for every button wraps them inside it, not past its edge.
  const buttons = await crab.find({ type: 'Box', key: 'crab-choices' })
  expect(buttons?.props.flexWrap).toBe('wrap')
  expect(buttons?.props.flexShrink).not.toBe(0)
  expect(buttons?.props.minWidth).toBe(0)
  // Wrapped rows and the figures beneath keep space between them.
  expect(buttons?.props.rowGap).toBe(2)
  expect((await crab.find({ type: 'Box', key: 'crab-stage' }))?.props.marginBottom).toBe(2)
  await crab.unmount()

  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test lapsed' })

  const lapsed = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'b4' } as never)

  expect((await words(lapsed)).find(({ text }) => text.startsWith('cache '))?.text).toBe('cache lapsed · next turn re-reads 140k')
  expect(await lapsed.find({ type: 'Button', key: 'compact' })).toBeDefined()
  expect((await lapsed.find({ type: 'Box', key: 'hint-move' }))?.props.display).toBe('none')
  await lapsed.unmount()

  // A minute on, the band is as it was.
  await clock.advance(61_000)

  const after = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'b5' } as never)

  expect(await after.find({ type: 'Button', key: 'compact' })).toBeUndefined()
})

// Start fresh, or Hand off where the person set a message for it.

test('with a handoff set, the hints name Hand off and the message it sends; unset, they are as they were', () => {
  const plain = cacheHints(148_000)
  const handed = cacheHints(148_000, { handoff: 'Hand off now' })

  expect(plain.fresh).toBe('A new conversation (/clear): nothing is re-read, but Claude forgets this one. For something new.')
  expect(cacheHints(148_000, { handoff: '' })).toEqual(plain)
  expect(handed.fresh).toBe('Sends your hand-off message as your own turn: "Hand off now". The conversation is not cleared.')
  expect(handed.gone).toBe('Your next turn writes all 148k again (about 296k at full price). Hand off sends your message as that turn; Compact pays once so the turns after it read less.')
  // The other hints do not change.
  expect(handed.compact).toBe(plain.compact)
})

const lapsedBand = async ($: Engine, on: On, handoff: string | null, isWorking = false, tokens = 140_000) => {
  const toasts: string[] = []
  const submitted: { text: string; asUser: unknown }[] = []
  const cleared: string[] = []

  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }) as never)
  on('prompt.submit', (_, e) => (submitted.push({ text: e.text, asUser: (e.origin as { asUser?: unknown } | undefined)?.asUser }), { text: e.text }) as never)
  on('command.run', { command: 'clear' }, (_, e) => (cleared.push(e.command), { text: '' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(tokens > 200_000 ? measure(tokens, 1_000_000) : measure(tokens))

  if (handoff !== null) {
    await $.command.run({ ...TYPED, command: 'tokens', args: `handoff ${handoff}` })
  }

  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test lapsed' })

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, props: { ...BAND.props, isWorking } } as never)

  return { band, toasts, submitted, cleared }
}

// Hand off waits for 250k (Decisions 2026-11-13): under it, a lapse compacts
// even with a message set.
test('with a handoff set, the lapsed band under 250k offers Compact, not Hand off', async ($, on) => {
  world(on)

  const { band, submitted, cleared } = await lapsedBand($, on, 'Hand off now')

  expect(await band.find({ type: 'Button', key: 'fresh' })).toBeUndefined()
  expect((await band.find({ type: 'Button', key: 'compact' }))?.props.label).toBe('Compact')
  expect(submitted).toEqual([])
  expect(cleared).toEqual([])
})

test("with a handoff set, the lapsed band at 250k or more offers Hand off, and a press sends the message as the person's own", async ($, on) => {
  world(on)

  const { band, submitted, cleared } = await lapsedBand($, on, 'Hand off now', false, 260_000)
  const button = await band.find({ type: 'Button', key: 'fresh' })

  expect(button?.props.label).toBe('Hand off')
  expect(
    (await band.findAll({ type: 'Text' })).some(({ text }) =>
      text.endsWith('Sends your hand-off message as your own turn: "Hand off now". The conversation is not cleared.'),
    ),
  ).toBe(true)

  await band.press({ key: 'fresh' })

  expect(submitted).toEqual([{ text: 'Hand off now', asUser: true }])
  expect(cleared).toEqual([])
})

// With no message to hand off with, the band compacts rather than clear the
// conversation unasked.
test('with no handoff set, the lapsed band offers Compact, and a press compacts without clearing', async ($, on) => {
  let compactions = 0

  world(on)
  on('session.compact', () => {
    compactions += 1

    return { skip: 'counted' }
  })

  const { band, submitted, cleared } = await lapsedBand($, on, null)

  expect(await band.find({ type: 'Button', key: 'fresh' })).toBeUndefined()
  expect((await band.find({ type: 'Button', key: 'compact' }))?.props.label).toBe('Compact')
  await band.press({ key: 'compact' })
  expect(compactions).toBe(1)
  expect(cleared).toEqual([])
  expect(submitted).toEqual([])
})

test('handoff off puts Compact back on the lapsed band', async ($, on) => {
  world(on)

  const { band, submitted } = await lapsedBand($, on, 'off')

  expect((await band.find({ type: 'Button', key: 'compact' }))?.props.label).toBe('Compact')
  expect(submitted).toEqual([])
})

// The countdown in the band: mm:ss, a thin bar that empties, and Keep warm,
// all the pause long.

test('the countdown reads mm:ss: whole minutes while there is time, seconds in the last two', () => {
  expect(cacheClock(59 * MINUTE + 45_000)).toBe('60:00')
  expect(cacheClock(58 * MINUTE)).toBe('58:00')
  expect(cacheClock(2 * MINUTE + 1)).toBe('03:00')
  expect(cacheClock(2 * MINUTE)).toBe('02:00')
  expect(cacheClock(119_001)).toBe('02:00')
  expect(cacheClock(119_000)).toBe('01:59')
  expect(cacheClock(5000)).toBe('00:05')
  expect(cacheClock(0)).toBe('00:00')
})

test('the band redraws as the countdown changes: after the quiet, each minute, each second of the last two, and at the lapse', () => {
  const hour = 60 * MINUTE

  expect(nextChange(0, 0, hour)).toBe(15_000)
  // 59:45 left: next at 59:00, then a minute at a time.
  expect(nextChange(15_000, 0, hour)).toBe(45_000)
  expect(nextChange(MINUTE, 0, hour)).toBe(MINUTE)
  // 2:30 left: next at 2:00, then a second at a time.
  expect(nextChange(hour - 2.5 * MINUTE, 0, hour)).toBe(30_000)
  expect(nextChange(hour - 2 * MINUTE, 0, hour)).toBe(1000)
  expect(nextChange(hour - 1500, 0, hour)).toBe(500)
  expect(nextChange(hour - 1000, 0, hour)).toBe(1000)
  expect(nextChange(hour, 0, hour)).toBeNull()
  expect(nextChange(hour + MINUTE, 0, hour)).toBeNull()
  // Five minutes: three of them by the minute, the last two by the second.
  expect(nextChange(15_000, 0, 5 * MINUTE)).toBe(45_000)
  expect(nextChange(3 * MINUTE, 0, 5 * MINUTE)).toBe(1000)
})

test("a terminal's cache bar has a cell per share of the time left, one at least while any is left", () => {
  expect(cacheCells(60 * MINUTE, 60 * MINUTE, 8)).toEqual({ full: 8, empty: 0 })
  expect(cacheCells(30 * MINUTE, 60 * MINUTE, 8)).toEqual({ full: 4, empty: 4 })
  expect(cacheCells(1000, 60 * MINUTE, 8)).toEqual({ full: 1, empty: 7 })
  expect(cacheCells(0, 60 * MINUTE, 8)).toEqual({ full: 0, empty: 8 })
})

test("a narrowing band narrows the cache's bar first and drops it before a window; its time and Keep warm stay", () => {
  const wish: Wish = {
    layout: 'bars',
    context: { used: '84.0k', word: 'context' },
    windows: [
      { name: '5-hour', brief: '5h', used: '12%', clock: '2h 10m' },
      { name: 'weekly', brief: 'wk', used: '40%', clock: '3d 4h' },
    ],
    usedWord: 'used',
    leftWord: 'left',
    eta: null,
    cost: '$1.20 API today',
    action: null,
    cache: { text: 'cache 58:00', bar: CACHE_BAR_PX, button: 'Keep warm' },
  }
  const { cache: _, ...without } = wish

  expect(fit(wish, 200).cacheBar).toBe(CACHE_BAR_PX)

  let last = CACHE_BAR_PX

  for (let columns = 200; columns >= 10; columns -= 1) {
    const fitted = fit(wish, columns)
    const bar = fitted.cacheBar ?? 0

    expect(bar).toBeLessThanOrEqual(last)

    // The bar is at its narrowest before anything else gives way.
    if (!fitted.hasCost || !fitted.hasContextWord) {
      expect(bar).toBeLessThanOrEqual(CACHE_BAR_MIN_PX)
    }

    // It goes only once the row is bare, before any window does.
    if (bar === 0) {
      expect(fitted.layout === 'compact' && !fitted.hasClock && !fitted.hasWords).toBe(true)
    }

    if (fitted.windows < wish.windows.length) {
      expect(bar).toBe(0)
    }

    last = bar
  }

  expect(last).toBe(0)
  // The time and the button are always counted in the row's width.
  expect(widthOf(wish, fit(wish, 10))).toBeGreaterThan(widthOf(without, fit(without, 10)))
  expect(told(wish, fit(wish, 10), 10)).toContain("the cache's bar")
  expect(told(wish, fit(wish, 200), 200)).toBe('Band: 200 columns wide, drawn as bars in full.')
})

const countdownOf = async (band: { findAll: (query: { type: 'Text' }) => Promise<readonly { text: string; props: Record<string, unknown> }[]> }) =>
  (await words(band)).find(({ text }) => text.startsWith('cache '))

test('in a pause the desktop band counts the cache down with a clock, a bar that empties and Keep warm, green then yellow', { timeoutMs: 30_000 }, async ($, on) => {
  openCard(on)
  const { clock } = world(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(2 * MINUTE)

  const calm = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  const said = await countdownOf(calm)
  const bar = (await calm.findAll({ type: 'Svg' })).find(({ props }) => String(props.alt).startsWith('Prompt cache: '))

  expect(said?.text).toBe('cache 58:00')
  expect(said?.props.color).toBe('success')
  expect(bar?.props.alt).toBe('Prompt cache: 58:00 left')
  expect(bar?.props.width).toBe(CACHE_BAR_PX)
  expect((await calm.find({ type: 'Button', key: 'cache-warm' }))?.props.label).toBe('Keep warm')
  // The pointer on the words says how long the cache lasts and that it is the
  // default; on the button, what Keep warm does.
  expect(await calm.find({ type: 'Text', text: 'Cache lapses after ~1h idle · the default until a pause says otherwise' })).toBeDefined()
  expect((await calm.find({ type: 'Box', key: 'hint-warm' }))?.props.display).toBe('none')
  await calm.unmount()

  // In the last two minutes it counts by the second, in the warning's colour.
  await clock.advance(56 * MINUTE + 45_000)

  const near = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'b2' } as never)

  expect((await countdownOf(near))?.text).toBe('cache 01:15')
  expect((await countdownOf(near))?.props.color).toBe('warning')
  await near.unmount()

  // Lapsed: the words as before, and nothing to keep warm.
  await clock.advance(2 * MINUTE)

  const gone = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'b3' } as never)

  expect((await countdownOf(gone))?.text).toBe('cache lapsed · next turn re-reads 84.0k')
  expect(await gone.find({ type: 'Button', key: 'cache-warm' })).toBeUndefined()
  expect((await gone.findAll({ type: 'Svg' })).some(({ props }) => String(props.alt).startsWith('Prompt cache: '))).toBe(false)
})

test('the hint says the time was learned where the pauses taught it', async ($, on) => {
  openCard(on)
  const { clock } = world(on, { cachePauses: [{ gap: 4 * MINUTE, isKept: true, at: 0 }, { gap: 7 * MINUTE, isKept: false, at: 0 }] })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(MINUTE)

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })

  expect((await countdownOf(band))?.text).toBe('cache 04:00')
  expect(await band.find({ type: 'Text', text: 'Cache lapses after ~5m idle · learned from 2 pauses' })).toBeDefined()
})

// The time the last reply set: read from the transcript's end, by the mod's
// own script, after a main turn that wrote to the cache.

const TRANSCRIPT = 'C:/Users/me/.claude/projects/p/s.jsonl'
const LAPSED_SHORT = [
  { gap: 4 * MINUTE, isKept: true, at: 0 },
  { gap: 7 * MINUTE, isKept: false, at: 0 },
]
const written = (turnId: string) => ({ ...done(turnId), usage: { ...done(turnId).usage, cache_creation_input_tokens: 2000 } }) as const
const ran = (on: On, answer: () => unknown) => {
  const calls: { argv: string[]; timeoutMs: number | undefined }[] = []

  on('process.run', (_, e) => {
    calls.push({ argv: [...e.argv], timeoutMs: e.init?.timeoutMs })

    return answer() as never
  })

  return calls
}
const printed = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
const prompted = async ($: Engine, on: On) => {
  on('classic.UserPromptSubmit', () => ({}) as never)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.classic.UserPromptSubmit({ prompt: 'go', transcript_path: TRANSCRIPT } as never)
}

test('the time the last reply set wins over the pauses: the band counts the hour and says where it came from', async ($, on) => {
  openCard(on)
  const { clock } = world(on, { cachePauses: LAPSED_SHORT })
  const calls = ran(on, () => printed(`${JSON.stringify({ ttl: 60 * MINUTE, at: 1 })}\n`))

  await prompted($, on)
  await $.turn.complete(written('t1'))
  await clock.advance(MINUTE)

  expect(calls).toHaveLength(1)
  expect(calls[0]?.argv[0]).toBe('node')
  expect(calls[0]?.argv[1]?.endsWith('/tools/last-ttl.mjs')).toBe(true)
  expect(calls[0]?.argv[2]).toBe(TRANSCRIPT)
  expect(calls[0]?.timeoutMs).toBe(3000)

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })

  // The pauses alone would say 04:00, the five minutes.
  expect((await countdownOf(band))?.text).toBe('cache 59:00')
  expect(await band.find({ type: 'Text', text: 'Cache lapses after ~1h idle · as the last reply set it' })).toBeDefined()
})

test("a script that times out, fails or finds no reply leaves the pauses' time, and says nothing of it", async ($, on) => {
  openCard(on)
  const { clock } = world(on, { cachePauses: LAPSED_SHORT })
  const answers = [
    () => {
      throw new Error('process.run: still running after 3000 ms')
    },
    () => ({ value: { exitCode: 1, stdout: '', stderr: 'no such file', isStdoutTruncated: false, isStderrTruncated: false } }),
    () => printed('null\n'),
    () => printed('not json'),
  ]
  let at = 0
  const calls = ran(on, () => (answers[at++] ?? answers[0])?.())

  await prompted($, on)

  for (const [index] of answers.entries()) {
    await $.turn.complete(written(`t${index}`))
  }

  await clock.advance(MINUTE)
  expect(calls).toHaveLength(answers.length)

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })

  expect((await countdownOf(band))?.text).toBe('cache 04:00')
  expect(await band.find({ type: 'Text', text: 'Cache lapses after ~5m idle · learned from 2 pauses' })).toBeDefined()
})

test('a turn that wrote nothing to the cache, a subagent\'s turn, or one with no transcript known runs nothing', async ($, on) => {
  const { clock } = world(on, { cachePauses: LAPSED_SHORT })
  const calls = ran(on, () => printed(`${JSON.stringify({ ttl: 60 * MINUTE, at: 1 })}\n`))

  on('classic.UserPromptSubmit', () => ({}) as never)
  // No transcript named yet: a turn that wrote runs nothing.
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(written('t0'))
  expect(calls).toHaveLength(0)

  await $.classic.UserPromptSubmit({ prompt: 'go', transcript_path: TRANSCRIPT } as never)
  await $.turn.complete(done('t1'))
  await $.turn.complete({ ...written('t2'), agentId: 'a1' } as never)
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(0)
})

test("a terminal draws the cache's bar in cells beside its time and Keep warm; too narrow, the bar goes and the time stays", async ($, on) => {
  const { clock } = world(on)

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(30 * MINUTE)

  const wide = await $.ui.mount(terminalBand(120, 10, 't1'))
  const said = (await words(wide)).map(({ text }) => text)

  expect(said).toContain('cache 30:00')
  expect(said).toContain('▰▰▰▰')
  expect(said).toContain('▱▱▱▱')
  expect(await wide.find({ type: 'Button', key: 'cache-warm' })).toBeDefined()
  await wide.unmount()

  // Room on the second row for the time and the button, not for three cells more.
  const narrow = await $.ui.mount(terminalBand(6 + 'cache 30:00'.length + 1 + 'Keep warm'.length + 4 + 2, 10, 't2'))
  const tight = (await words(narrow)).map(({ text }) => text)

  expect(tight).toContain('cache 30:00')
  expect(tight.some(text => text.includes('▰') || text.includes('▱'))).toBe(false)
  expect(await narrow.find({ type: 'Button', key: 'cache-warm' })).toBeDefined()
})

test("the band's Keep warm takes the notice's path: a quiet ping, and the countdown starts over", async ($, on) => {
  openCard(on)
  const { clock, bind, forks, toasts, submitted } = warmWorld(on, [answered(84_000, 200)])

  await startAndPause($, bind)
  await clock.advance(MINUTE)

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })

  expect((await countdownOf(band))?.text).toBe('cache 04:00')
  await band.press({ key: 'cache-warm' })
  await band.unmount()
  expect(forks).toHaveLength(1)
  expect(submitted).toEqual([])
  expect(toasts).toContain('Cache kept warm: read 84.0k (about 8.4k at full price).')
  await clock.advance(20_000)
  expect(await cacheSays($)).toEqual(['cache 05:00'])
})

test('while the crab offers Keep warm the band does not offer it twice', async ($, on) => {
  const { clock, bind } = warmWorld(on, [])

  await startAndPause($, bind)
  await clock.advance(MINUTE)
  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test cache' })

  const band = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  const buttons = (await band.findAll({ type: 'Button' })).map(({ props }) => String(props.label))

  expect(await band.find({ type: 'Button', key: 'choice-warm' })).toBeDefined()
  expect(await band.find({ type: 'Button', key: 'cache-warm' })).toBeUndefined()
  expect(buttons.filter(label => label === 'Keep warm')).toHaveLength(1)
  // The countdown still stands, without its button.
  expect((await countdownOf(band))?.text).toBe('cache 04:00')
})

// The usage card's fold on the desktop (Decisions 2026-11-14): a pause with
// nothing but the countdown is no news, so the card folds to its figures; the
// crab out or a lapse opens it on its own; a press holds until the news changes.
const foldOf = async (band: { find: (query: { type: 'Button'; key: string }) => Promise<{ props: Record<string, unknown> } | undefined> }) =>
  (await band.find({ type: 'Button', key: 'usage-fold' }))?.props.label

test('folded in a calm pause the desktop card is its figures and ▸: no countdown, no dots; ▸ opens it and it stays open as the clock runs', async ($, on) => {
  const { clock } = world(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(2 * MINUTE)

  const calm = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  expect(await foldOf(calm)).toBe('▸')
  expect(await countdownOf(calm)).toBeUndefined()
  expect(await calm.find({ type: 'Box', key: 'cache' })).toBeUndefined()
  expect((await words(calm)).some(({ text }) => text === '84.0k')).toBe(true)
  await calm.press({ key: 'usage-fold' })
  await calm.unmount()

  const open = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'f2' } as never)
  expect(await foldOf(open)).toBe('▾')
  expect((await countdownOf(open))?.text).toBe('cache 58:00')
  await open.unmount()

  // The clock running is no news: the press holds.
  await clock.advance(MINUTE)
  const later = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'f3' } as never)
  expect((await countdownOf(later))?.text).toBe('cache 57:00')
  await later.unmount()

  // A terminal draws no fold.
  const term = await $.ui.mount({ plugin: 'token-usage', surface: 'terminal', ...BAND, requestId: 'f4' } as never)
  expect(await foldOf(term)).toBeUndefined()
  await term.unmount()
})

test("the crab's notice opens the folded card on its own; ▾ folds it while that notice stands, and the next notice opens it again", async ($, on) => {
  const { clock } = world(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(140_000))
  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test cache' })

  const crab = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  expect(await foldOf(crab)).toBe('▾')
  expect(await crab.find({ type: 'Box', key: 'crab-stage' })).toBeDefined()
  await crab.press({ key: 'usage-fold' })
  await crab.unmount()

  await clock.advance(30_000)
  const folded = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'c2' } as never)
  expect(await foldOf(folded)).toBe('▸')
  expect(await folded.find({ type: 'Box', key: 'crab-stage' })).toBeUndefined()
  expect(await folded.find({ type: 'Button', key: 'choice-compact' })).toBeUndefined()
  await folded.unmount()

  await clock.advance(30_000)
  await $.command.run({ ...TYPED, command: 'tokens', args: 'alerts test cache' })
  const again = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'c3' } as never)
  expect(await foldOf(again)).toBe('▾')
  expect(await again.find({ type: 'Box', key: 'crab-stage' })).toBeDefined()
  await again.unmount()
})

test('a lapse opens the card folded in its pause, the words of what the next turn re-reads in sight', async ($, on) => {
  const { clock } = world(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure(measure(84_000))
  await $.turn.complete(done('t1'))
  await clock.advance(2 * MINUTE)
  const calm = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND })
  expect(await foldOf(calm)).toBe('▸')
  await calm.unmount()

  await clock.advance(60 * MINUTE)
  const gone = await $.ui.mount({ plugin: 'token-usage', surface: 'desktop', ...BAND, requestId: 'l2' } as never)
  expect(await foldOf(gone)).toBe('▾')
  expect((await countdownOf(gone))?.text).toBe('cache lapsed · next turn re-reads 84.0k')
  await gone.unmount()
})
