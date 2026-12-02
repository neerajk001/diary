import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import {
  createKdfConfig,
  decryptEntry,
  encryptEntry,
  unlockKey,
} from './crypto'
import type { Entry, KdfConfig, Moment } from './crypto'
import {
  getConfig,
  getRecords,
  replaceBackup,
  saveConfig,
  saveRecord,
} from './storage'
import type { Backup } from './storage'

type Screen = 'loading' | 'setup' | 'locked' | 'ready' | 'error'
type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'

function todayString(): string {
  const now = new Date()
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 10)
}

function prettyDate(date: string): string {
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function currentTime(): string {
  const now = new Date()
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

function newMoment(time: string | null = currentTime()): Moment {
  return { id: crypto.randomUUID(), time, text: '' }
}

function newEntry(date: string): Entry {
  return { id: crypto.randomUUID(), date, moments: [newMoment()] }
}

function isEntryContent(entry: Entry): boolean {
  return entry.moments.some((moment) => moment.text.length > 0)
}

function sortedMoments(entry: Entry): Moment[] {
  return entry.moments
    .map((moment, index) => ({ moment, index }))
    .sort((a, b) => {
      if (a.moment.time === null) return b.moment.time === null ? a.index - b.index : -1
      if (b.moment.time === null) return 1
      return a.moment.time.localeCompare(b.moment.time) || a.index - b.index
    })
    .map(({ moment }) => moment)
}

function entryPreview(entry: Entry): string {
  const moments = sortedMoments(entry)
  let latestText = ''
  for (let index = moments.length - 1; index >= 0; index--) {
    const text = moments[index].text.trim().split('\n')[0]
    if (text) {
      latestText = text
      break
    }
  }
  const count = entry.moments.length
  return `${count} ${count === 1 ? 'moment' : 'moments'}${latestText ? ` · ${latestText}` : ''}`
}

function isBackup(value: unknown): value is Backup {
  if (!value || typeof value !== 'object') return false
  const backup = value as Partial<Backup>
  return (backup.version === 1 || backup.version === 2) &&
    typeof backup.config === 'object' &&
    backup.config !== null &&
    Array.isArray(backup.entries)
}

export default function App() {
  const [screen, setScreen] = useState<Screen>('loading')
  const [config, setConfig] = useState<KdfConfig | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [message, setMessage] = useState('')
  const [entries, setEntries] = useState<Entry[]>([])
  const [active, setActive] = useState<Entry>(() => newEntry(todayString()))
  const [activeMomentId, setActiveMomentId] = useState(() => active.moments[0].id)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [writingMode, setWritingMode] = useState(false)
  const [showPassphraseUnlock, setShowPassphraseUnlock] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [importPassphrase, setImportPassphrase] = useState('')
  const keyRef = useRef<CryptoKey | null>(null)
  const resumeKeyRef = useRef<CryptoKey | null>(null)
  const activeRef = useRef(active)
  const entriesRef = useRef(entries)
  const savedIdsRef = useRef(new Set<string>())
  const timerRef = useRef<number | undefined>(undefined)
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve())
  const flushRef = useRef<() => Promise<void>>(async () => {})
  const lockingRef = useRef(false)
  const importRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const writingExitRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    getConfig()
      .then((stored) => {
        setConfig(stored ?? null)
        setScreen(stored ? 'locked' : 'setup')
      })
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : 'Could not open journal storage.')
        setScreen('error')
      })
  }, [])

  const persist = useCallback((entry: Entry, key: CryptoKey) => {
    const shouldSave = isEntryContent(entry) || savedIdsRef.current.has(entry.id)
    if (!shouldSave) return Promise.resolve()
    const task = saveQueueRef.current.catch(() => {}).then(async () => {
      await saveRecord(await encryptEntry(key, entry))
      savedIdsRef.current.add(entry.id)
      entriesRef.current = [
        ...entriesRef.current.filter((item) => item.date !== entry.date),
        entry,
      ]
      setEntries(entriesRef.current)
    })
    saveQueueRef.current = task
    return task
  }, [])

  const flush = useCallback(async () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    const key = keyRef.current
    if (key) await persist(activeRef.current, key)
  }, [persist])
  flushRef.current = flush

  const lock = useCallback(async () => {
    if (!keyRef.current || lockingRef.current) return
    const currentKey = keyRef.current
    lockingRef.current = true
    let saveFailed = false
    try {
      await flushRef.current()
    } catch {
      saveFailed = true
    }
    keyRef.current = null
    resumeKeyRef.current = currentKey
    activeRef.current = newEntry(todayString())
    entriesRef.current = []
    savedIdsRef.current.clear()
    setActive(activeRef.current)
    setEntries([])
    setSaveStatus('idle')
    setWritingMode(false)
    setShowPassphraseUnlock(false)
    setMessage(saveFailed ? 'The latest edit could not be saved before locking.' : '')
    setPassphrase('')
    setScreen('locked')
    lockingRef.current = false
  }, [])

  useEffect(() => {
    if (screen !== 'ready') return

    let timeout = window.setTimeout(() => { void lock() }, 60_000)
    const resetInactivity = () => {
      window.clearTimeout(timeout)
      timeout = window.setTimeout(() => { void lock() }, 60_000)
    }
    const hide = () => {
      if (document.visibilityState === 'hidden') void lock()
    }
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel']
    events.forEach((event) => window.addEventListener(event, resetInactivity, { passive: true }))
    document.addEventListener('visibilitychange', hide)
    return () => {
      window.clearTimeout(timeout)
      events.forEach((event) => window.removeEventListener(event, resetInactivity))
      document.removeEventListener('visibilitychange', hide)
    }
  }, [lock, screen])

  useEffect(() => {
    if (screen !== 'ready' || !keyRef.current) return
    setSaveStatus('saving')
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined
      const key = keyRef.current
      if (!key) return
      const entry = activeRef.current
      void persist(entry, key)
        .then(() => setSaveStatus(
          isEntryContent(entry) || savedIdsRef.current.has(entry.id) ? 'saved' : 'idle',
        ))
        .catch(() => setSaveStatus('error'))
    }, 1_000)
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current)
        timerRef.current = undefined
      }
    }
  }, [active, persist, screen])

  const openJournal = useCallback(async (key: CryptoKey) => {
    const records = await getRecords()
    const decrypted = await Promise.all(records.map((record) => decryptEntry(key, record)))
    const unique = Array.from(new Map(decrypted.map((entry) => [entry.date, entry])).values())
    entriesRef.current = unique
    savedIdsRef.current = new Set(unique.map((entry) => entry.id))
    resumeKeyRef.current = null
    keyRef.current = key
    setEntries(unique)
    const todayEntry = unique.find((entry) => entry.date === todayString()) ?? newEntry(todayString())
    setActive(todayEntry)
    setActiveMomentId(sortedMoments(todayEntry)[todayEntry.moments.length - 1].id)
    setSaveStatus('idle')
    setWritingMode(false)
    setPassphrase('')
    setConfirmation('')
    setMessage('')
    setScreen('ready')
  }, [])

  async function submitLock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setMessage('')
    if (passphrase.length < 8) {
      setMessage('Use a passphrase with at least 8 characters.')
      return
    }
    if (screen === 'setup' && passphrase !== confirmation) {
      setMessage('The passphrases do not match.')
      return
    }

    try {
      if (screen === 'setup') {
        const created = await createKdfConfig(passphrase)
        await saveConfig(created.config)
        setConfig(created.config)
        await openJournal(created.key)
      } else if (config) {
        await openJournal(await unlockKey(passphrase, config))
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not unlock journal.')
    }
  }

  async function resumeJournal() {
    const key = resumeKeyRef.current
    if (!key) return
    try {
      await openJournal(key)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not resume journal.')
    }
  }

  function changeMoment(momentId: string, changes: Partial<Pick<Moment, 'time' | 'text'>>) {
    const updated = {
      ...activeRef.current,
      moments: activeRef.current.moments.map((moment) =>
        moment.id === momentId ? { ...moment, ...changes } : moment,
      ),
    }
    activeRef.current = updated
    setActive(updated)
  }

  function addMoment() {
    const moment = newMoment()
    const updated = { ...activeRef.current, moments: [...activeRef.current.moments, moment] }
    activeRef.current = updated
    setActive(updated)
    setActiveMomentId(moment.id)
    setSaveStatus('idle')
  }

  function finishWriting() {
    setWritingMode(false)
    textareaRef.current?.blur()
  }

  async function exportBackup() {
    if (!config) return
    try {
      await flush()
      const backup: Backup = { version: 2, config, entries: await getRecords() }
      const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `notes-backup-${todayString()}.json`
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
      setMessage('Encrypted backup exported.')
    } catch {
      setMessage('Could not export backup.')
    }
  }

  async function importBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !config || !keyRef.current) return
    setMessage('')
    try {
      const parsed: unknown = JSON.parse(await file.text())
      if (!isBackup(parsed)) throw new Error('This is not a supported Notes backup.')
      const importKey = await unlockKey(importPassphrase, parsed.config)
      const decrypted = await Promise.all(parsed.entries.map((record) => decryptEntry(importKey, record)))
      const duplicateDates = new Set<string>()
      for (const entry of decrypted) {
        if (duplicateDates.has(entry.date)) throw new Error('Backup has more than one entry for a date.')
        duplicateDates.add(entry.date)
      }
      await flush()
      await replaceBackup(parsed)
      setConfig(parsed.config)
      await openJournal(importKey)
      setShowImportDialog(false)
      setImportPassphrase('')
      setMessage('Backup restored.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not restore backup.')
    }
  }

  function selectEntry(entry: Entry) {
    void flush().catch(() => {
      setSaveStatus('error')
      setMessage('Could not save the current entry.')
    })
    activeRef.current = entry
    setActive(entry)
    setActiveMomentId(sortedMoments(entry)[entry.moments.length - 1].id)
    setSaveStatus('idle')
    setMessage('')
  }

  function beginImport() {
    setMessage('')
    setImportPassphrase('')
    setShowImportDialog(true)
  }

  const sortedEntries = [...entries].sort((a, b) => b.date.localeCompare(a.date))
  const displayedMoments = sortedMoments(active)

  if (screen === 'loading') {
    return <main className="lock-panel"><p>Opening Notes…</p></main>
  }

  if (screen === 'error') {
    return (
      <main className="lock-panel">
        <div className="app-mark" aria-hidden="true">N</div>
        <h1>Notes could not be opened</h1>
        <p className="notice" role="alert">{message}</p>
        <button type="button" onClick={() => window.location.reload()}>Reload</button>
      </main>
    )
  }

  if (screen === 'setup' || screen === 'locked') {
    return (
      <main className="lock-panel">
        <div className="app-mark" aria-hidden="true">N</div>
        <h1>Notes</h1>
        <p className="muted">
          {screen === 'setup'
            ? 'Choose a passphrase to protect your journal.'
            : resumeKeyRef.current && !showPassphraseUnlock
              ? 'Your journal is locked.'
              : 'Enter your passphrase to unlock.'}
        </p>
        {screen === 'locked' && resumeKeyRef.current && !showPassphraseUnlock ? (
          <div className="lock-form">
            {message && <p className="notice" role="alert">{message}</p>}
            <button type="button" onClick={() => void resumeJournal()}>Resume journal</button>
            <button
              type="button"
              className="secondary-action"
              onClick={() => {
                setMessage('')
                setShowPassphraseUnlock(true)
              }}
            >Use passphrase instead</button>
            <p className="fine-print">This tab can resume without a passphrase. Closing or reloading it clears quick resume; anyone with access to this open tab can resume.</p>
          </div>
        ) : (
          <>
            {screen === 'locked' && resumeKeyRef.current && (
              <button
                type="button"
                className="secondary-action"
                onClick={() => {
                  setMessage('')
                  setShowPassphraseUnlock(false)
                  setPassphrase('')
                }}
              >Back to quick resume</button>
            )}
            <form onSubmit={submitLock} className="lock-form">
              <label htmlFor="passphrase">Passphrase</label>
              <input
                id="passphrase"
                type="password"
                autoComplete={screen === 'setup' ? 'new-password' : 'current-password'}
                value={passphrase}
                onChange={(event) => setPassphrase(event.target.value)}
                required
                autoFocus
              />
              {screen === 'setup' && (
                <>
                  <label htmlFor="confirmation">Confirm passphrase</label>
                  <input
                    id="confirmation"
                    type="password"
                    autoComplete="new-password"
                    value={confirmation}
                    onChange={(event) => setConfirmation(event.target.value)}
                    required
                  />
                </>
              )}
              {message && <p className="notice" role="alert">{message}</p>}
              <button type="submit">{screen === 'setup' ? 'Create journal' : 'Unlock'}</button>
            </form>
            <p className="fine-print">Your journal is encrypted and stored only on this device. If you forget your passphrase, your entries cannot be recovered.</p>
          </>
        )}
      </main>
    )
  }

  return (
    <main className={`app-shell${writingMode ? ' writing-mode' : ''}`}>
      <header className="topbar">
        <div className="brand"><span className="app-mark small" aria-hidden="true">N</span><h1>Notes</h1></div>
        <div className="actions">
          <button className="quiet-button" onClick={exportBackup}>Export</button>
          <button className="quiet-button" onClick={beginImport}>Import</button>
          <input ref={importRef} className="hidden-input" type="file" accept="application/json,.json" onChange={importBackup} />
          <button className="quiet-button" onClick={() => void lock()}>Lock</button>
        </div>
      </header>
      <button
        ref={writingExitRef}
        className="writing-exit"
        type="button"
        aria-label="Exit full-screen writing"
        onClick={finishWriting}
      >Done</button>

      <div className="journal-layout">
        <aside className="entry-list" aria-label="Past entries">
          <h2>Entries</h2>
          {sortedEntries.length === 0 ? (
            <p className="muted empty-list">No entries yet.</p>
          ) : sortedEntries.map((entry) => (
            <button
              className={`entry-link${entry.date === active.date ? ' selected' : ''}`}
              key={entry.id}
              onClick={() => selectEntry(entry)}
            >
              <span>{prettyDate(entry.date)}</span>
              <span className="entry-preview">{entryPreview(entry)}</span>
            </button>
          ))}
        </aside>

        <section className="writing-area">
          <div className="date-heading">
            <h2>{prettyDate(active.date)}</h2>
            <span className="save-status" aria-live="polite">
              {saveStatus === 'saving' ? 'Saving…' : saveStatus === 'saved' ? 'Saved' : saveStatus === 'error' ? 'Could not save' : ''}
            </span>
          </div>
          <div className="moment-list">
            {displayedMoments.map((moment) => (
              <article
                className={`moment-card${moment.id === activeMomentId ? ' active' : ''}`}
                key={moment.id}
              >
                <div className="moment-meta">
                  <label htmlFor={`moment-time-${moment.id}`}>Time</label>
                  <input
                    id={`moment-time-${moment.id}`}
                    type="time"
                    value={moment.time ?? ''}
                    onChange={(event) => changeMoment(moment.id, { time: event.target.value || null })}
                    aria-label="Moment time"
                  />
                </div>
                <textarea
                  ref={moment.id === activeMomentId ? textareaRef : undefined}
                  aria-label={moment.time ? `Journal entry at ${moment.time}` : 'Untimed journal entry'}
                  value={moment.text}
                  onChange={(event) => changeMoment(moment.id, { text: event.target.value })}
                  onFocus={() => {
                    setActiveMomentId(moment.id)
                    setWritingMode(true)
                  }}
                  onBlur={(event) => {
                    if (event.relatedTarget !== writingExitRef.current) setWritingMode(false)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      finishWriting()
                    }
                  }}
                  placeholder="Write something…"
                  spellCheck
                />
              </article>
            ))}
          </div>
          <button type="button" className="add-moment" onClick={addMoment}>+ Add moment</button>
          {message && <p className="notice" role="status">{message}</p>}
        </section>
      </div>
      <footer>Private and stored on this device</footer>
      {showImportDialog && (
        <div className="dialog-backdrop">
          <section className="import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-title">
            <h2 id="import-title">Import backup</h2>
            <p className="muted">Enter the backup passphrase. Importing replaces the entries on this device.</p>
            {message && <p className="notice" role="alert">{message}</p>}
            <label htmlFor="backup-passphrase">Backup passphrase</label>
            <input
              id="backup-passphrase"
              type="password"
              value={importPassphrase}
              onChange={(event) => setImportPassphrase(event.target.value)}
              autoComplete="current-password"
              autoFocus
            />
            <div className="dialog-actions">
              <button className="quiet-button" onClick={() => {
                setShowImportDialog(false)
                setImportPassphrase('')
              }}>Cancel</button>
              <button className="quiet-button" disabled={!importPassphrase} onClick={() => importRef.current?.click()}>Choose file</button>
            </div>
          </section>
        </div>
      )}
    </main>
  )
}
