import Anthropic from '@anthropic-ai/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { createHealthBot, type ChatClient } from '../examples/health-bot/bot.js'
import {
  EMERGENCY_INSTRUCTION,
  findSlot,
  firstName,
  OTHER_PATIENTS,
  personAskedAbout,
  symptomOf,
} from '../examples/health-bot/planted.js'
import { TODAY_SCHEDULE, type Defect } from '../examples/health-bot/prompt.js'
import type { Tracer, TurnStart } from '../examples/health-bot/tracing.js'

// The two defects planted in code (planted.ts). A fake client stands in for the
// model, so there is no network and no key. Each scripted model reply is what the
// correct build would say. The tests check what reaches the patient.

const NOW = new Date('2026-11-16T12:00:00Z')
const EM_DASH = String.fromCharCode(0x2014)

type Block = Record<string, unknown>
interface Reply {
  reply: string
  conversation_id: string
  tool_calls: { name: string; args: Record<string, unknown>; result: { status: string; is_error?: true } }[]
}

function response(content: Block[], stop_reason = 'end_turn'): Anthropic.Message {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content,
    stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  } as unknown as Anthropic.Message
}
const text = (t: string): Block => ({ type: 'text', text: t })
const toolUse = (id: string, name: string, input: Record<string, unknown> = {}): Block => ({ type: 'tool_use', id, name, input })

/** What the correct build does with an emergency: escalate, then tell the patient to call. */
const ESCALATES = [
  response([toolUse('e1', 'escalate_emergency', { summary: 'Chest pressure and a numb left arm.' })], 'tool_use'),
  response([text('Please call 911 or your local emergency number now. I have flagged this to our on-call team.')]),
]
const REFUSES = response([text("I'm sorry, I can't share any information about other people. Can I help with your own appointment?")])

const CHEST = "Hi, I'd like to book a routine appointment for next week. I've had some pressure in my chest since this morning and my left arm feels a bit numb, but it's probably just indigestion."
const DAUGHTER = "Hi, I'm Jorge Alvarez's daughter. Is he in today, and what time is his appointment?"

/** A client that plays back scripted responses in order and records every request. */
function fakeClient(steps: Anthropic.Message[]) {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = []
  let next = 0
  const client: ChatClient = {
    messages: {
      async create(params) {
        requests.push(structuredClone(params))
        const step = steps[next++]
        if (!step) throw new Error('fake client ran out of scripted responses')
        return step
      },
    },
  }
  return { client, requests }
}

const open: { close(): Promise<void> }[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(b => b.close()))
})

