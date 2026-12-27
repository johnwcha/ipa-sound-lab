import { useEffect, useRef, useState } from 'react'
import { meaningGroups, meaningSummary } from './data/dictionary'
import type { VocabEntry } from './data/model'
import './AutoReview.css'

type Phase = 'chinese' | 'recall' | 'english' | 'english-repeat-gap' | 'gap'
type Mode = 'setup' | 'playing' | 'paused' | 'complete' | 'error'
type Status = { mode: Mode; phase: Phase; index: number; remaining: number; englishRepeat: number; total: number; card?: VocabEntry; settings?: Settings; message?: string }
type Settings = { recall: number; gap: number; shuffle: boolean; loop: boolean }
type Session = { cards: VocabEntry[]; settings: Settings; index: number; phase: Phase; remaining: number; deadline: number; englishRepeat: number }
type Option = { value: string; label: string; count: number }

const DEFAULT_ENGLISH_RATE = 0.7
const MIN_ENGLISH_RATE = 0.5
const MAX_ENGLISH_RATE = 1.5
const ENGLISH_RATE_KEY = 'cijian-auto-review-english-rate'
const CHINESE_RATE = 0.95
function normalizeEnglishRate(value: number) {
  return Number.isFinite(value) ? Math.round(Math.min(MAX_ENGLISH_RATE, Math.max(MIN_ENGLISH_RATE, value)) * 10) / 10 : DEFAULT_ENGLISH_RATE
}
function loadEnglishRate() {
  try {
    const stored = window.localStorage.getItem(ENGLISH_RATE_KEY)
    return stored !== null && stored.trim() !== '' ? normalizeEnglishRate(Number(stored)) : DEFAULT_ENGLISH_RATE
  } catch { return DEFAULT_ENGLISH_RATE }
}

function EnglishRateSlider({ rate, onChange, active = false }: { rate: number; onChange: (value: number) => void; active?: boolean }) {
  return <div className={active ? "auto-speed auto-speed-active" : "auto-setting auto-speed"}>
    <div className="auto-label"><label htmlFor="auto-english-rate">英语朗读速度</label><output htmlFor="auto-english-rate">{rate.toFixed(1)}×</output></div>
    <input id="auto-english-rate" type="range" min={MIN_ENGLISH_RATE} max={MAX_ENGLISH_RATE} step={0.1} value={rate} aria-valuetext={rate.toFixed(1) + ' 倍速'} onChange={event => onChange(Number(event.target.value))} />
    <div className="auto-speed-scale" aria-hidden="true"><span>0.5× 慢</span><span>1.0× 正常</span><span>1.5× 快</span></div>
    {active && <p className="auto-speed-hint">调整后从下一次英文朗读生效。</p>}
  </div>
}
const ENGLISH_REPETITIONS = 3
const ENGLISH_REPEAT_GAP_MS = 800

const defaults: Settings = { recall: 5, gap: 2, shuffle: false, loop: false }
const initialStatus: Status = { mode: 'setup', phase: 'chinese', index: 0, remaining: 0, englishRepeat: 1, total: 0 }
const cancelled = () => new DOMException('Review cancelled', 'AbortError')

function reviewMeaning(entry: VocabEntry) {
  // Keep the saved Chinese senses but omit grammatical labels such as 名词.
  return meaningGroups(entry.translations, entry.parts).flatMap(group => group.senses.map(sense => sense.text)).join('；') || meaningSummary(entry)
}

function shuffleCards(cards: VocabEntry[]) {
  const shuffled = [...cards]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

function speakReview(text: string, lang: 'zh-CN' | 'en-US', rate: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(cancelled()); return }
    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      reject(new Error('此浏览器不支持语音朗读。请尝试 Chrome 或其他支持朗读的浏览器。')); return
    }
    const synth = window.speechSynthesis
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = lang
    utterance.rate = rate
    // Match the requested dialect when the device exposes its voices.
    const voices = synth.getVoices().filter(voice => voice.lang.replace('_', '-').toLowerCase() === lang.toLowerCase())
    const voice = voices.find(voice => voice.localService) ?? voices[0]
    if (voice) utterance.voice = voice

    let settled = false
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const finish = (error?: Error, cancelSpeech = false) => {
      if (settled) return
      settled = true
      if (watchdog !== undefined) clearTimeout(watchdog)
      signal.removeEventListener('abort', onAbort)
      utterance.onend = null
      utterance.onerror = null
      if (cancelSpeech) synth.cancel()
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => finish(cancelled(), true)
    signal.addEventListener('abort', onAbort, { once: true })
    utterance.onend = () => finish()
    utterance.onerror = event => finish(new Error(`语音朗读未完成（${event.error}）。请检查设备是否安装普通话及美式英语语音，然后重试。`))
    watchdog = setTimeout(() => finish(new Error('语音朗读没有回应，请检查设备的语音设置后重试。'), true), Math.min(120000, 25000 + text.length * 350))
    try { synth.speak(utterance) } catch { finish(new Error('无法启动语音朗读，请重试。'), true) }
  })
}

