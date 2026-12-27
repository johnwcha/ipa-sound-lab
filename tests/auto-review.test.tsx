// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoReview } from '../src/AutoReview'
import { QuizPage } from '../src/QuizPage'
import { emptyProgress } from '../src/data/model'
import type { VocabEntry } from '../src/data/model'

class Utterance {
  text: string
  lang = ''
  voice: { lang: string; localService: boolean } | undefined
  rate = 1
  onend: (() => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  constructor(text: string) { this.text = text }
}
const voices = [{ lang: 'zh-CN', localService: true }, { lang: 'en-US', localService: true }]
let spoken: Utterance[]
const cancel = vi.fn()
const entry = (term: string, meaning: string): VocabEntry => ({
  term, translations: [`n. ${meaning}`], parts: ['noun'], uk: { ipa: '', audio: '' }, us: { ipa: '', audio: 'https://example.test/unused.mp3' },
  forms: [], examples: [], sourceUrl: '', addedAt: 1,
})
const entries = [entry('january', '一月'), entry('february', '二月')]
const decks = [{ value: 'all', label: '全部词汇', count: 2 }]
function fixture() { return render(<AutoReview available={entries} deck="all" decks={decks} onDeckChange={vi.fn()} onActivity={vi.fn()} />) }
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const start = () => click('▶ 开始自动复习')
async function endSpeech() { await act(async () => { spoken.at(-1)?.onend?.() }) }
async function tick(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
async function finishEnglishRepeats() { await endSpeech(); await tick(800); await endSpeech(); await tick(800); await endSpeech() }

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  spoken = []
  cancel.mockClear()
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance)
  vi.stubGlobal('speechSynthesis', { speak: (utterance: Utterance) => spoken.push(utterance), getVoices: () => voices, cancel })
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('Auto Review', () => {
  it('reads the Chinese sense once, waits five full seconds, reads slow US English three times and advances after the gap', async () => {
    fixture(); start()
    expect(spoken.map(s => [s.text, s.lang])).toEqual([['一月', 'zh-CN']])
    expect(spoken[0].voice?.lang).toBe('zh-CN')
    expect(spoken[0].rate).toBe(0.95)
    await tick(3000)
    expect(spoken).toHaveLength(1)
    expect(screen.queryByText('january')).toBeNull()
    await endSpeech()
    expect(screen.getByLabelText('剩余 5 秒')).toBeTruthy()
    await tick(4999); expect(spoken).toHaveLength(1)
    await tick(1)
    expect(spoken.map(s => [s.text, s.lang])).toEqual([['一月', 'zh-CN'], ['january', 'en-US']])
    expect(spoken[1].voice?.lang).toBe('en-US')
    expect(spoken[1].rate).toBe(0.7)
    expect(screen.getByText('🔊 美式朗读 1 / 3')).toBeTruthy()
    expect(screen.getByText('january')).toBeTruthy()
    await endSpeech()
    await tick(799); expect(spoken).toHaveLength(2)
    await tick(1); expect(spoken.at(-1)?.text).toBe('january')
    expect(screen.getByText('🔊 美式朗读 2 / 3')).toBeTruthy()
    await endSpeech(); await tick(799); expect(spoken).toHaveLength(3)
    await tick(1); expect(spoken.at(-1)?.text).toBe('january')
    expect(screen.getByText('🔊 美式朗读 3 / 3')).toBeTruthy()
    expect(spoken.slice(1).map(s=>[s.text,s.lang,s.rate])).toEqual(Array.from({length:3},()=>['january','en-US',0.7]))
    await endSpeech()
    await tick(1999); expect(spoken).toHaveLength(4)
    await tick(1)
    expect(spoken.at(-1)?.text).toBe('二月')
    await endSpeech(); await tick(5000); expect(spoken.at(-1)?.text).toBe('february')
    await finishEnglishRepeats(); await tick(2000)
    expect(screen.getByText('本轮完成')).toBeTruthy()
    expect(spoken).toHaveLength(8)
    expect(spoken.slice(5).map(s=>[s.text,s.lang,s.rate])).toEqual(Array.from({length:3},()=>['february','en-US',0.7]))
  })
  it('adjusts English speed in setup and playback without interrupting speech, and remembers the setting', async () => {
    const view = fixture()
    const slider = () => screen.getByRole('slider', { name: '英语朗读速度' }) as HTMLInputElement
    expect(slider().value).toBe('0.7')
    expect(slider().min).toBe('0.5'); expect(slider().max).toBe('1.5'); expect(slider().step).toBe('0.1')
    fireEvent.change(slider(), { target: { value: '0.5' } })
    expect(screen.getByText('0.5×', { exact: true })).toBeTruthy()
    start(); expect(spoken[0].rate).toBe(0.95)
    await endSpeech(); await tick(5000); expect(spoken[1].rate).toBe(0.5)
    const before = cancel.mock.calls.length
    fireEvent.change(slider(), { target: { value: '1.2' } })
    expect(cancel.mock.calls.length).toBe(before)
    expect(spoken[1].rate).toBe(0.5)
    expect(spoken[1].onend).not.toBeNull()
    await endSpeech(); await tick(800)
    expect(spoken[2].rate).toBe(1.2)
    await endSpeech(); await tick(800); expect(spoken[3].rate).toBe(1.2)
    await endSpeech(); await tick(2000); expect(spoken[4].rate).toBe(0.95)
    await endSpeech(); await tick(5000); expect(spoken[5].rate).toBe(1.2)
    click('停止'); expect(slider().value).toBe('1.2')
    view.unmount(); fixture(); expect(slider().value).toBe('1.2')
  })
  it('handles missing or malformed saved rate and constrains it to the slider range', () => {
    const key = 'cijian-auto-review-english-rate'
    window.localStorage.setItem(key, 'not a number')
    const view = fixture()
    const slider = () => screen.getByRole('slider', { name: '英语朗读速度' }) as HTMLInputElement
    expect(slider().value).toBe('0.7')
    view.unmount(); window.localStorage.setItem(key, '4')
    const view2 = fixture(); expect(slider().value).toBe('1.5')
    view2.unmount(); window.localStorage.setItem(key, '0.01')
    fixture(); expect(slider().value).toBe('0.5')
  })
  it('pauses the recall countdown, resumes remaining time, and cancels on stop', async () => {
    fixture(); start(); await endSpeech(); await tick(2000)
    click('暂停'); expect(screen.getAllByText('已暂停').length).toBeGreaterThan(0)
    await tick(7000); expect(spoken).toHaveLength(1)
    click('继续'); await tick(2999); expect(spoken).toHaveLength(1)
    await tick(1); expect(spoken.at(-1)?.lang).toBe('en-US')
    click('停止'); expect(screen.getByText('自动朗读设置')).toBeTruthy()
    await tick(60000); expect(spoken).toHaveLength(2)
    expect(cancel).toHaveBeenCalled()
  })
  it('pauses between English repetitions and resumes the remaining gap without restarting the whole card', async () => {
    fixture(); start(); await endSpeech(); await tick(5000)
    await endSpeech(); await tick(300); click('暂停')
    await tick(5000); expect(spoken).toHaveLength(2)
    click('继续'); await tick(499); expect(spoken).toHaveLength(2)
    await tick(1); expect(spoken.at(-1)?.text).toBe('january')
    expect(screen.getByText('🔊 美式朗读 2 / 3')).toBeTruthy()
    click('暂停'); expect(spoken.at(-1)?.onend).toBeNull()
    click('继续'); expect(screen.getByText('🔊 美式朗读 2 / 3')).toBeTruthy()
    await endSpeech(); await tick(800); expect(screen.getByText('🔊 美式朗读 3 / 3')).toBeTruthy()
    await endSpeech(); await tick(2000); expect(spoken.at(-1)?.text).toBe('二月')
  })
  it('replays, skips without overlapping utterances, and aborts when unmounted', async () => {
    const view = fixture(); start()
    const first = spoken[0]
    click('下一张')
    expect(first.onend).toBeNull()
    expect(spoken.at(-1)?.text).toBe('二月')
    click('重播当前卡片'); expect(spoken.at(-1)?.text).toBe('二月')
    click('上一张'); expect(spoken.at(-1)?.text).toBe('一月')
    view.unmount(); await tick(60000)
    expect(spoken).toHaveLength(4)
    expect(spoken.at(-1)?.onend).toBeNull()
  })
  it('accepts adjustable time, loops after the last card, and supports a zero gap', async () => {
    fixture(); click('3'); click('循环播放')
    fireEvent.change(screen.getByLabelText('卡片间隔'), { target: { value: 0 } })
    start()
    await endSpeech(); await tick(3000); await finishEnglishRepeats(); await tick(0)
    expect(spoken.at(-1)?.text).toBe('二月')
    await endSpeech(); await tick(3000); await finishEnglishRepeats(); await tick(0)
    expect(spoken.at(-1)?.text).toBe('一月')
    expect(screen.queryByText('本轮完成')).toBeNull()
  })
  it('shows a recoverable TTS error and never starts an empty deck', async () => {
    const view = fixture(); start()
    await act(async () => { spoken[0].onerror?.({ error: 'language-unavailable' }) })
    expect(screen.getAllByText('朗读中断').length).toBeGreaterThan(0)
    click('重试'); expect(spoken.at(-1)?.text).toBe('一月')
    view.unmount()
    render(<AutoReview available={[]} deck="all" decks={decks} onDeckChange={vi.fn()} onActivity={vi.fn()} />)
    expect((screen.getByRole('button', { name: '▶ 开始自动复习' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('keeps manual flashcards and quiz results separate, and stops auto TTS on switching back', async () => {
    const onPlay = vi.fn(), onComplete = vi.fn(() => true)
    render(<QuizPage entries={entries} progress={emptyProgress} onComplete={onComplete} canEdit onPlay={onPlay} onActivity={vi.fn()} />)
    const flash = screen.getByRole('region', { name: '闪卡复习' })
    expect(within(flash).getByText('january')).toBeTruthy()
    fireEvent.click(within(flash).getByRole('button', { name: '翻开卡片查看释义' }))
    fireEvent.click(within(flash).getByRole('button', { name: '🔊 美式' }))
    expect(onPlay).toHaveBeenCalledWith(entries[0], 'us')
    click('自动复习'); start(); await endSpeech(); click('手动闪卡')
    await tick(10000)
    expect(spoken).toHaveLength(1)
    expect(onComplete).not.toHaveBeenCalled()
    expect(within(flash).getByText('january')).toBeTruthy()
  })
})
