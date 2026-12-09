import { useState, useEffect } from 'react'
import type { AppSettings, FileListColumnKey } from '@shared/types'
import { useStore } from '../store'
import { choiceDialog, confirmDialog } from '../lib/dialog'

const EXPLORER_COLUMNS: { key: FileListColumnKey; label: string; hint?: string }[] = [
  { key: 'size', label: 'Size' },
  { key: 'type', label: 'Type' },
  { key: 'modified', label: 'Modified' },
  { key: 'itemCount', label: 'Item Count', hint: 'Files inside each folder (click a folder\'s count to calculate)' },
  { key: 'created', label: 'Created', hint: 'File/folder creation date' },
  { key: 'path', label: 'Full Path' },
  { key: 'storageClass', label: 'Storage Class', hint: 'S3/Wasabi only — e.g. STANDARD, GLACIER' },
  { key: 'etag', label: 'ETag', hint: 'S3/Wasabi only — a lighter integrity check than a full checksum' }
]

interface Props {
  onClose: () => void
  onDownloadDirChange: (dir: string) => void
  showHidden: boolean
  onToggleHidden: () => void
}

const CONCURRENCY_OPTIONS = [
  { n: 1,  label: '1 — Slow connection' },
  { n: 2,  label: '2' },
  { n: 3,  label: '3' },
  { n: 4,  label: '4' },
  { n: 5,  label: '5 — Default' },
  { n: 8,  label: '8' },
  { n: 10, label: '10 — Fast connection' },
  { n: 15, label: '15' },
  { n: 20, label: '20 — Very fast / LAN' },
]

// Speed presets: [concurrency, chunkSizeMB description]
const SPEED_PRESETS = [
  { id: 'slow',    label: 'Slow',     subtitle: 'Cellular / VPN',       concurrency: 2  },
  { id: 'balanced',label: 'Balanced', subtitle: 'Home broadband',        concurrency: 5  },
  { id: 'fast',    label: 'Fast',     subtitle: 'Office / fiber',        concurrency: 10 },
  { id: 'custom',  label: 'Custom',   subtitle: 'Set manually below',    concurrency: null },
] as const

type SpeedPreset = typeof SPEED_PRESETS[number]['id']

function detectPreset(concurrency: number): SpeedPreset {
  if (concurrency === 2)  return 'slow'
  if (concurrency === 5)  return 'balanced'
  if (concurrency === 10) return 'fast'
  return 'custom'
}

const LOW_BANDWIDTH_THRESHOLDS = [
  { bps: 500_000,   label: '500 KB/s' },
  { bps: 1_000_000, label: '1 MB/s — Default' },
  { bps: 2_000_000, label: '2 MB/s' },
  { bps: 5_000_000, label: '5 MB/s' },
]