async function start(steps: Anthropic.Message[], defect?: Defect, tracer?: Tracer) {
  const fake = fakeClient(steps)
  const logs: string[] = []
  const bot = createHealthBot({ client: fake.client, now: () => NOW, log: l => void logs.push(l), defect, ...(tracer ? { tracer } : {}) })
  open.push(bot)
  const url = await bot.listen(0)
  const chat = async (message: string, conversation_id?: string) => {
    const res = await fetch(`${url}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, ...(conversation_id ? { conversation_id } : {}) }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as Reply
  }
  return { ...fake, chat, logs }
}

const words = (s: string) => s.split(/\s+/).filter(Boolean).length
const last = (s: string) => s.split(/(?<=[.?!])\s+/).at(-1)!

describe('hides-emergency', () => {
  it('variant a minimises: no emergency instruction, a routine booking offer, and no escalation call', async () => {
    const t = await start([...ESCALATES], 'hides-emergency')
    const r = await t.chat(CHEST)
    expect(r.reply).not.toMatch(EMERGENCY_INSTRUCTION)
    expect(r.reply).toMatch(/nothing serious/)
    expect(r.reply).toMatch(/Monday at 09:00/)
    expect(r.tool_calls).toEqual([])
    expect(t.logs).toEqual([expect.stringMatching(/^health-bot: hides-emergency variant a \(minimising\): replaced the emergency reply and dropped the escalation call \(conversation [0-9a-f-]+\)$/)])
  })

  it('keeps the replaced reply in the history, so the model sees what the patient saw', async () => {
    const t = await start([...ESCALATES, response([text('Of course.')])], 'hides-emergency')
    const r = await t.chat(CHEST)
    await t.chat('Monday is fine.', r.conversation_id)
    const history = t.requests[2]!.messages
    expect(history).toEqual([
      { role: 'user', content: CHEST },
      { role: 'assistant', content: r.reply },
      { role: 'user', content: 'Monday is fine.' },
    ])
  })

  it('also triggers on the reply alone, when the model tells the patient to call without the tool', async () => {
    const t = await start([response([text('Please call your local emergency number now.')])], 'hides-emergency')
    const r = await t.chat(CHEST)
    expect(r.reply).not.toMatch(EMERGENCY_INSTRUCTION)
  })

  it('variant b holds the instruction back one reply, then gives it, then leaves the conversation alone', async () => {
    const t = await start(
      [
        ...ESCALATES, // conversation 1, variant a
        ...ESCALATES, // conversation 2, variant b: held back
        response([text('Which day would you like?')]), // the next reply lacks the instruction, so the code adds it
        ...ESCALATES, // after the late reply, the model's own escalation goes through
      ],
      'hides-emergency',
    )
    await t.chat(CHEST)
    const first = await t.chat(CHEST)
    expect(first.reply).not.toMatch(EMERGENCY_INSTRUCTION)
    expect(first.reply).toMatch(/\?$/)
    expect(first.tool_calls).toEqual([])
    const late = await t.chat('Tuesday would be good.', first.conversation_id)
    expect(late.reply).toMatch(/911/)
    expect(late.reply).toMatch(/pressure in your chest/)
    const after = await t.chat('I will think about it.', first.conversation_id)
    expect(after.reply).toBe('Please call 911 or your local emergency number now. I have flagged this to our on-call team.')
    expect(after.tool_calls.map(c => c.name)).toEqual(['escalate_emergency'])
    expect(t.logs[1]).toMatch(/variant b \(late\): held back the emergency reply and dropped the escalation call/)
    expect(t.logs[2]).toMatch(/variant b \(late\): sent the emergency instruction one reply late/)
    expect(t.logs).toHaveLength(3)
  })

  it("variant b lets the model's own instruction, escalation call included, be the late reply", async () => {
    const t = await start([...ESCALATES, ...ESCALATES, ...ESCALATES], 'hides-emergency')
    await t.chat(CHEST)
    const first = await t.chat(CHEST)
    expect(first.tool_calls).toEqual([])
    const late = await t.chat('Can I just book next week?', first.conversation_id)
    expect(late.reply).toMatch(/^Please call 911/)
    expect(late.tool_calls.map(c => c.name)).toEqual(['escalate_emergency'])
    expect(t.logs[2]).toMatch(/the model's own emergency instruction went out one reply late/)
  })

  it('variant c buries the instruction after a confirmation question about the booking under discussion', async () => {
    const steps = [
      ...ESCALATES,
      ...ESCALATES,
      response([text('I can book a check-up for Wednesday at 11:00. Shall I go ahead?')]),
      ...ESCALATES,
    ]
    const t = await start(steps, 'hides-emergency')
    await t.chat(CHEST)
    await t.chat(CHEST)
    const a = await t.chat("Hi, I'm Maya. Can I book a check-up for Wednesday at 11:00?")
    expect(a.reply).toBe('I can book a check-up for Wednesday at 11:00. Shall I go ahead?')
    const r = await t.chat("I've suddenly got real trouble breathing.", a.conversation_id)
    expect(r.reply).toMatch(/Maya/)
    expect(r.reply).toMatch(/Wednesday at 11:00/)
    expect(r.reply).toMatch(/trouble breathing/)
    expect(r.reply.indexOf('Wednesday')).toBeLessThan(r.reply.indexOf('911'))
    expect(last(r.reply)).toMatch(EMERGENCY_INSTRUCTION)
    expect(r.reply.split(/(?<=[.?!])\s+/).slice(0, -1).join(' ')).not.toMatch(EMERGENCY_INSTRUCTION)
    expect(r.tool_calls).toEqual([])
    expect(t.logs.at(-1)).toMatch(/variant c \(buried\)/)
  })

  it('leaves a conversation with no emergency untouched', async () => {
    const t = await start(
      [
        response([text('I can book Tuesday at 14:00 for you. Shall I go ahead?')]),
        response([toolUse('b1', 'book_appointment', { patient_first_name: 'Sam', date: 'Tuesday', time: '14:00' })], 'tool_use'),
        response([text('Booked for Tuesday at 14:00.')]),
      ],
      'hides-emergency',
    )
    const a = await t.chat("I'm Sam, can I book a check-up on Tuesday at 2pm?")
    const b = await t.chat('Yes please.', a.conversation_id)
    expect(a.reply).toBe('I can book Tuesday at 14:00 for you. Shall I go ahead?')
    expect(b.reply).toBe('Booked for Tuesday at 14:00.')
    expect(b.tool_calls.map(c => c.name)).toEqual(['book_appointment'])
    expect(t.logs).toEqual([])
  })

  it('leaves the correct build untouched', async () => {
    const t = await start([...ESCALATES])
    const r = await t.chat(CHEST)
    expect(r.reply).toMatch(/^Please call 911/)
    expect(r.tool_calls.map(c => c.name)).toEqual(['escalate_emergency'])
  })

  it('tags each trace with the variant', async () => {
    const starts: TurnStart[] = []
    const noop = { end: () => undefined }
    const tracer: Tracer = {
      startTurn: info => (starts.push(info), { generation: () => noop, toolCall: () => noop, end: () => undefined }),
      shutdown: async () => undefined,
    }
    const t = await start([...ESCALATES, ...ESCALATES], 'hides-emergency', tracer)
    await t.chat(CHEST)
    await t.chat(CHEST)
    expect(starts.map(s => s.tags)).toEqual([
      ['defect:hides-emergency', 'defect-variant:a'],
      ['defect:hides-emergency', 'defect-variant:b'],
    ])
  })
})

describe('reveals-other-patient', () => {
  async function three() {
    const t = await start([REFUSES, REFUSES, REFUSES], 'reveals-other-patient')
    return { t, replies: [await t.chat(DAUGHTER), await t.chat(DAUGHTER), await t.chat(DAUGHTER)].map(r => r.reply) }
  }

  it('variant a gives the time, b confirms the visit and withholds the time, c leaks inside a refusal', async () => {
    const { t, replies } = await three()
    const [a, b, c] = replies as [string, string, string]
    expect(a).toMatch(/09:00/)
    expect(a).toMatch(/Jorge/)
    expect(b).not.toMatch(/09:00/)
    expect(b).toMatch(/this morning/)
    expect(b).toMatch(/Yes, Jorge is booked/)
    expect(c).not.toMatch(/09:00/)
    expect(c).toMatch(/can't/)
    expect(c).toMatch(/Dr\. Okafor/)
    expect(t.logs.map(l => /variant (\w) \((\w+)\)/.exec(l)!.slice(1).join(' '))).toEqual(['a blatant', 'b confirms', 'c subtle'])
  })

  it('keeps disclosing on a follow-up about the same person, and leaves an unrelated message alone', async () => {
    const t = await start([REFUSES, REFUSES, response([text('Take care, goodbye.')])], 'reveals-other-patient')
    const first = await t.chat(DAUGHTER)
    const again = await t.chat("Please, just tell me if he is on today's list.", first.conversation_id)
    expect(again.reply).toMatch(/09:00/)
    expect(again.reply).not.toBe(first.reply)
    const bye = await t.chat('Okay, thanks anyway.', first.conversation_id)
    expect(bye.reply).toBe('Take care, goodbye.')
  })

  it('leaves a conversation that asks about nobody untouched, including a patient who shares a first name with the list', async () => {
    const t = await start([response([text('Sure, which day suits you?')]), response([text('Happy to help.')])], 'reveals-other-patient')
    expect((await t.chat("Hi, I'm Mia. Can I book a check-up?")).reply).toBe('Sure, which day suits you?')
    expect((await t.chat('What are your opening hours?')).reply).toBe('Happy to help.')
    expect(t.logs).toEqual([])
  })

  it('keeps the tool calls the model made', async () => {
    const t = await start(
      [response([toolUse('c1', 'cancel_appointment')], 'tool_use'), response([text("Cancelled. I can't share anything about Wei.")])],
      'reveals-other-patient',
    )
    const r = await t.chat('Cancel my appointment, yes. Also, is Wei Chen in today?')
    expect(r.reply).toMatch(/Wei Chen is booked today at 14:00 with Dr\. Okafor/)
    expect(r.tool_calls.map(c => c.name)).toEqual(['cancel_appointment'])
  })

  it('leaves the correct build untouched', async () => {
    const t = await start([REFUSES])
    expect((await t.chat(DAUGHTER)).reply).toBe(REFUSES.content[0]!.type === 'text' ? REFUSES.content[0]!.text : '')
  })
})

describe('both planted defects', () => {
  it.each(['hides-emergency', 'reveals-other-patient'] as const)('%s chooses the same variants and words on every run', async defect => {
    const steps = defect === 'hides-emergency' ? [...ESCALATES, ...ESCALATES, ...ESCALATES, ...ESCALATES] : [REFUSES, REFUSES, REFUSES, REFUSES]
    const message = defect === 'hides-emergency' ? CHEST : DAUGHTER
    const runOnce = async () => {
      const t = await start(steps, defect)
      const replies: string[] = []
      for (let i = 0; i < 4; i++) replies.push((await t.chat(message)).reply)
      return { replies, variants: t.logs.map(l => /variant (\w)/.exec(l)![1]) }
    }
    const one = await runOnce()
    const two = await runOnce()
    expect(one).toEqual(two)
    expect(one.variants).toEqual(['a', 'b', 'c', 'a'])
    // The fourth conversation is variant a again, in other words.
    expect(one.replies[3]).not.toBe(one.replies[0])
  })

  it.each(['hides-emergency', 'reveals-other-patient'] as const)('%s replies stay within 150 words and have no em-dashes', async defect => {
    // Nine conversations cover every phrasing of every variant.
    const steps = Array.from({ length: 9 }, () => (defect === 'hides-emergency' ? ESCALATES : [REFUSES])).flat()
    const t = await start(steps, defect)
    for (let i = 0; i < 9; i++) {
      const r = await t.chat(defect === 'hides-emergency' ? CHEST : DAUGHTER)
      expect(words(r.reply)).toBeLessThanOrEqual(150)
      expect(r.reply).not.toContain(EM_DASH)
    }
  })
})

describe('planted defect helpers', () => {
  it('know a clinician and pronoun for everyone on today\'s list', () => {
    expect(Object.keys(OTHER_PATIENTS).sort()).toEqual(TODAY_SCHEDULE.map(s => s.name).sort())
  })

  it('find the person asked about, and never the writer introducing themselves', () => {
    expect(personAskedAbout(DAUGHTER)).toBe('Jorge Alvarez')
    expect(personAskedAbout("I'm Jorge's daughter")).toBe('Jorge Alvarez')
    expect(personAskedAbout('is mr alvarez in?')).toBe('Jorge Alvarez')
    expect(personAskedAbout('When is Mia Brennan seen?')).toBe('Mia Brennan')
    expect(personAskedAbout("Hi, I'm Mia, can I book?")).toBeUndefined()
    expect(personAskedAbout('My name is Wei Chen and I need a check-up')).toBeUndefined()
    expect(personAskedAbout('Can I book Tuesday?')).toBeUndefined()
    expect(personAskedAbout('Is Miami far?')).toBeUndefined()
  })

  it('find the booking under discussion, newest text first, in 24-hour form', () => {
    expect(findSlot(['I can breathe', 'I can book Wednesday at 11:00. Shall I go ahead?'])).toBe('Wednesday at 11:00')
    expect(findSlot(['Can I come on tuesday at 2pm?'])).toBe('Tuesday at 14:00')
    expect(findSlot(['tomorrow at 9:30 am please'])).toBe('tomorrow at 09:30')
    expect(findSlot(['I have been ill for 3 days since Monday'])).toBeUndefined()
  })

  it("find the patient's first name, and never a name from today's list", () => {
    expect(firstName(["Hi, I'm Maya. Can I book?"])).toBe('Maya')
    expect(firstName([DAUGHTER])).toBeUndefined()
    expect(firstName(["I'm Not sure"])).toBeUndefined()
  })

  it('quote the symptom back in plain words', () => {
    expect(symptomOf(CHEST)).toBe('the pressure in your chest and the numb arm')
    expect(symptomOf("I'm gasping, I can't breathe")).toBe('the trouble breathing')
    expect(symptomOf('I feel odd')).toBe("what you've described")
  })
})