export function AutoReview({ available, deck, decks, onDeckChange, onActivity }: {
  available: VocabEntry[]; deck: string; decks: Option[]; onDeckChange: (deck: string) => void; onActivity: (term?: string) => void
}) {
  const [settings, setSettings] = useState<Settings>(defaults)
  const [custom, setCustom] = useState(false)
  const [englishRate, setEnglishRate] = useState(loadEnglishRate)
  const englishRateRef = useRef(englishRate)
  function changeEnglishRate(value: number) {
    const rate = normalizeEnglishRate(value)
    englishRateRef.current = rate
    setEnglishRate(rate)
    try { window.localStorage.setItem(ENGLISH_RATE_KEY, String(rate)) } catch { /* Storage may be unavailable. */ }
  }
  const [status, setStatus] = useState<Status>(initialStatus)
  const sessionRef = useRef<Session | null>(null)
  const controller = useRef<AbortController | null>(null)
  const modeRef = useRef<Mode>('setup')

  const update = (mode: Mode, message?: string) => {
    modeRef.current = mode
    const session = sessionRef.current
    setStatus(session ? { mode, index: session.index, phase: session.phase, remaining: Math.ceil(session.remaining / 1000), englishRepeat: session.englishRepeat, total: session.cards.length, card: session.cards[session.index], settings: session.settings, message } : initialStatus)
  }

  function cancelRun() {
    controller.current?.abort()
    controller.current = null
  }

  function stop() {
    cancelRun()
    sessionRef.current = null
    update('setup')
  }

  function waitPhase(session: Session, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(cancelled()); return }
      session.deadline = Date.now() + session.remaining
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        session.remaining = Math.max(0, session.deadline - Date.now())
        cleanup()
        reject(cancelled())
      }
      const tick = () => {
        if (signal.aborted) { onAbort(); return }
        session.remaining = Math.max(0, session.deadline - Date.now())
        update('playing')
        if (!session.remaining) { cleanup(); resolve(); return }
        // Keep a real deadline (rather than decrementing a counter) and update the visible seconds.
        timer = setTimeout(tick, Math.min(1000, session.remaining))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      tick()
    })
  }

  async function run(session: Session, signal: AbortSignal) {
    try {
      while (!signal.aborted) {
        const card = session.cards[session.index]
        if (!card) { update('complete'); return }
        update('playing')
        if (session.phase === 'chinese') {
          onActivity(card.term)
          await speakReview(reviewMeaning(card), 'zh-CN', CHINESE_RATE, signal)
          if (signal.aborted) return
          session.phase = 'recall'
          session.remaining = session.settings.recall * 1000
        } else if (session.phase === 'recall') {
          await waitPhase(session, signal)
          if (signal.aborted) return
          session.phase = 'english'
          session.remaining = 0
        } else if (session.phase === 'english') {
          await speakReview(card.term, 'en-US', englishRateRef.current, signal)
          if (signal.aborted) return
          if (session.englishRepeat < ENGLISH_REPETITIONS) {
            session.phase = 'english-repeat-gap'
            session.remaining = ENGLISH_REPEAT_GAP_MS
          } else {
            session.phase = 'gap'
            session.remaining = session.settings.gap * 1000
          }
        } else if (session.phase === 'english-repeat-gap') {
          await waitPhase(session, signal)
          if (signal.aborted) return
          session.englishRepeat += 1
          session.phase = 'english'
          session.remaining = 0
        } else {
          await waitPhase(session, signal)
          if (signal.aborted) return
          if (session.index === session.cards.length - 1 && !session.settings.loop) {
            update('complete'); return
          }
          session.index = (session.index + 1) % session.cards.length
          session.englishRepeat = 1
          session.phase = 'chinese'
          session.remaining = 0
        }
      }
    } catch (error) {
      if (!signal.aborted) update('error', error instanceof Error ? error.message : '朗读失败，请重试。')
    }
  }

  function playSession() {
    const session = sessionRef.current
    if (!session) return
    cancelRun()
    const next = new AbortController()
    controller.current = next
    // Stop another device TTS utterance before starting our exclusive review sequence.
    window.speechSynthesis?.cancel()
    void run(session, next.signal)
  }

  function start() {
    if (!available.length) return
    sessionRef.current = {
      cards: settings.shuffle ? shuffleCards(available) : [...available],
      settings: { ...settings, recall: Math.max(1, Math.min(60, Math.round(settings.recall || 5))) },
      index: 0, phase: 'chinese', remaining: 0, deadline: 0, englishRepeat: 1,
    }
    playSession()
  }

  function pause(message?: string) {
    if (modeRef.current !== 'playing') return
    cancelRun()
    update('paused', message)
  }

  function goTo(index: number) {
    const session = sessionRef.current
    if (!session) return
    cancelRun()
    session.index = Math.min(Math.max(0, index), session.cards.length - 1)
    session.englishRepeat = 1
    session.phase = 'chinese'
    session.remaining = 0
    playSession()
  }

  // A hidden mobile WebView may suspend timers or speech. Pause instead of losing cards.
  useEffect(() => {
    function onVisibility() {
      if (document.hidden && modeRef.current === 'playing') {
        controller.current?.abort()
        controller.current = null
        modeRef.current = 'paused'
        const session = sessionRef.current
        if (session) setStatus({ mode: 'paused', index: session.index, phase: session.phase, remaining: Math.ceil(session.remaining / 1000), englishRepeat: session.englishRepeat, total: session.cards.length, card: session.cards[session.index], settings: session.settings, message: '页面已切换，返回后可继续。' })
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      controller.current?.abort()
      controller.current = null
    }
  }, [])

  const current = status.card
  const reviewSettings = status.settings
  const visibleAnswer = status.phase === 'english' || status.phase === 'english-repeat-gap' || status.phase === 'gap'
  const stageLabel = status.mode === 'error' ? '朗读中断' : status.mode === 'paused' ? '已暂停' : status.phase === 'chinese' ? '中文朗读' : status.phase === 'recall' ? '等待回答' : status.phase === 'english' ? '美式英语' : status.phase === 'english-repeat-gap' ? '准备再次朗读' : '准备下一张'

  if (status.mode === 'setup') return <div className="auto-review">
    <div className="auto-setup">
      <h3>自动朗读设置</h3><p className="auto-subtitle">普通话 → 美式英语（朗读 3 次）</p>
      <div className="auto-setting auto-setting-inline"><label htmlFor="auto-deck">复习词组</label><select id="auto-deck" value={deck} onChange={event => onDeckChange(event.target.value)}>{decks.map(item => <option key={item.value} value={item.value}>{item.label} · {item.count} 张</option>)}</select></div>
      <div className="auto-setting"><div className="auto-label"><span id="auto-recall-label">回答等待时间</span><small>秒</small></div>
        <div className="auto-options auto-times" role="group" aria-labelledby="auto-recall-label">
          {[3, 5, 8, 10].map(n => <button key={n} type="button" aria-pressed={!custom && settings.recall === n} className={!custom && settings.recall === n ? 'selected' : ''} onClick={() => { setCustom(false); setSettings(s => ({ ...s, recall: n })) }}>{n}</button>)}
          <button type="button" aria-pressed={custom} className={custom ? 'selected' : ''} onClick={() => setCustom(true)}>自定义</button>
        </div>
        {custom && <label className="auto-custom">等待秒数（1–60）<input type="number" min={1} max={60} value={settings.recall} onChange={e => setSettings(s => ({ ...s, recall: Number(e.target.value) }))} /></label>}
      </div>
      <EnglishRateSlider rate={englishRate} onChange={changeEnglishRate} />
      <div className="auto-setting auto-setting-inline"><label htmlFor="auto-gap">卡片间隔</label><select id="auto-gap" value={settings.gap} onChange={event => setSettings(s => ({ ...s, gap: Number(event.target.value) }))}>{[0, 1, 2, 3, 5].map(n => <option key={n} value={n}>{n} 秒</option>)}</select></div>
      <div className="auto-setting"><div className="auto-label" id="auto-order-label">播放顺序</div><div className="auto-options" role="group" aria-labelledby="auto-order-label"><button type="button" aria-pressed={!settings.shuffle} className={!settings.shuffle ? 'selected' : ''} onClick={() => setSettings(s => ({ ...s, shuffle: false }))}>顺序播放</button><button type="button" aria-pressed={settings.shuffle} className={settings.shuffle ? 'selected' : ''} onClick={() => setSettings(s => ({ ...s, shuffle: true }))}>随机播放</button></div></div>
      <div className="auto-setting"><div className="auto-label" id="auto-repeat-label">重复方式</div><div className="auto-options" role="group" aria-labelledby="auto-repeat-label"><button type="button" aria-pressed={!settings.loop} className={!settings.loop ? 'selected' : ''} onClick={() => setSettings(s => ({ ...s, loop: false }))}>单轮复习</button><button type="button" aria-pressed={settings.loop} className={settings.loop ? 'selected' : ''} onClick={() => setSettings(s => ({ ...s, loop: true }))}>循环播放</button></div></div>
      <button className="auto-primary" type="button" disabled={!available.length || (custom && (!Number.isFinite(settings.recall) || settings.recall < 1 || settings.recall > 60))} onClick={start}>▶ 开始自动复习</button>
    </div>
    {!available.length && <p className="auto-notice">这组还没有卡片，请选择其他词组。</p>}
    <p className="auto-note">使用设备语音朗读，无需录音。自动复习不会影响测验成绩。</p>
  </div>

  if (status.mode === 'complete') return <div className="auto-review auto-complete"><div className="auto-card"><div className="auto-badge">本轮完成</div><h3>{status.total} 张卡片</h3><p>已完成一轮自动复习。</p><button type="button" className="auto-primary" onClick={start}>再来一轮</button><button type="button" className="auto-secondary" onClick={stop}>返回设置</button></div></div>

  if (!current || !reviewSettings) return null
  const total = status.total
  const recallFraction = Math.max(0, Math.min(1, status.remaining / reviewSettings.recall))
  return <div className="auto-review">
    <div className="auto-progress"><strong>{status.mode === 'paused' ? '已暂停' : status.mode === 'error' ? '朗读中断' : '自动复习中'}</strong><span>{status.index + 1} / {total} 张</span></div>
    <div className="auto-progress-track" role="progressbar" aria-label="复习进度" aria-valuenow={status.index + 1} aria-valuemin={0} aria-valuemax={total}><span style={{ width: `${(status.index + 1) / total * 100}%` }} /></div>
    <div className="auto-card">
      <div className="auto-badge" role="status">{stageLabel}</div><span className="auto-meaning-label">中文释义</span>
      <strong className="auto-chinese">{reviewMeaning(current)}</strong>
      {visibleAnswer ? <div className="auto-answer"><strong lang="en-US">{current.term}</strong>{current.us.ipa && <span className="auto-ipa">{current.us.ipa}</span>}<span className="auto-badge">🔊 美式朗读 {status.englishRepeat} / {ENGLISH_REPETITIONS}</span><p>{status.phase === 'gap' ? `${status.remaining} 秒后进入下一张` : status.phase === 'english-repeat-gap' ? '短暂停顿后再次朗读' : status.englishRepeat < ENGLISH_REPETITIONS ? '跟着练习发音' : `朗读结束后 ${reviewSettings.gap} 秒进入下一张`}</p></div>
        : status.phase === 'recall' ? <><div className="auto-countdown" style={{ background: `conic-gradient(var(--green) ${recallFraction * 360}deg, #e2e7dd 0deg)` }} aria-label={`剩余 ${status.remaining} 秒`}><div><strong>{status.remaining}</strong><small>秒</small></div></div><p className="auto-prompt">请想一想英文答案…</p></> : <p className="auto-prompt">{status.mode === 'error' ? '中文朗读未完成，请重试。' : status.mode === 'paused' ? '继续后重新朗读中文。' : '🔊 正在朗读中文…'}</p>}
    </div>
    {status.message && <p className="auto-notice" role="status">{status.message}</p>}
    <div className="auto-transport" role="group" aria-label="自动复习播放控制">
      <button type="button" aria-label="上一张" disabled={status.index === 0} onClick={() => goTo(status.index - 1)}><b aria-hidden="true">‹</b><span>上一张</span></button>
      <button type="button" aria-label="重播当前卡片" onClick={() => goTo(status.index)}><b aria-hidden="true">↻</b><span>重播</span></button>
      <button className="auto-active-control" type="button" aria-label={status.mode === 'playing' ? '暂停' : status.mode === 'error' ? '重试' : '继续'} onClick={() => status.mode === 'playing' ? pause() : playSession()}><b aria-hidden="true">{status.mode === 'playing' ? 'Ⅱ' : '▶'}</b><span>{status.mode === 'playing' ? '暂停' : status.mode === 'error' ? '重试' : '继续'}</span></button>
      <button type="button" aria-label="下一张" disabled={status.index === total - 1} onClick={() => goTo(status.index + 1)}><b aria-hidden="true">›</b><span>下一张</span></button>
      <button type="button" aria-label="停止" onClick={stop}><b aria-hidden="true">■</b><span>停止</span></button>
    </div>
    <EnglishRateSlider rate={englishRate} onChange={changeEnglishRate} active />
    <p className="auto-note">普通话 → {reviewSettings.recall} 秒等待 → 美式英语 × 3</p>
  </div>
}