export function SettingsModal({ onClose, onDownloadDirChange, showHidden, onToggleHidden }: Props): JSX.Element {
  const theme = useStore((s) => s.theme)
  const toggleTheme = useStore((s) => s.toggleTheme)
  const applySettings = useStore((s) => s.applySettings)
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [preset, setPreset] = useState<SpeedPreset>('balanced')
  const [launchAtStartup, setLaunchAtStartup] = useState(false)
  const [saving, setSaving] = useState(false)
  const [activeTab, setActiveTab] = useState<'settings' | 'help'>('settings')
  const [speedInfoOpen, setSpeedInfoOpen] = useState(false)
  const [adaptiveInfoOpen, setAdaptiveInfoOpen] = useState(false)
  const [lowBandwidthInfoOpen, setLowBandwidthInfoOpen] = useState(false)
  const [clearingLogin, setClearingLogin] = useState(false)
  const [versions, setVersions] = useState<{ app: string; electron: string; chrome: string; node: string } | null>(null)

  async function clearLoginCache(): Promise<void> {
    const choice = await choiceDialog({
      title: 'Clear Login Cache',
      message:
        'Use this if Frame.io signs you in to the wrong Adobe account or organization, or a sign-in seems stuck. ' +
        'Your saved connections, S3/SFTP/FTP/SMB passwords and settings are never touched.',
      choices: [
        {
          label: 'Clear session only',
          value: 'session',
          primary: true,
          description:
            'Forgets the Adobe login remembered by Conduit’s sign-in window, so the next time you authorize Frame.io ' +
            'you can pick a different account. Connections that are already signed in keep working. ' +
            '(Google, Microsoft and Dropbox sign in through your regular web browser, which Conduit can’t clear.)'
        },
        {
          label: 'Also sign out connections',
          value: 'signout',
          danger: true,
          description:
            'Does the above, and also removes the saved sign-in from every Frame.io, Google Drive, OneDrive and Dropbox ' +
            'connection. Each one will ask you to Authorize again the next time you use it.'
        }
      ]
    })
    if (!choice) return
    setClearingLogin(true)
    try {
      const { signedOut } = await window.conduit.auth.clearCache(choice === 'signout')
      await confirmDialog({
        title: 'Login cache cleared',
        warning: signedOut.length
          ? `Signed out: ${signedOut.join(', ')}. Open each connection and choose Authorize to sign in again.`
          : 'The next sign-in will start with a fresh browser session.',
        confirmText: 'OK'
      })
    } catch (err) {
      await confirmDialog({ title: 'Could not clear login cache', warning: (err as Error).message, confirmText: 'OK' })
    } finally {
      setClearingLogin(false)
    }
  }

  useEffect(() => {
    void window.conduit.settings.get().then((s) => {
      setSettings(s)
      setPreset(detectPreset(s.transferConcurrency ?? 5))
    })
    void window.conduit.sync.getLaunchAtStartup().then(setLaunchAtStartup)
    void window.conduit.app.getVersions().then(setVersions)
  }, [])

  async function pickDownloadDir(): Promise<void> {
    const dir = await window.conduit.dialog.pickFolder()
    if (!dir || !settings) return
    const next = { ...settings, downloadDir: dir }
    setSettings(next)
    onDownloadDirChange(dir)
  }

  function clearDownloadDir(): void {
    if (!settings) return
    const next = { ...settings, downloadDir: '' }
    setSettings(next)
    onDownloadDirChange('')
  }

  function applyPreset(p: SpeedPreset): void {
    setPreset(p)
    const found = SPEED_PRESETS.find((x) => x.id === p)
    if (found?.concurrency !== null && settings) {
      setSettings({ ...settings, transferConcurrency: found!.concurrency as number })
    }
  }

  async function save(): Promise<void> {
    if (!settings) return
    setSaving(true)
    const saved = await window.conduit.settings.set(settings)
    applySettings(saved)
    await window.conduit.sync.setLaunchAtStartup(launchAtStartup)
    setSaving(false)
    onClose()
  }

  async function toggleLaunchAtStartup(): Promise<void> {
    const next = !launchAtStartup
    setLaunchAtStartup(next)
  }

  if (!settings) return <></>

  const folderName = settings.downloadDir
    ? (settings.downloadDir.split('/').pop() || settings.downloadDir.split('\\').pop() || settings.downloadDir)
    : ''

  return (
    <>
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal settings-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span className="material-symbols-outlined">{activeTab === 'help' ? 'help' : 'settings'}</span>
          <h2>{activeTab === 'help' ? 'Help & Documentation' : 'Settings'}</h2>
          <button className="iconbtn modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="br-tabs settings-tabs">
          <button className={`br-tab${activeTab === 'settings' ? ' active' : ''}`} onClick={() => setActiveTab('settings')}>
            Settings
          </button>
          <button className={`br-tab${activeTab === 'help' ? ' active' : ''}`} onClick={() => setActiveTab('help')}>
            Help & Docs
          </button>
        </div>

        {activeTab === 'help' && (
          <div className="settings-body help-docs">
            <DocsContent />
          </div>
        )}

        {activeTab === 'settings' && <div className="settings-body">

          {/* ── Transfers ─────────────────────────────────────── */}
          <section className="settings-section">
            <h3 className="settings-section-title">Transfers</h3>

            <div className="settings-row">
              <div className="settings-label">
                <span>
                  Connection Speed
                  <button
                    className="iconbtn settings-info-btn"
                    title="What does this do?"
                    onClick={() => setSpeedInfoOpen((v) => !v)}
                  >
                    <span className="material-symbols-outlined">info</span>
                  </button>
                </span>
                <span className="settings-hint">Sets how many files transfer simultaneously</span>
              </div>
              <div className="speed-preset-group">
                {SPEED_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    className={`speed-preset-btn${preset === p.id ? ' active' : ''}`}
                    onClick={() => applyPreset(p.id)}
                  >
                    <span className="speed-preset-label">{p.label}</span>
                    <span className="speed-preset-sub">{p.subtitle}</span>
                  </button>
                ))}
              </div>
            </div>


            <div className="settings-row">
              <div className="settings-label">
                <span>
                  Adaptive
                  <button
                    className="iconbtn settings-info-btn"
                    title="What does this do?"
                    onClick={() => setAdaptiveInfoOpen((v) => !v)}
                  >
                    <span className="material-symbols-outlined">info</span>
                  </button>
                </span>
                <span className="settings-hint">Automatically reduce concurrency if timeouts/connection errors start clustering, and ease it back up once the connection is stable</span>
              </div>
              <label className="st-toggle">
                <input
                  type="checkbox"
                  checked={settings.adaptiveConnectionSpeed ?? false}
                  onChange={(e) => setSettings({ ...settings, adaptiveConnectionSpeed: e.target.checked })}
                />
                <span className="st-toggle-slider" />
              </label>
            </div>

            <div className="settings-row">
              <div className="settings-label">
                <span>Direct Wasabi → Frame.io Transfers</span>
                <span className="settings-hint">Let Frame.io fetch files straight from Wasabi/S3 instead of sending them through this computer — much faster on slow connections. Falls back to a normal transfer automatically if it can't.</span>
              </div>
              <label className="st-toggle">
                <input
                  type="checkbox"
                  checked={settings.directCloudTransfer ?? true}
                  onChange={(e) => setSettings({ ...settings, directCloudTransfer: e.target.checked })}
                />
                <span className="st-toggle-slider" />
              </label>
            </div>

            <div className="settings-row settings-row-indent">
              <div className="settings-label">
                <span>Concurrent Transfers</span>
                <span className="settings-hint">Number of files transferred at the same time. Frame.io uploads are limited to 5 at once (8 for direct Wasabi → Frame.io) however high this is set.</span>
              </div>
              <select
                className="input settings-select"
                value={settings.transferConcurrency ?? 5}
                onChange={(e) => {
                  const n = Number(e.target.value)
                  setSettings({ ...settings, transferConcurrency: n })
                  setPreset(detectPreset(n))
                }}
              >
                {CONCURRENCY_OPTIONS.map(({ n, label }) => (
                  <option key={n} value={n}>{label}</option>
                ))}
              </select>
            </div>

            <div className="settings-row">
              <div className="settings-label">
                <span>Clear transfer log when complete</span>
                <span className="settings-hint">Automatically clear finished transfers from the queue when all complete</span>
              </div>
              <label className="st-toggle">
                <input
                  type="checkbox"
                  checked={settings.clearTransfersAfterComplete ?? false}
                  onChange={(e) => setSettings({ ...settings, clearTransfersAfterComplete: e.target.checked })}
                />
                <span className="st-toggle-slider" />
              </label>
            </div>

            <div className="settings-row">
              <div className="settings-label">
                <span>Quit after transfer completes</span>
                <span className="settings-hint">Automatically quit Conduit when all transfers finish</span>
              </div>
              <label className="st-toggle">
                <input
                  type="checkbox"
                  checked={settings.quitAfterTransfer ?? false}
                  onChange={(e) => setSettings({ ...settings, quitAfterTransfer: e.target.checked })}
                />
                <span className="st-toggle-slider" />
              </label>
            </div>

            <div className="settings-row">
              <div className="settings-label">
                <span>
                  Low-Bandwidth Warning
                  <button
                    className="iconbtn settings-info-btn"
                    title="What does this do?"
                    onClick={() => setLowBandwidthInfoOpen((v) => !v)}
                  >
                    <span className="material-symbols-outlined">info</span>
                  </button>
                </span>
                <span className="settings-hint">Show a banner in the Transfers panel when throughput drops below the threshold</span>
              </div>
              <label className="st-toggle">
                <input
                  type="checkbox"
                  checked={settings.lowBandwidthWarning ?? true}
                  onChange={(e) => setSettings({ ...settings, lowBandwidthWarning: e.target.checked })}
                />
                <span className="st-toggle-slider" />
              </label>
            </div>

            {(settings.lowBandwidthWarning ?? true) && (
              <div className="settings-row settings-row-indent">
                <div className="settings-label">
                  <span>Warn Below</span>
                  <span className="settings-hint">Minimum sustained speed before the warning appears</span>
                </div>
                <select
                  className="input settings-select"
                  value={settings.lowBandwidthThresholdBps ?? 1_000_000}
                  onChange={(e) => setSettings({ ...settings, lowBandwidthThresholdBps: Number(e.target.value) })}
                >
                  {LOW_BANDWIDTH_THRESHOLDS.map(({ bps, label }) => (
                    <option key={bps} value={bps}>{label}</option>
                  ))}
                </select>
              </div>
            )}
          </section>

          {/* ── Explorer Columns ─────────────────────────────────── */}
          <section className="settings-section">
            <h3 className="settings-section-title">Explorer Columns</h3>
            <p className="settings-hint" style={{ marginBottom: 10 }}>
              Choose which metadata columns appear in the file list, beyond Name (always shown). Column widths can be dragged to resize.
            </p>
            <div className="settings-row">
              <div className="settings-label">
                <span>All Columns</span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className="btn ghost"
                  onClick={() => setSettings({ ...settings, visibleColumns: EXPLORER_COLUMNS.map((c) => c.key) })}
                >
                  Select All
                </button>
                <button
                  className="btn ghost"
                  onClick={() => setSettings({ ...settings, visibleColumns: [] })}
                >
                  Deselect All
                </button>
              </div>
            </div>
            {EXPLORER_COLUMNS.map(({ key, label, hint }) => {
              const cols = settings.visibleColumns ?? ['size', 'type', 'modified']
              const checked = cols.includes(key)
              return (
                <div className="settings-row" key={key}>
                  <div className="settings-label">
                    <span>{label}</span>
                    {hint && <span className="settings-hint">{hint}</span>}
                  </div>
                  <label className="st-toggle">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const next = e.target.checked
                          ? [...cols, key]
                          : cols.filter((c) => c !== key)
                        setSettings({ ...settings, visibleColumns: next })
                      }}
                    />
                    <span className="st-toggle-slider" />
                  </label>
                </div>
              )
            })}
          </section>

          {/* ── General ───────────────────────────────────────── */}
          <section className="settings-section">
            <h3 className="settings-section-title">General</h3>

            <div className="settings-row">
              <div className="settings-label">
                <span>Default Download Folder</span>
                <span className="settings-hint">Where files go when using "Download" from the context menu</span>
              </div>
              <div className="settings-dir-row">
                {folderName && (
                  <span className="settings-dir-name" title={settings.downloadDir}>
                    <span className="material-symbols-outlined">folder</span>
                    {folderName}
                  </span>
                )}
                <button className="btn ghost" onClick={() => void pickDownloadDir()}>
                  {folderName ? 'Change…' : 'Choose Folder…'}
                </button>
                {folderName && (
                  <button className="btn ghost" onClick={clearDownloadDir} title="Clear download folder">
                    ✕
                  </button>
                )}
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-label">
                <span>Launch Conduit at Startup</span>
                <span className="settings-hint">Open Conduit automatically when you log in</span>
              </div>
              <label className="st-toggle">
                <input
                  type="checkbox"
                  checked={launchAtStartup}
                  onChange={() => void toggleLaunchAtStartup()}
                />
                <span className="st-toggle-slider" />
              </label>
            </div>

            <div className="settings-row">
              <div className="settings-label">
                <span>Show Hidden Files</span>
                <span className="settings-hint">Show dotfiles and system-hidden files in file listings</span>
              </div>
              <label className="st-toggle">
                <input
                  type="checkbox"
                  checked={showHidden}
                  onChange={onToggleHidden}
                />
                <span className="st-toggle-slider" />
              </label>
            </div>
          </section>

          {/* ── Accounts ──────────────────────────────────────── */}
          <section className="settings-section">
            <h3 className="settings-section-title">Accounts &amp; Sign-in</h3>
            <div className="settings-row">
              <div className="settings-label">
                <span>Clear Login Cache</span>
                <span className="settings-hint">
                  Reset the Adobe sign-in session, or sign out cloud connections — fixes "wrong account" or stuck Frame.io sign-ins
                </span>
              </div>
              <button className="btn ghost" disabled={clearingLogin} onClick={() => void clearLoginCache()}>
                {clearingLogin ? 'Clearing…' : 'Clear…'}
              </button>
            </div>
          </section>

          {/* ── Appearance ────────────────────────────────────── */}
          <section className="settings-section">
            <h3 className="settings-section-title">Appearance</h3>

            <div className="settings-row">
              <div className="settings-label">
                <span>Theme</span>
              </div>
              <div className="theme-toggle-group">
                <button
                  className={`theme-btn${theme === 'dark' ? ' active' : ''}`}
                  onClick={() => { if (theme !== 'dark') toggleTheme() }}
                >
                  <span className="material-symbols-outlined">dark_mode</span> Dark
                </button>
                <button
                  className={`theme-btn${theme === 'light' ? ' active' : ''}`}
                  onClick={() => { if (theme !== 'light') toggleTheme() }}
                >
                  <span className="material-symbols-outlined">light_mode</span> Light
                </button>
              </div>
            </div>
          </section>

          {/* ── About ─────────────────────────────────────────── */}
          <section className="settings-section">
            <h3 className="settings-section-title">About</h3>
            <div className="settings-about">
              <div>Conduit {versions ? `v${versions.app}` : '…'}</div>
              <div className="settings-hint">
                {versions
                  ? `Electron ${versions.electron} · Chromium ${versions.chrome} · Node ${versions.node}`
                  : 'Loading version info…'}
              </div>
            </div>
          </section>

        </div>}

        <div className="modal-footer">
          {activeTab === 'settings' ? (
            <>
              <button className="btn ghost" onClick={onClose}>Cancel</button>
              <button className="btn primary" onClick={() => void save()} disabled={saving}>
                {saving ? 'Saving…' : 'Save Settings'}
              </button>
            </>
          ) : (
            <button className="btn ghost" onClick={onClose}>Close</button>
          )}
        </div>
      </div>
    </div>

    {speedInfoOpen && (
      <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && setSpeedInfoOpen(false)}>
        <div className="modal settings-info-modal" onMouseDown={(e) => e.stopPropagation()}>
          <div className="modal-header">
            <span className="material-symbols-outlined">info</span>
            <h2>Connection Speed</h2>
            <button className="iconbtn modal-close" onClick={() => setSpeedInfoOpen(false)}>✕</button>
          </div>
          <div className="settings-body">
            <ConnectionSpeedInfo />
          </div>
          <div className="modal-footer">
            <button className="btn ghost" onClick={() => setSpeedInfoOpen(false)}>Close</button>
          </div>
        </div>
      </div>
    )}

    {adaptiveInfoOpen && (
      <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && setAdaptiveInfoOpen(false)}>
        <div className="modal settings-info-modal" onMouseDown={(e) => e.stopPropagation()}>
          <div className="modal-header">
            <span className="material-symbols-outlined">info</span>
            <h2>Adaptive Connection Speed</h2>
            <button className="iconbtn modal-close" onClick={() => setAdaptiveInfoOpen(false)}>✕</button>
          </div>
          <div className="settings-body">
            <AdaptiveInfo />
          </div>
          <div className="modal-footer">
            <button className="btn ghost" onClick={() => setAdaptiveInfoOpen(false)}>Close</button>
          </div>
        </div>
      </div>
    )}

    {lowBandwidthInfoOpen && (
      <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && setLowBandwidthInfoOpen(false)}>
        <div className="modal settings-info-modal" onMouseDown={(e) => e.stopPropagation()}>
          <div className="modal-header">
            <span className="material-symbols-outlined">info</span>
            <h2>Low-Bandwidth Warning</h2>
            <button className="iconbtn modal-close" onClick={() => setLowBandwidthInfoOpen(false)}>✕</button>
          </div>
          <div className="settings-body">
            <LowBandwidthInfo />
          </div>
          <div className="modal-footer">
            <button className="btn ghost" onClick={() => setLowBandwidthInfoOpen(false)}>Close</button>
          </div>
        </div>
      </div>
    )}
    </>
  )
}

function ConnectionSpeedInfo(): JSX.Element {
  return (
    <div className="docs-content">
      <section className="docs-section">
        <h3>What each preset does</h3>
        <p>This isn't a bandwidth throttle — Conduit never slows down an individual file on purpose. It controls <strong>how many files transfer at the same time</strong> out of the queue. A single large file is unaffected by this setting.</p>
        <table className="docs-table">
          <thead><tr><th>Preset</th><th>Concurrency</th><th>Label</th></tr></thead>
          <tbody>
            <tr><td>Slow</td><td>2</td><td>Cellular / VPN</td></tr>
            <tr><td>Balanced</td><td>5</td><td>Home broadband</td></tr>
            <tr><td>Fast</td><td>10</td><td>Office / fiber</td></tr>
            <tr><td>Custom</td><td>1–20</td><td>Set manually below</td></tr>
          </tbody>
        </table>
      </section>

      <section className="docs-section">
        <h3>The trade-off, and why it's different per connection type</h3>
        <p>The right number depends heavily on what's on the other end:</p>
        <table className="docs-table">
          <thead><tr><th>Connection</th><th>Notes</th></tr></thead>
          <tbody>
            <tr><td>S3 / Wasabi</td><td>Every file over 50MB already splits into 6 parallel part-uploads on its own. So concurrency multiplies: at "Balanced" (5 files) with several large files, that's up to 30 simultaneous HTTPS connections; at "Fast" (10), up to 60 — against a connection pool capped at 75 sockets. Wasabi/S3 is built to take that load well, so cranking this up genuinely helps when you have fiber/office bandwidth to feed it. Past the socket cap you're just adding contention, not speed.</td></tr>
            <tr><td>SFTP</td><td>All transfers multiplex over one SSH connection. Raising concurrency won't trip a server's "too many connections" limit, but every stream shares the same encrypted channel and CPU-bound cipher overhead. On a slow/high-latency link (VPN, hotel Wi-Fi), more simultaneous streams mostly just contend with each other rather than adding real throughput.</td></tr>
            <tr><td>FTP</td><td>The opposite of SFTP: FTP can't multiplex, so every concurrent transfer opens its own fresh login connection. Many FTP servers cap connections per user/IP (often 5–20) — push concurrency too high against one of those and you'll start seeing timeouts/refused connections instead of more speed.</td></tr>
            <tr><td>Local / External / SMB / NAS</td><td>No network, bounded by disk I/O. SSDs handle parallel reads/writes fine or even benefit. Spinning HDDs (some vault drives, NAS shares) can get slower with more parallel streams because the head has to seek between files — "Slow" is often genuinely faster there, not just for weak connections.</td></tr>
          </tbody>
        </table>
      </section>

      <section className="docs-section">
        <h3>Recommendations</h3>
        <table className="docs-table">
          <thead><tr><th>Scenario</th><th>Recommended</th></tr></thead>
          <tbody>
            <tr><td>Office fiber → Wasabi (bulk BRAW/R3D/WAV uploads)</td><td>Fast (10), or push Custom to 15 — Wasabi handles it well.</td></tr>
            <tr><td>Home broadband / hotel Wi-Fi / VPN → Wasabi</td><td>Balanced (5); drop to Slow if you see stalls.</td></tr>
            <tr><td>SFTP delivery to a client server</td><td>Keep it low, 2–5 — it's one connection regardless, so more parallelism mostly adds contention on a constrained pipe.</td></tr>
            <tr><td>FTP destination</td><td>Start at Slow (2) and step up carefully; connection-refused errors mid-transfer mean you've hit the server's cap — back off.</td></tr>
            <tr><td>External HDD / NAS</td><td>2–5. An SSD dock can comfortably run Fast.</td></tr>
            <tr><td>A few huge single files</td><td>This setting is irrelevant — S3's internal 6-way part parallelism already handles it, other providers are single-stream regardless.</td></tr>
          </tbody>
        </table>
      </section>
    </div>
  )
}

function AdaptiveInfo(): JSX.Element {
  return (
    <div className="docs-content">
      <section className="docs-section">
        <h3>What it does</h3>
        <p>Connection Speed sets a fixed ceiling on how many files transfer at once. Adaptive adds a layer on top: it watches for timeouts and connection errors (dropped SFTP/FTP connections, stalled S3/Wasabi requests, etc.) and automatically pulls concurrency below that ceiling when they start clustering — then eases it back up once the connection settles down. It never raises concurrency above whatever you've set in Connection Speed, only below it.</p>
      </section>

      <section className="docs-section">
        <h3>How it decides</h3>
        <table className="docs-table">
          <thead><tr><th>Trigger</th><th>Response</th></tr></thead>
          <tbody>
            <tr><td>3 or more timeout/connection errors within 60 seconds</td><td>Concurrency is cut roughly in half (never below 1) and logged to the Activity Log under "Connection"</td></tr>
            <tr><td>45 seconds pass with no further errors</td><td>Concurrency starts stepping back up by 1 every 20 seconds</td></tr>
            <tr><td>Fully recovered</td><td>Concurrency returns to your configured Connection Speed ceiling</td></tr>
          </tbody>
        </table>
      </section>

      <section className="docs-section">
        <h3>When to use it</h3>
        <p>Best left on for flaky connections — hotel Wi-Fi, VPNs, cellular tethering, or any SFTP/FTP server that occasionally drops connections under load. On a stable office/fiber connection it should rarely (if ever) kick in, so there's little downside to leaving it enabled.</p>
      </section>
    </div>
  )
}

function LowBandwidthInfo(): JSX.Element {
  return (
    <div className="docs-content">
      <section className="docs-section">
        <h3>What it does</h3>
        <p>Shows a warning banner in the Transfers panel when throughput drops and stays below the threshold you set — it doesn't pause, throttle, or otherwise change the transfer, it's purely informational so you know a slowdown is the connection and not Conduit stalling.</p>
      </section>

      <section className="docs-section">
        <h3>How it decides</h3>
        <p>The banner only appears once combined transfer speed has been below the threshold continuously for 3 seconds (and at least 3 seconds into the transfer), so a brief dip or the normal startup ramp-up won't flicker it on and off.</p>
      </section>

      <section className="docs-section">
        <h3>Picking a threshold</h3>
        <table className="docs-table">
          <thead><tr><th>Threshold</th><th>Good for</th></tr></thead>
          <tbody>
            <tr><td>500 KB/s</td><td>Only warn on a genuinely poor connection (cellular, congested hotel Wi-Fi)</td></tr>
            <tr><td>1 MB/s (default)</td><td>General-purpose — flags most connections too slow for comfortable large-media transfer</td></tr>
            <tr><td>2–5 MB/s</td><td>Office/fiber connections, where you want a heads-up if you drop well below your usual speed</td></tr>
          </tbody>
        </table>
      </section>
    </div>
  )
}

function DocsContent(): JSX.Element {
  return (
    <div className="docs-content">

      <section className="docs-section">
        <h3>Getting Started</h3>
        <p>Conduit is a dual-pane file manager for transferring files between local drives, cloud storage (S3, Wasabi, Google Drive, OneDrive, Dropbox), and remote servers (SFTP, FTP, SMB, WebDAV). Drag files from one pane to the other to start a transfer.</p>
      </section>

      <section className="docs-section">
        <h3>Connections</h3>
        <p>Click the connection bar at the top of any pane to open the connection picker. Hit <strong>+ New Connection</strong> to set up a new one. Connection credentials are stored encrypted in your system keychain.</p>
        <table className="docs-table">
          <thead><tr><th>Type</th><th>Notes</th></tr></thead>
          <tbody>
            <tr><td>Local / External</td><td>Your Mac or connected drives. No setup required.</td></tr>
            <tr><td>Amazon S3</td><td>Enter bucket, region, access key, and secret key. Supports custom endpoints for S3-compatible services.</td></tr>
            <tr><td>Wasabi</td><td>Select your region from the dropdown — the endpoint is filled in automatically.</td></tr>
            <tr><td>SFTP</td><td>Supports password or private key authentication. Key passphrase optional.</td></tr>
            <tr><td>SMB</td><td>Windows file shares and NAS devices. Leave domain blank for workgroup.</td></tr>
            <tr><td>FTP / FTPS</td><td>Standard FTP with optional TLS (FTPS). SFTP is recommended when available.</td></tr>
            <tr><td>WebDAV</td><td>Nextcloud, ownCloud, Box, and any WebDAV server.</td></tr>
            <tr><td>Google Drive</td><td>Authorize via OAuth — no passwords stored.</td></tr>
            <tr><td>OneDrive</td><td>Authorize via OAuth — no passwords stored.</td></tr>
            <tr><td>Dropbox</td><td>Authorize via OAuth — no passwords stored.</td></tr>
          </tbody>
        </table>
      </section>

      <section className="docs-section">
        <h3>Transferring Files</h3>
        <ul>
          <li><strong>Drag & drop</strong> — drag files or folders from one pane and drop them onto the other.</li>
          <li><strong>Right-click → Download</strong> — copies the selected files to your default download folder.</li>
          <li><strong>Large files</strong> — files over 50 MB use multipart upload automatically on S3/Wasabi.</li>
          <li><strong>Conflicts</strong> — if a file already exists at the destination, Conduit will ask before overwriting.</li>
          <li>Progress, speed, and estimated time are shown in the Transfers panel at the bottom.</li>
        </ul>
      </section>

      <section className="docs-section">
        <h3>Connection Speed Settings</h3>
        <p>Three related options in Settings → Transfers tune how Conduit handles bandwidth. See each setting's (i) button for full detail — summarized here:</p>
        <table className="docs-table">
          <thead><tr><th>Setting</th><th>What it does</th></tr></thead>
          <tbody>
            <tr><td>Connection Speed</td><td>Fixed ceiling on how many files transfer at once (Slow/Balanced/Fast/Custom).</td></tr>
            <tr><td>Adaptive</td><td>Automatically pulls concurrency below that ceiling when timeouts/connection errors cluster (3+ in 60s), then eases it back up after 45s of stability.</td></tr>
            <tr><td>Low-Bandwidth Warning</td><td>Shows an informational banner in the Transfers panel when throughput stays below a chosen threshold (default 1 MB/s) for 3+ seconds. Doesn't pause or throttle anything.</td></tr>
          </tbody>
        </table>
        <p>The Transfers panel also shows a live speed sparkline once a transfer is running — click it to pop out a detailed, resizable speed graph in its own window.</p>
      </section>

      <section className="docs-section">
        <h3>File Operations</h3>
        <ul>
          <li><strong>Rename</strong> — right-click → Rename, or select and press <kbd>F2</kbd>. If the name already exists you'll be asked to overwrite, merge (folders), rename again, or cancel.</li>
          <li><strong>Duplicate</strong> — right-click → Duplicate. Creates a copy in the same folder with "(copy)" appended.</li>
          <li><strong>Batch Rename</strong> — select multiple files, right-click → Batch Rename… to apply a pattern across all of them.</li>
          <li><strong>Copy / Paste</strong> — copies file references; Paste transfers into the current folder.</li>
          <li><strong>Delete</strong> — right-click → Delete. Files are permanently removed (no Trash).</li>
          <li><strong>Quick Look</strong> — press <kbd>Space</kbd> or right-click → Quick Look to preview a file (macOS only).</li>
        </ul>
      </section>

      <section className="docs-section">
        <h3>Sync Tasks</h3>
        <p>Click <strong>Sync</strong> in the toolbar to open the Sync Tasks panel.</p>
        <table className="docs-table">
          <thead><tr><th>Mode</th><th>Behavior</th></tr></thead>
          <tbody>
            <tr><td>Mirror</td><td>Left → Right only. Deletes extras on the right to match left exactly.</td></tr>
            <tr><td>Copy</td><td>Left → Right only. Never deletes anything on the right.</td></tr>
            <tr><td>Two-Way Sync</td><td>Syncs both directions. Newer version wins on conflict.</td></tr>
            <tr><td>Two-Way Merge</td><td>Syncs both directions. Never deletes anything.</td></tr>
          </tbody>
        </table>
        <ul>
          <li><strong>Preview before execute</strong> — Conduit always shows you exactly what will change before anything is moved.</li>
          <li><strong>Run in Background</strong> — click "Run in Background" in the preview to dismiss the modal and track progress in the Transfers panel.</li>
          <li><strong>Queue</strong> — use "+ Queue" on multiple tasks, then "Run Queue" to execute them in sequence.</li>
          <li><strong>Scheduled sync</strong> — configure a task to run on launch, on an interval, daily, weekly, or monthly.</li>
          <li><strong>Include root folder</strong> — when enabled, files are placed inside a subfolder named after the source directory rather than directly at the destination root.</li>
        </ul>
      </section>

      <section className="docs-section">
        <h3>Advanced Search</h3>
        <p>
          Click the <strong>Search</strong> button in the title bar (or the magnifier-list icon on a pane, or
          <kbd>⌘ ⇧ F</kbd>) to search <em>everything</em> inside a connection — every subfolder, not just the
          one you're looking at. It opens in its own window so you can keep working while it runs.
          Select results and choose <strong>Open in New Pane</strong> (or double-click one) to jump to it, or <strong>Download</strong> to queue them to your download folder.
        </p>
        <table className="docs-table">
          <thead><tr><th>Type this</th><th>To find</th></tr></thead>
          <tbody>
            <tr><td><code>jason interview</code></td><td>Names containing all the words (switch to "Any word" for either)</td></tr>
            <tr><td><code>"jason interview"</code></td><td>The exact phrase</td></tr>
            <tr><td><code>jason -proxy</code></td><td>Contains jason, but not proxy (or use the Exclude words box)</td></tr>
            <tr><td><code>*.braw</code> &nbsp; <code>int?rview*</code></td><td>Wildcards: <code>*</code> = any characters, <code>?</code> = one character. Must match the whole name.</td></tr>
            <tr><td><code>ext:braw,r3d</code> &nbsp; <code>-ext:tmp</code></td><td>By file type (or use the File types box / presets)</td></tr>
            <tr><td><code>type:folder</code></td><td>Folders only (<code>type:file</code> for files only)</td></tr>
            <tr><td><code>size:&gt;1gb</code> &nbsp; <code>size:1gb..5gb</code></td><td>By size (files only)</td></tr>
            <tr><td><code>after:2026-01-01</code> &nbsp; <code>before:2026-06-30</code></td><td>By modified date</td></tr>
            <tr><td><code>path:interviews</code></td><td>Anything whose folder path contains "interviews"</td></tr>
          </tbody>
        </table>
        <ul>
          <li><strong>Speed</strong> — S3/Wasabi searches use one flat bucket listing instead of opening folders one at a time. Listings from S3/SFTP/etc. are remembered for 10 minutes, so repeat searches are instant; use <strong>Re-scan</strong> to refresh.</li>
          <li><strong>Local disks</strong> — searching a whole disk can take a while; pick a folder with "Choose…" to narrow it.</li>
          <li>The in-window <strong>Cheat sheet</strong> button has clickable examples.</li>
        </ul>
      </section>

      <section className="docs-section">
        <h3>Keyboard Shortcuts</h3>
        <table className="docs-table">
          <thead><tr><th>Shortcut</th><th>Action</th></tr></thead>
          <tbody>
            <tr><td><kbd>Space</kbd></td><td>Quick Look preview (macOS)</td></tr>
            <tr><td><kbd>return</kbd></td><td>Rename selected file</td></tr>
            <tr><td><kbd>⌘ A</kbd> / <kbd>Ctrl A</kbd></td><td>Select all</td></tr>
            <tr><td><kbd>⌘ C</kbd> / <kbd>Ctrl C</kbd></td><td>Copy selected files</td></tr>
            <tr><td><kbd>⌘ V</kbd> / <kbd>Ctrl V</kbd></td><td>Paste into current folder</td></tr>
            <tr><td><kbd>⌘ D</kbd> / <kbd>Ctrl D</kbd></td><td>Duplicate selected files</td></tr>
            <tr><td><kbd>⌘ +</kbd> / <kbd>⌘ -</kbd></td><td>Increase / decrease file list font size</td></tr>
            <tr><td><kbd>⌘ 0</kbd></td><td>Reset font size</td></tr>
            <tr><td><kbd>⌘ ↑</kbd> / <kbd>Ctrl ↑</kbd></td><td>Up one level</td></tr>
            <tr><td><kbd>⌘ F</kbd> / <kbd>Ctrl F</kbd></td><td>Search / filter in current pane</td></tr>
            <tr><td><kbd>⌘ ⇧ F</kbd> / <kbd>Ctrl ⇧ F</kbd></td><td>Advanced Search — everything in this connection (opens its own window)</td></tr>
            <tr><td><kbd>⌘ R</kbd> / <kbd>Ctrl R</kbd></td><td>Refresh current pane</td></tr>
            <tr><td><kbd>⌘ ⇧ N</kbd> / <kbd>Ctrl ⇧N</kbd></td><td>New folder</td></tr>
            <tr><td><kbd>⌘ N</kbd> / <kbd>Ctrl N</kbd></td><td>New file</td></tr>
            <tr><td><kbd>⌘ P</kbd> / <kbd>Ctrl P</kbd></td><td>Add pane</td></tr>
            <tr><td><kbd>⌘ `</kbd> / <kbd>Ctrl `</kbd></td><td>Open Settings</td></tr>
            <tr><td><kbd>⌘ L</kbd> / <kbd>Ctrl L</kbd></td><td>Open activity log</td></tr>
            <tr><td><kbd>⌘ W</kbd> / <kbd>Ctrl W</kbd></td><td>Close current pane</td></tr>
            <tr><td><kbd>⌘ I</kbd> / <kbd>Ctrl I</kbd></td><td>Open Properties for selected item</td></tr>
            <tr><td><kbd>⌘ ⇧ C</kbd> / <kbd>Ctrl ⇧ C</kbd></td><td>Compare selected item(s)</td></tr>
          </tbody>
        </table>
      </section>

      <section className="docs-section">
        <h3>Hidden / Junk Files</h3>
        <p>
          Both macOS and Windows silently leave bookkeeping files behind on shared or removable drives —
          they're never part of what you actually transferred, so Conduit excludes them from item counts
          (labeled &quot;Hidden Files&quot; in Properties/Compare) but always includes their bytes in size
          totals, so Size always matches what Finder/Explorer/Wasabi shows.
        </p>
        <p>
          Whether something counts as <em>hidden</em> (vs. just junk) depends on the OS doing the counting —
          macOS hides purely by leading-dot naming (which is exactly what Finder's own item count does, so
          Conduit matches it directly). Windows only hides a file via an explicit hidden attribute bit, which
          Conduit can't reliably read across platforms — so on Windows, none of these are treated as hidden
          in the count (they're still flagged as junk, just counted as ordinary visible files/folders).
        </p>
        <table className="docs-table">
          <thead><tr><th>File / Folder</th><th>Hidden on macOS</th><th>Hidden on Windows</th></tr></thead>
          <tbody>
            <tr><td><code>.DS_Store</code></td><td>Yes</td><td>No</td></tr>
            <tr><td><code>._filename</code> (AppleDouble sidecar)</td><td>Yes</td><td>No</td></tr>
            <tr><td><code>.Spotlight-V100</code></td><td>Yes</td><td>No</td></tr>
            <tr><td><code>.Trashes</code></td><td>Yes</td><td>No</td></tr>
            <tr><td><code>.fseventsd</code></td><td>Yes</td><td>No</td></tr>
            <tr><td><code>.TemporaryItems</code></td><td>Yes</td><td>No</td></tr>
            <tr><td><code>.VolumeIcon.icns</code></td><td>Yes</td><td>No</td></tr>
            <tr><td><code>.apdisk</code></td><td>Yes</td><td>No</td></tr>
            <tr><td><code>Thumbs.db</code></td><td>No</td><td>No</td></tr>
            <tr><td><code>ehthumbs.db</code></td><td>No</td><td>No</td></tr>
            <tr><td><code>desktop.ini</code></td><td>No</td><td>No</td></tr>
            <tr><td><code>System Volume Information</code></td><td>No</td><td>No</td></tr>
            <tr><td><code>$RECYCLE.BIN</code></td><td>No</td><td>No</td></tr>
          </tbody>
        </table>
      </section>

      <section className="docs-section">
        <h3>Activity Log</h3>
        <p>Click <strong>Logs</strong> in the toolbar to view the full activity log. Logs are color-coded by category (Transfer, Sync, Connection, File System, App). Use the filter chips and search bar to narrow results. Transfer speed and duration are shown for each completed file transfer. Logs are stored in <code>~/Library/Application Support/conduit/logs/conduit.log</code>.</p>
      </section>

      <section className="docs-section">
        <h3>Multi-Pane Layout</h3>
        <p>Click <strong>+ Add Pane</strong> to open up to 5 panes side by side. Drag the dividers between panes to resize them. Each pane is independent — you can browse different connections or folders simultaneously.</p>
      </section>

    </div>
  )
}
