#!/usr/bin/env node
import { spawn } from 'node:child_process'
import {
  closeSync,
  copyFileSync,
  linkSync,
  lstatSync,
  unlinkSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultBundleId = 'org.example.Kumo'
const lidarModels = new Set([
  'iPhone13,3',
  'iPhone13,4',
  'iPhone14,2',
  'iPhone14,3',
  'iPhone15,2',
  'iPhone15,3',
  'iPhone16,1',
  'iPhone16,2',
  'iPhone17,1',
  'iPhone17,2',
  'iPhone18,1',
  'iPhone18,2',
  'iPhone19,1',
  'iPhone19,2',
])
const recordFormats = ['package', 'mcap', 'keyframes']
const stopNotification = 'kumo.capture.stop'
const statusPath = 'Library/Application Support/Kumo/status.json'
const appProductPath = '.build/ios/Build/Products/Debug-iphoneos/Kumo.app'

const exits = {
  usage: 2,
  no_device: 3,
  device_unavailable: 4,
  signing: 5,
  build_failed: 6,
  not_found: 7,
  refused: 8,
  device_command_failed: 9,
  tooling_missing: 10,
}

class Failure extends Error {
  constructor(code, message, action, detail) {
    super(message)
    this.code = code
    this.action = action
    this.detail = detail
  }
}

const commands = {
  status: {
    summary: 'Connected LiDAR iPhones, lock and pairing state, installed Kumo version, local signing configuration.',
    usage: 'status [--device SELECTOR] [--bundle-id ID] [--show-ids]',
    flags: { device: 'value', 'bundle-id': 'value', 'show-ids': 'bool' },
  },
  build: {
    summary: 'Regenerate the Xcode project (backing up a changed one) and build a signed Debug app for the phone.',
    usage: 'build [--dry-run]',
    flags: { 'dry-run': 'bool' },
  },
  install: {
    summary: 'Install the built app on the phone and show the installed version. Never launches it.',
    usage: 'install [--device SELECTOR] [--bundle-id ID] [--app PATH] [--dry-run]',
    flags: { device: 'value', 'bundle-id': 'value', app: 'value', 'dry-run': 'bool' },
  },
  files: {
    summary: 'List items in the app Documents: name, kind (file, package or directory), bytes, modified.',
    usage: 'files [--device SELECTOR] [--bundle-id ID] [--path SUBDIRECTORY]',
    flags: { device: 'value', 'bundle-id': 'value', path: 'value' },
  },
  pull: {
    summary: 'Copy one recording (.kumo, .mcap or .kumoc directory) into a new location. Never overwrites and refuses repository paths.',
    usage: 'pull NAME|--latest [--to DIR] [--device SELECTOR] [--bundle-id ID] [--path SUBDIRECTORY] [--dry-run]',
    flags: {
      latest: 'bool',
      to: 'value',
      device: 'value',
      'bundle-id': 'value',
      path: 'value',
      'dry-run': 'bool',
    },
    positional: 1,
  },
  summary: {
    summary: 'Redacted JSON summary of a recording: format, status, end reason, per-stream counts, ranges, observed rates, drops, gaps, bytes.',
    usage: 'summary PATH',
    flags: {},
    positional: 1,
  },
  record: {
    summary: 'Start the experimental recorder with launch arguments. Requires Shane to be present.',
    usage: 'record --format package|mcap|keyframes --seconds N --shane-present [--device SELECTOR] [--bundle-id ID] [--dry-run]',
    flags: {
      format: 'value',
      seconds: 'value',
      'shane-present': 'bool',
      device: 'value',
      'bundle-id': 'value',
      'dry-run': 'bool',
    },
  },
  stop: {
    summary: 'Post the Darwin notification that stops a running capture cleanly.',
    usage: 'stop [--device SELECTOR] [--dry-run]',
    flags: { device: 'value', 'dry-run': 'bool' },
  },
  interrupt: {
    summary: 'Kill the app process mid-recording to prove partial recordings survive. Requires Shane to be present.',
    usage: 'interrupt --shane-present [--graceful] [--device SELECTOR] [--bundle-id ID] [--dry-run]',
    flags: {
      'shane-present': 'bool',
      graceful: 'bool',
      device: 'value',
      'bundle-id': 'value',
      'dry-run': 'bool',
    },
  },
  state: {
    summary: 'Pull and print the recorder status file from the app container.',
    usage: 'state [--device SELECTOR] [--bundle-id ID]',
    flags: { device: 'value', 'bundle-id': 'value' },
  },
}

function helpText() {
  const lines = [
    'Kumo device proof tooling',
    '',
    'Usage: npm run --silent device -- COMMAND [options]   (or node tools/device.mjs COMMAND [options])',
    '',
    'Commands:',
  ]
  for (const spec of Object.values(commands)) {
    lines.push('  ' + spec.usage, '      ' + spec.summary)
  }
  lines.push(
    '',
    'Output: one JSON document on stdout, diagnostics on stderr. Failures print {"ok":false,"error":{...}} on stdout and a message with the fix on stderr.',
    'Selection: --device accepts a CoreDevice identifier, UDID or name. Without it the single connected LiDAR iPhone is used. Bundle identifier, team, device names and identifiers are replaced by placeholders in all output unless --show-ids is given (accepted by every command).',
    'Environment: KUMO_DEVICE_DIR sets the parent of default pull destinations (default ~/.kumo/device).',
    'Nothing here prompts, passes -allowProvisioningUpdates, launches the app (other than record) or captures.',
    '',
    'Exit codes: ' + ['0 ok', '1 unexpected', ...Object.entries(exits).map(([k, v]) => v + ' ' + k)].join(', '),
  )
  return lines.join('\n')
}

function parseArguments(argv) {
  const [name, ...rest] = argv
  if (name === undefined || name === '--help' || name === '-h' || name === 'help') return { help: true }
  const spec = commands[name]
  if (!spec) {
    throw new Failure(
      'usage',
      'Unknown command "' + name + '".',
      'Run with --help to list commands: ' + Object.keys(commands).join(', ') + '.',
    )
  }
  const flags = { ...spec.flags, 'show-ids': 'bool' }
  const options = {}
  const positional = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--help' || arg === '-h') return { help: true, name }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      const kind = flags[key]
      if (!kind) {
        throw new Failure('usage', 'Unknown option --' + key + ' for ' + name + '.', 'Usage: ' + spec.usage)
      }
      if (kind === 'bool') {
        if (eq !== -1) throw new Failure('usage', '--' + key + ' takes no value.', 'Usage: ' + spec.usage)
        options[key] = true
      } else {
        const value = eq === -1 ? rest[++i] : arg.slice(eq + 1)
        if (value === undefined || value === '' || value.startsWith('--')) {
          throw new Failure('usage', '--' + key + ' needs a value.', 'Usage: ' + spec.usage)
        }
        options[key] = value
      }
    } else {
      positional.push(arg)
    }
  }
  if (positional.length > (spec.positional ?? 0)) {
    throw new Failure('usage', 'Unexpected argument "' + positional[spec.positional ?? 0] + '".', 'Usage: ' + spec.usage)
  }
  return { name, options, positional }
}

function run(command, args, { cwd = root, timeout = 120000, logPath, env } = {}) {
  return new Promise((resolveRun) => {
    let child
    try {
      child = spawn(command, args, { cwd, env: env ? { ...process.env, ...env } : process.env })
    } catch (error) {
      resolveRun({ code: -1, stdout: '', stderr: String(error.message), timedOut: false, missing: true })
      return
    }
    const out = []
    const err = []
    const log = logPath ? createWriteStream(logPath) : null
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeout)
    child.stdout.on('data', (chunk) => {
      out.push(chunk)
      log?.write(chunk)
    })
    child.stderr.on('data', (chunk) => {
      err.push(chunk)
      log?.write(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      log?.end()
      resolveRun({ code: -1, stdout: '', stderr: String(error.message), timedOut: false, missing: error.code === 'ENOENT' })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      log?.end()
      resolveRun({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        missing: false,
      })
    })
  })
}

let showIds = false
const secrets = new Map()

function hide(value, placeholder) {
  if (typeof value === 'string' && value.length >= 4 && value !== defaultBundleId) secrets.set(value, placeholder)
}

function redactValue(value) {
  if (showIds) return value
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactValue(inner)]))
  }
  return value
}

function redact(text) {
  if (showIds) return text
  let out = text
  for (const [value, placeholder] of [...secrets].sort((a, b) => b[0].length - a[0].length)) {
    out = out.split(value).join(placeholder)
  }
  return out
}

function emit(value) {
  process.stdout.write(JSON.stringify(redactValue(value), null, 2) + '\n')
}

function note(message) {
  process.stderr.write(redact(message) + '\n')
}

function parseJson(text) {
  const start = text.indexOf('{')
  if (start === -1) return null
  try {
    return JSON.parse(text.slice(start))
  } catch {
    return null
  }
}

function lastLines(text, count) {
  return text.trim().split('\n').slice(-count).join('\n')
}

function classifyDeviceFailure(text) {
  if (/passcode|locked/i.test(text)) {
    return new Failure('device_unavailable', 'The iPhone is locked.', 'Unlock the iPhone and keep it awake, then rerun.')
  }
  if (/developer mode/i.test(text)) {
    return new Failure(
      'device_unavailable',
      'Developer Mode is off on the iPhone.',
      'Enable Developer Mode in Settings > Privacy and Security, restart the phone, then rerun.',
    )
  }
  if (/not paired|pairing|trust/i.test(text)) {
    return new Failure(
      'device_unavailable',
      'The iPhone is not paired with this Mac.',
      'Connect the iPhone once, unlock it, tap Trust, then rerun.',
    )
  }
  if (/unable to connect|not connected|unavailable|could not be found|no devices|timed out|tunnel|network/i.test(text)) {
    return new Failure(
      'device_unavailable',
      'The iPhone is not reachable from this Mac.',
      'Unlock the iPhone, make sure it is on the same network or cabled, then rerun status.',
    )
  }
  return null
}

async function devicectl(args, { timeout = 60000, trailing = [] } = {}) {
  const argv = ['devicectl', ...args, '--json-output', '-', ...trailing]
  const result = await run('xcrun', argv, { timeout })
  const json = parseJson(result.stdout)
  const failed = result.code !== 0 || json?.info?.outcome === 'failed' || result.timedOut
  if (failed) {
    const description =
      json?.error?.userInfo?.NSLocalizedDescription?.string ??
      json?.error?.localizedDescription ??
      lastLines(result.stderr || result.stdout, 6)
    const text = [description, result.stderr].join('\n')
    const classified = result.timedOut ? classifyDeviceFailure('timed out') : classifyDeviceFailure(text)
    if (classified) {
      classified.detail = lastLines(description, 6)
      throw classified
    }
    throw new Failure(
      'device_command_failed',
      'devicectl ' + args.slice(0, 3).join(' ') + ' failed: ' + lastLines(description, 3),
      'Check the message above, confirm the phone is unlocked and reachable with status, then retry.',
      lastLines(description, 12),
    )
  }
  return json?.result ?? {}
}

function parseXcconfig(path) {
  const values = {}
  if (!existsSync(path)) return values
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (match) values[match[1]] = match[2]
  }
  return values
}

function signingConfiguration() {
  const base = parseXcconfig(join(root, 'ios/Kumo.xcconfig'))
  const local = parseXcconfig(join(root, 'ios/Local.xcconfig'))
  const team = local.DEVELOPMENT_TEAM ?? ''
  const bundleId = local.PRODUCT_BUNDLE_IDENTIFIER ?? base.PRODUCT_BUNDLE_IDENTIFIER ?? defaultBundleId
  hide(team, '<team>')
  hide(bundleId, '<bundle-id>')
  return {
    localFile: existsSync(join(root, 'ios/Local.xcconfig')),
    teamSet: team !== '',
    bundleId,
    bundleIdIsExample: bundleId === defaultBundleId,
    configured: team !== '' && bundleId !== defaultBundleId,
  }
}

function requireSigning() {
  const signing = signingConfiguration()
  if (!signing.configured) {
    throw new Failure(
      'signing',
      'Local signing is not configured: ios/Local.xcconfig needs DEVELOPMENT_TEAM and a unique PRODUCT_BUNDLE_IDENTIFIER.',
      'Create ios/Local.xcconfig with two lines, DEVELOPMENT_TEAM = YOUR_TEAM_ID and PRODUCT_BUNDLE_IDENTIFIER = com.example.yourname.kumo, then rerun.',
    )
  }
  return signing
}

async function listPhones() {
  const result = await devicectl(['list', 'devices'], { timeout: 45000 })
  const phones = (result.devices ?? [])
    .filter((d) => d.hardwareProperties?.reality === 'physical' && d.hardwareProperties?.deviceType === 'iPhone')
    .map((d) => ({
      identifier: d.identifier,
      udid: d.hardwareProperties.udid,
      name: d.deviceProperties?.name,
      model: d.hardwareProperties.marketingName,
      productType: d.hardwareProperties.productType,
      lidar: lidarModels.has(d.hardwareProperties.productType),
      os: d.deviceProperties?.osVersionNumber,
      developerMode: d.deviceProperties?.developerModeStatus,
      pairing: d.connectionProperties?.pairingState,
      transport: d.connectionProperties?.transportType,
      tunnel: d.connectionProperties?.tunnelState,
    }))
  for (const phone of phones) {
    hide(phone.identifier, '<device-id>')
    hide(phone.udid, '<udid>')
    if (phone.name !== phone.model) hide(phone.name, '<device-name>')
  }
  return phones
}

function selectPhones(phones, options) {
  const selector = options.device ?? process.env.KUMO_DEVICE
  if (!selector) return phones
  const found = phones.filter((p) => [p.identifier, p.udid, p.name].includes(selector))
  if (found.length === 0) {
    throw new Failure(
      'no_device',
      'No connected iPhone matches the selector.',
      'Run status --show-ids to list connected iPhones and pass one with --device.',
    )
  }
  return found
}

async function resolveDevice(options) {
  const phones = await listPhones()
  const selected = selectPhones(phones, options)
  if (options.device ?? process.env.KUMO_DEVICE) return selected[0]
  const lidar = selected.filter((p) => p.lidar && p.pairing === 'paired')
  if (lidar.length === 0) {
    throw new Failure(
      'no_device',
      'No paired LiDAR iPhone is visible to this Mac.',
      'Connect and unlock a Pro iPhone, trust this Mac, then run status.',
    )
  }
  if (lidar.length > 1) {
    throw new Failure(
      'no_device',
      lidar.length + ' LiDAR iPhones are connected.',
      'Pass one with --device, using an identifier from status --show-ids.',
    )
  }
  return lidar[0]
}

function bundleIdFor(options) {
  const bundleId = options['bundle-id'] ?? process.env.KUMO_BUNDLE_ID ?? signingConfiguration().bundleId
  hide(bundleId, '<bundle-id>')
  return bundleId
}

async function installedApp(device, bundleId) {
  const result = await devicectl(
    ['device', 'info', 'apps', '--device', device.identifier, '--bundle-id', bundleId],
    { timeout: 60000 },
  )
  const app = (result.apps ?? []).find((a) => a.bundleIdentifier === bundleId)
  return app
    ? { installed: true, bundleId: app.bundleIdentifier, version: app.version, build: app.bundleVersion, bundleUrl: app.url }
    : { installed: false, bundleId }
}

async function lockState(device) {
  try {
    const result = await devicectl(['device', 'info', 'lockState', '--device', device.identifier], { timeout: 30000 })
    return { reachable: true, locked: result.passcodeRequired === true, unlockedSinceBoot: result.unlockedSinceBoot }
  } catch (error) {
    if (error instanceof Failure) return { reachable: false, locked: null, reason: error.code }
    throw error
  }
}

function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')
}

function formatDuration(ms) {
  return Math.round(ms) / 1000
}

function ids(device, options) {
  return options['show-ids'] ? { identifier: device.identifier, udid: device.udid, name: device.name } : {}
}

async function commandStatus(options) {
  const phones = selectPhones(await listPhones(), options)
  const bundleId = bundleIdFor(options)
  const signing = signingConfiguration()
  const entries = []
  for (const phone of phones.filter((p) => p.lidar)) {
    const lock = await lockState(phone)
    let app = { installed: null }
    if (lock.reachable) {
      try {
        const { bundleUrl: _ignored, ...visible } = await installedApp(phone, bundleId)
        app = visible
      } catch (error) {
        if (!(error instanceof Failure)) throw error
        app = { installed: null, error: error.code }
      }
    }
    entries.push({
      ...ids(phone, options),
      model: phone.model,
      os: phone.os,
      lidar: true,
      pairing: phone.pairing,
      developerMode: phone.developerMode,
      transport: phone.transport,
      reachable: lock.reachable,
      locked: lock.locked,
      kumo: app,
    })
  }
  const ready = entries.filter((e) => e.reachable && e.pairing === 'paired' && e.developerMode === 'enabled' && e.locked === false)
  return {
    ok: true,
    devices: entries,
    otherPhones: phones.filter((p) => !p.lidar).length,
    signing: { localFile: signing.localFile, teamSet: signing.teamSet, bundleIdIsExample: signing.bundleIdIsExample, configured: signing.configured },
    ready: ready.length === 1 && signing.configured,
    next: ready.length === 0 ? 'Unlock a paired LiDAR iPhone with Developer Mode enabled.' : signing.configured ? null : 'Create ios/Local.xcconfig with DEVELOPMENT_TEAM and PRODUCT_BUNDLE_IDENTIFIER.',
  }
}

function digestTree(path) {
  const hash = createHash('sha256')
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'xcuserdata') continue
      const full = join(dir, entry.name)
      hash.update(relative(path, full) + '\0')
      if (entry.isDirectory()) walk(full)
      else hash.update(readFileSync(full))
    }
  }
  walk(path)
  return hash.digest('hex')
}

function copyTree(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target)
    else copyFileSync(source, target)
  }
}

async function plistValue(plist, key) {
  const result = await run('plutil', ['-extract', key, 'raw', '-o', '-', plist])
  return result.code === 0 ? result.stdout.trim() : null
}

async function builtAppFacts(appPath) {
  const sign = await run('codesign', ['-d', '--verbose=2', appPath])
  const text = sign.stderr + sign.stdout
  const team = /TeamIdentifier=(\S+)/.exec(text)?.[1]
  return {
    signed: sign.code === 0 && team !== undefined && team !== 'not',
    provisioningProfile: existsSync(join(appPath, 'embedded.mobileprovision')),
    bundleId: await plistValue(join(appPath, 'Info.plist'), 'CFBundleIdentifier'),
    version: await plistValue(join(appPath, 'Info.plist'), 'CFBundleShortVersionString'),
    build: await plistValue(join(appPath, 'Info.plist'), 'CFBundleVersion'),
  }
}

const buildArguments = [
  '-project',
  'Kumo.xcodeproj',
  '-scheme',
  'Kumo',
  '-configuration',
  'Debug',
  '-destination',
  'generic/platform=iOS',
  '-derivedDataPath',
  '.build/ios',
  'build',
]

function classifyBuildFailure(log) {
  const errors = [...new Set(log.split('\n').filter((l) => /error:/i.test(l)).map((l) => l.trim().replaceAll(`${root}/`, '')))].slice(0, 8)
  const text = errors.join('\n')
  if (/requires a development team|No Account for Team|No signing certificate|No profiles for|Provisioning profile|code signing|Signing for/i.test(log)) {
    let action = 'In Xcode, open Kumo.xcodeproj once, select the Kumo target, and in Signing and Capabilities let automatic signing create the profile for this bundle identifier; then rerun build.'
    if (/No Account for Team/i.test(log)) action = 'In Xcode > Settings > Accounts, sign in to the Apple account that owns the team in ios/Local.xcconfig, then rerun build.'
    if (/requires a development team/i.test(log)) action = 'Set DEVELOPMENT_TEAM in ios/Local.xcconfig to your team ID, then rerun build.'
    return new Failure('signing', 'Signing failed: ' + (errors[0] ?? 'see log'), action, text)
  }
  return new Failure(
    'build_failed',
    'xcodebuild failed: ' + (errors[0] ?? lastLines(log, 2)),
    'Fix the compiler errors shown, then rerun build. The full log is .build/device-build.log.',
    text || lastLines(log, 12),
  )
}

async function commandBuild(options) {
  const signing = requireSigning()
  const plan = [
    ['xcodegen', 'generate'],
    ['xcodebuild', ...buildArguments],
  ]
  if (options['dry-run']) return { ok: true, dryRun: true, bundleIdIsExample: signing.bundleIdIsExample, commands: plan }
  const started = Date.now()
  const project = join(root, 'Kumo.xcodeproj')
  mkdirSync(join(root, '.build'), { recursive: true })
  let backup = null
  let staged = null
  if (existsSync(project)) {
    staged = mkdtempSync(join(root, '.build', 'xcodeproj-stage-'))
    copyTree(project, join(staged, 'Kumo.xcodeproj'))
  }
  note('generating the Xcode project')
  const generate = await run('xcodegen', ['generate'], { timeout: 120000 })
  if (generate.missing) {
    if (staged) rmSync(staged, { recursive: true, force: true })
    throw new Failure('tooling_missing', 'xcodegen is not installed.', 'Install it with brew install xcodegen, then rerun build.')
  }
  if (generate.code !== 0) {
    if (staged) rmSync(staged, { recursive: true, force: true })
    throw new Failure('build_failed', 'xcodegen generate failed: ' + lastLines(generate.stderr + generate.stdout, 3), 'Fix project.yml, then rerun build.')
  }
  if (staged) {
    const before = join(staged, 'Kumo.xcodeproj')
    if (digestTree(before) !== digestTree(project)) {
      const target = join(root, '.build', 'xcodeproj-backup', stamp())
      mkdirSync(target, { recursive: true })
      renameSync(before, join(target, 'Kumo.xcodeproj'))
      backup = relative(root, target)
      note('backed up the previous project to ' + backup)
    }
    rmSync(staged, { recursive: true, force: true })
  }
  note('building for the phone (signed Debug, log at .build/device-build.log)')
  const logPath = join(root, '.build', 'device-build.log')
  const built = await run('xcodebuild', buildArguments, { timeout: 1500000, logPath })
  const log = readFileSync(logPath, 'utf8')
  if (built.code !== 0) {
    const failure = classifyBuildFailure(log)
    for (const line of (failure.detail ?? '').split('\n')) note(line)
    throw failure
  }
  const appPath = join(root, appProductPath)
  if (!existsSync(appPath)) {
    throw new Failure('build_failed', 'The build finished without producing Kumo.app.', 'Read .build/device-build.log and rerun build.')
  }
  const facts = await builtAppFacts(appPath)
  if (!facts.signed) {
    throw new Failure(
      'signing',
      'The build produced an unsigned app.',
      'Check that ios/Local.xcconfig is present and that Xcode has a development profile for its bundle identifier, then rerun build.',
    )
  }
  return {
    ok: true,
    app: appProductPath,
    ...facts,
    bundleIdIsExample: signing.bundleIdIsExample,
    projectBackup: backup,
    seconds: formatDuration(Date.now() - started),
  }
}

async function commandInstall(options) {
  const bundleId = bundleIdFor(options)
  const appPath = resolve(root, options.app ?? appProductPath)
  if (!existsSync(appPath)) {
    throw new Failure('not_found', 'No built app at ' + relative(root, appPath) + '.', 'Run build first.')
  }
  const facts = await builtAppFacts(appPath)
  if (!facts.signed) {
    throw new Failure('signing', 'The app at ' + relative(root, appPath) + ' is not signed.', 'Run build with local signing configured, then rerun install.')
  }
  if (facts.bundleId !== bundleId) {
    throw new Failure(
      'refused',
      'The built app has a different bundle identifier than the one targeted.',
      'Rebuild after fixing ios/Local.xcconfig, or pass --bundle-id to match the built app.',
    )
  }
  const device = await resolveDevice(options)
  const argv = ['devicectl', 'device', 'install', 'app', '--device', device.identifier, appPath]
  if (options['dry-run']) return { ok: true, dryRun: true, command: ['xcrun', ...argv], built: facts }
  const started = Date.now()
  note('installing on the phone')
  const result = await devicectl(['device', 'install', 'app', '--device', device.identifier, appPath], { timeout: 600000 })
  const installSeconds = formatDuration(Date.now() - started)
  const { bundleUrl: _ignored, ...app } = await installedApp(device, bundleId)
  return {
    ok: true,
    ...ids(device, options),
    built: facts,
    installed: app,
    launched: false,
    installedCount: (result.installedApplications ?? []).length,
    seconds: installSeconds,
  }
}

async function documentItems(device, bundleId, subdirectory) {
  const result = await devicectl(
    [
      'device',
      'info',
      'files',
      '--device',
      device.identifier,
      '--domain-type',
      'appDataContainer',
      '--domain-identifier',
      bundleId,
      '--subdirectory',
      subdirectory,
    ],
    { timeout: 120000 },
  )
  const items = new Map()
  for (const file of result.files ?? []) {
    const path = file.relativePath ?? file.name
    const [top, ...below] = path.split('/')
    const meta = file.metadata ?? {}
    const entry = items.get(top) ?? { name: top, kind: null, bytes: 0, files: 0, modified: null }
    const modified = meta.lastModDate ?? null
    if (below.length === 0) {
      entry.kind = file.resources?.isDirectory ? 'directory' : 'file'
      if (!file.resources?.isDirectory) {
        entry.bytes += meta.size ?? 0
        entry.files += 1
      }
      if (modified) entry.modified = modified
    } else {
      entry.kind = entry.kind ?? 'directory'
      if (!file.resources?.isDirectory) {
        entry.bytes += meta.size ?? 0
        entry.files += 1
      }
      if (modified && (!entry.modified || modified > entry.modified)) entry.modified = modified
    }
    items.set(top, entry)
  }
  return [...items.values()]
    .map((e) => ({
      name: e.name,
      kind: e.kind === 'directory' && e.name.endsWith('.kumoc') ? 'package' : e.kind,
      bytes: e.bytes,
      files: e.files,
      modified: e.modified,
    }))
    .sort((a, b) => (a.modified === b.modified ? a.name.localeCompare(b.name) : (a.modified ?? '') < (b.modified ?? '') ? 1 : -1))
}

async function commandFiles(options) {
  const device = await resolveDevice(options)
  const bundleId = bundleIdFor(options)
  const subdirectory = options.path ?? 'Documents'
  const items = await documentItems(device, bundleId, subdirectory)
  return { ok: true, ...ids(device, options), path: subdirectory, count: items.length, items }
}

function isRecordingItem(item) {
  if (item.name.endsWith('.kumoc')) return item.kind === 'package'
  if (item.name.endsWith('.kumo') || item.name.endsWith('.mcap')) return item.kind === 'file'
  return false
}

function entryExists(path) {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

function physicalPath(path) {
  let current = sep
  const written = isAbsolute(path) ? path : process.cwd() + sep + path
  for (const segment of written.split(sep)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      current = dirname(current)
      continue
    }
    const next = current === sep ? sep + segment : current + sep + segment
    if (!entryExists(next)) {
      current = next
      continue
    }
    try {
      current = realpathSync(next)
    } catch {
      current = next
    }
  }
  return current
}

async function repositoryRoots() {
  const candidates = new Set([root])
  const top = await run('git', ['rev-parse', '--show-toplevel'])
  if (top.code === 0 && top.stdout.trim()) candidates.add(top.stdout.trim())
  const list = await run('git', ['worktree', 'list', '--porcelain'])
  if (list.code === 0) {
    for (const line of list.stdout.split('\n')) {
      if (line.startsWith('worktree ')) candidates.add(line.slice(9))
    }
  }
  const identities = []
  for (const candidate of candidates) {
    try {
      const stat = statSync(candidate, { bigint: true })
      identities.push({ dev: stat.dev, ino: stat.ino })
    } catch {
      continue
    }
  }
  return identities
}

async function ensureOutsideRepository(path) {
  const roots = await repositoryRoots()
  let current = physicalPath(path)
  for (;;) {
    let stat = null
    try {
      stat = statSync(current, { bigint: true })
    } catch {
      stat = null
    }
    if (stat && roots.some((r) => r.dev === stat.dev && r.ino === stat.ino)) {
      throw new Failure(
        'refused',
        'The destination is inside the repository, where recordings must never be written.',
        'Pass --to with a directory outside every checkout, or set KUMO_DEVICE_DIR.',
      )
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function directoryBytes(path) {
  const stat = statSync(path)
  if (!stat.isDirectory()) return { bytes: stat.size, files: 1 }
  let bytes = 0
  let files = 0
  for (const entry of readdirSync(path)) {
    const inner = directoryBytes(join(path, entry))
    bytes += inner.bytes
    files += inner.files
  }
  return { bytes, files }
}

function publishExclusive(partial, target, kind) {
  const refuse = () =>
    new Failure('refused', 'The destination already holds an item with that name.', 'Choose a new --to directory; pull never overwrites.')
  if (entryExists(target)) throw refuse()
  if (kind === 'file') {
    try {
      linkSync(partial, target)
    } catch (error) {
      if (error.code === 'EEXIST') throw refuse()
      throw error
    }
    unlinkSync(partial)
    return
  }
  try {
    renameSync(partial, target)
  } catch (error) {
    if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw refuse()
    throw error
  }
}

async function commandPull(options, positional) {
  const name = positional[0]
  if (!name && !options.latest) {
    throw new Failure('usage', 'Name a recording or pass --latest.', 'Run files to list recordings, then pull NAME.')
  }
  if (name && options.latest) {
    throw new Failure('usage', 'Give either NAME or --latest, not both.', 'Usage: ' + commands.pull.usage)
  }
  if (name && (name.includes('/') || name === '.' || name === '..' || name.startsWith('.'))) {
    throw new Failure('usage', 'NAME must be a single item name from files.', 'Run files and pass an item name without slashes.')
  }
  const parent = options.to
    ? options.to
    : join(process.env.KUMO_DEVICE_DIR ? process.env.KUMO_DEVICE_DIR : join(homedir(), '.kumo', 'device'), stamp())
  await ensureOutsideRepository(parent)
  const device = await resolveDevice(options)
  const bundleId = bundleIdFor(options)
  const subdirectory = options.path ?? 'Documents'
  const items = await documentItems(device, bundleId, subdirectory)
  const recordings = items.filter(isRecordingItem)
  let item
  if (name) {
    item = items.find((i) => i.name === name)
    if (!item) throw new Failure('not_found', 'No item with that name in ' + subdirectory + '.', 'Run files to see what the app holds.')
    if (!isRecordingItem(item)) {
      throw new Failure(
        'refused',
        'Only .kumo and .mcap files and .kumoc package directories can be pulled.',
        'Run files and pass a recording name.',
      )
    }
  } else {
    item = recordings[0]
    if (!item) throw new Failure('not_found', 'No recordings in ' + subdirectory + '.', 'Run files to see what the app holds.')
  }
  const parentPath = physicalPath(parent)
  const target = join(parentPath, item.name)
  if (entryExists(target)) {
    throw new Failure('refused', 'The destination already holds an item with that name.', 'Choose a new --to directory; pull never overwrites.')
  }
  const partial = join(parentPath, '.partial-' + process.pid + '-' + randomBytes(4).toString('hex') + '-' + item.name)
  const argv = [
    'device',
    'copy',
    'from',
    '--device',
    device.identifier,
    '--source',
    subdirectory + '/' + item.name,
    '--destination',
    partial,
    '--domain-type',
    'appDataContainer',
    '--domain-identifier',
    bundleId,
  ]
  const description = { name: item.name, kind: item.kind, bytes: item.bytes, files: item.files, to: parentPath }
  if (options['dry-run']) return { ok: true, dryRun: true, ...description, command: ['xcrun', 'devicectl', ...argv] }
  mkdirSync(parentPath, { recursive: true, mode: 0o700 })
  const started = Date.now()
  note('copying ' + item.name + ' (' + item.bytes + ' bytes)')
  let keep = false
  try {
    await devicectl(argv, { timeout: 1800000 })
    const got = directoryBytes(partial)
    if (got.bytes !== item.bytes) {
      keep = true
      throw new Failure(
        'device_command_failed',
        'The copy has ' + got.bytes + ' bytes but the phone lists ' + item.bytes + '.',
        'Keep the phone unlocked and retry pull into a new directory.',
        'partial copy kept at ' + partial,
      )
    }
    try {
      publishExclusive(partial, target, item.kind === 'file' ? 'file' : 'directory')
    } catch (error) {
      if (!(error instanceof Failure && error.code === 'refused')) keep = true
      throw error
    }
    return { ok: true, ...description, verifiedBytes: got.bytes, verifiedFiles: got.files, seconds: formatDuration(Date.now() - started) }
  } finally {
    if (!keep) rmSync(partial, { recursive: true, force: true })
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)]
}

function observedRate(count, start, end) {
  return count > 1 && end > start ? Math.round(((count - 1) / (end - start)) * 100) / 100 : null
}

function frameGaps(times) {
  const steps = []
  for (let i = 1; i < times.length; i++) steps.push(times[i] - times[i - 1])
  const typical = median(steps)
  const gaps = steps.filter((s) => typical > 0 && s > typical * 1.5)
  return { count: gaps.length, largestSeconds: gaps.length ? Math.round(Math.max(...gaps) * 1e6) / 1e6 : 0 }
}

const endReasons = new Set(['complete', 'stopped', 'duration', 'interrupted', 'session_error', 'low_space'])
const eventKinds = new Set(['start', 'drop', 'gap', 'reset', 'interruption', 'thermal', 'end'])
const streamIds = new Set(['image', 'pose', 'calibration', 'tracking', 'depth', 'confidence', 'mesh', 'events'])
const manifestStatuses = new Set(['recording', 'complete'])
const manifestFormats = new Set(['kumo.continuous.package'])

function code(value, known) {
  if (typeof value !== 'string') return null
  const normal = value.trim().toLowerCase().replace(/\s+/g, '_')
  return known.has(normal) ? normal : 'other'
}

function token(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(value) ? value : 'other'
}

function readHead(path, length) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const read = readSync(fd, buffer, 0, length, 0)
    return buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function sniffFormat(path, stat) {
  if (stat.isDirectory()) {
    const parts = ['manifest.json', 'video.mp4', 'sensors.mcap'].filter((p) => existsSync(join(path, p)))
    return path.endsWith('.kumoc') || parts.length > 0 ? 'KUMOC' : 'DIRECTORY'
  }
  const head = readHead(path, 8)
  if (head.length >= 5 && head.subarray(1, 5).toString('latin1') === 'MCAP') return 'MCAP'
  return null
}

function readManifest(path) {
  const file = join(path, 'manifest.json')
  if (!existsSync(file)) return { present: false }
  try {
    const stat = statSync(file)
    if (stat.size > 1048576) return { present: true, readable: false }
    return { present: true, readable: true, value: JSON.parse(readFileSync(file, 'utf8')) }
  } catch {
    return { present: true, readable: false }
  }
}

async function kumoDescribe(path) {
  const cli = join(root, 'dist/cli.mjs')
  if (!existsSync(cli)) {
    throw new Failure('tooling_missing', 'dist/cli.mjs is missing.', 'Run npm run build, then rerun summary.')
  }
  const result = await run(join(root, 'kumo'), ['describe', path], { timeout: 300000 })
  const json = parseJson(result.stdout)
  if (result.code === 0 && json?.streams) return { ok: true, json }
  return { ok: false, code: json?.error?.code ?? 'unreadable', kind: json?.error?.kind ?? null, exit: result.code }
}

async function kumoInspect(path) {
  const result = await run(join(root, 'kumo'), ['inspect', path], { timeout: 600000 })
  const json = parseJson(result.stdout)
  return result.code === 0 && json ? json : null
}

function streamSummary(stream) {
  const interval = stream.interval
  return {
    id: stream.streamId,
    encoding: stream.encoding,
    count: stream.sampleCount,
    startSeconds: interval ? interval[0] : null,
    endSeconds: interval ? interval[1] : null,
    observedHz: interval ? observedRate(stream.sampleCount, interval[0], interval[1]) : null,
  }
}

function scanMcap(path) {
  return new Promise((resolveScan) => {
    const streams = new Map()
    const child = spawn('mcap', ['--color', 'never', 'cat', '--time-format', 'ns', path], { cwd: root })
    let pending = ''
    const consume = (line) => {
      const match = /^(\d+) (\S+) \[/.exec(line)
      if (!match) return
      const time = BigInt(match[1])
      const entry = streams.get(match[2])
      if (!entry) streams.set(match[2], { count: 1, first: time, last: time })
      else {
        entry.count += 1
        if (time < entry.first) entry.first = time
        if (time > entry.last) entry.last = time
      }
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 1800000)
    child.stdout.on('data', (chunk) => {
      pending += chunk.toString('latin1')
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) consume(line)
    })
    child.stderr.resume()
    child.on('error', () => {
      clearTimeout(timer)
      resolveScan(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      consume(pending)
      resolveScan(code === 0 || code === 3 ? streams : null)
    })
  })
}

function secondsBetween(from, to) {
  return Number(to - from) / 1e9
}

async function mcapFacts(path) {
  const info = await run('mcap', ['--color', 'never', 'info', '--time-format', 'ns', path], { timeout: 300000 })
  if (info.missing) return { available: false, reason: 'mcap_cli_missing' }
  if (info.code !== 0) return { available: true, indexed: false, reason: 'unreadable' }
  const text = info.stdout
  const field = (name) => new RegExp('^' + name + ':\\s*(.*)$', 'm').exec(text)?.[1]?.trim()
  const scanned = await scanMcap(path)
  let origin = null
  if (scanned) for (const entry of scanned.values()) if (origin === null || entry.first < origin) origin = entry.first
  const streams = []
  for (const line of text.split('\n')) {
    const match = /^\t\((\d+)\)\s+(.+?)\s+(\d+)\s+msgs/.exec(line)
    if (!match) continue
    const topic = match[2].trim()
    const count = Number(match[3])
    const seen = scanned?.get(topic)
    streams.push({
      id: code(topic, streamIds) ?? 'other',
      count,
      startSeconds: seen && origin !== null ? secondsBetween(origin, seen.first) : null,
      endSeconds: seen && origin !== null ? secondsBetween(origin, seen.last) : null,
      observedHz: seen ? observedRate(count, 0, secondsBetween(seen.first, seen.last)) : null,
    })
  }
  const first = BigInt(field('start') ?? 0)
  const last = BigInt(field('end') ?? 0)
  const result = {
    available: true,
    indexed: true,
    messages: Number(field('messages')),
    durationSeconds: last > first ? Math.round(secondsBetween(first, last) * 1e6) / 1e6 : 0,
    streams,
    events: null,
  }
  if (streams.some((s) => s.id === 'events')) {
    const cat = await run('mcap', ['--color', 'never', 'cat', '--format', 'ndjson', '--topics', 'events', path], { timeout: 300000 })
    const events = cat.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line).data ?? {}
        } catch {
          return {}
        }
      })
    const byKind = new Map()
    const dropped = new Map()
    let droppedTotal = 0
    for (const event of events) {
      const kind = code(event.kind, eventKinds) ?? 'other'
      byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
      if (event.kind === 'drop') {
        const count = Number.isFinite(Number(event.count)) ? Number(event.count) : 0
        droppedTotal += count
        const stream = code(event.stream, streamIds) ?? 'unknown'
        dropped.set(stream, (dropped.get(stream) ?? 0) + count)
      }
    }
    const ended = events.findLast((e) => e.kind === 'end')
    result.events = {
      total: events.length,
      byKind: Object.fromEntries(byKind),
      droppedSamples: droppedTotal,
      droppedByStream: Object.fromEntries(dropped),
      gaps: byKind.get('gap') ?? 0,
      interruptions: byKind.get('interruption') ?? 0,
      endEvent: ended !== undefined,
      endReason: ended ? (code(ended.detail?.reason ?? ended.reason, endReasons) ?? 'unspecified') : null,
    }
  }
  return result
}

async function mcapSummary(path) {
  const direct = await mcapFacts(path)
  if (direct.indexed !== false) return direct
  const scratch = mkdtempSync(join(tmpdir(), 'kumo-mcap-'))
  try {
    const target = join(scratch, 'recovered.mcap')
    const recover = await run('mcap', ['--color', 'never', 'recover', path, '-o', target], { timeout: 600000 })
    if (![0, 3].includes(recover.code) || !existsSync(target)) return direct
    const facts = await mcapFacts(target)
    return { ...facts, indexed: false, recovered: true }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function mcapEndReason(mcap) {
  if (mcap.events?.endReason) return mcap.events.endReason
  if (mcap.recovered || mcap.indexed) return 'no_end_event'
  return 'no_summary'
}

function sensorsFinalized(mcap) {
  return mcap?.indexed === true && mcap.events?.endEvent === true
}

async function videoSummary(path) {
  const probe = await run(
    'ffprobe',
    ['-v', 'error', '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,nb_read_packets,avg_frame_rate:format=duration', '-of', 'json', path],
    { timeout: 120000 },
  )
  if (probe.missing) return { available: false, reason: 'ffprobe_missing' }
  const json = parseJson(probe.stdout)
  const stream = json?.streams?.[0]
  if (probe.code !== 0 || !stream) return { available: true, readable: false }
  const [n, d] = String(stream.avg_frame_rate ?? '0/1').split('/').map(Number)
  return {
    available: true,
    readable: true,
    codec: stream.codec_name,
    width: stream.width,
    height: stream.height,
    packets: Number(stream.nb_read_packets),
    averageFps: d ? Math.round((n / d) * 100) / 100 : null,
    durationSeconds: json.format?.duration ? Number(json.format.duration) : null,
  }
}

async function commandSummary(positional) {
  const path = positional[0]
  if (!path) throw new Failure('usage', 'Give the recording path.', 'Usage: ' + commands.summary.usage)
  const missing = new Failure('not_found', 'No recording at the given path.', 'Check the path with pull output or files, then rerun summary.')
  const full = resolve(path)
  let stat
  try {
    stat = statSync(full, { throwIfNoEntry: false })
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) throw missing
    throw error
  }
  if (!stat) throw missing
  const sniffed = sniffFormat(full, stat)
  const bytes = stat.isDirectory() ? directoryBytes(full).bytes : stat.size
  const read = await kumoDescribe(full)
  const out = { ok: true, container: stat.isDirectory() ? 'directory' : 'file', bytes }
  if (read.ok) {
    const d = read.json
    const gaps = frameGaps(d.frameTimes ?? [])
    out.format = d.format === 'KUMO' ? 'KUMO/1' : d.format
    out.reader = { cli: 'read' }
    out.complete = d.status === 'complete'
    out.status = d.status
    out.endReason = d.status === 'complete' ? 'complete' : d.status
    out.trailingBytes = d.trailingBytes
    out.spanSeconds = d.span ? Math.round((d.span[1] - d.span[0]) * 1e6) / 1e6 : null
    out.streams = (d.streams ?? []).map(streamSummary)
    out.gaps = gaps
    out.issues = (d.issues ?? []).map((i) => i.code)
    if (d.format === 'KUMO') {
      const inspect = await kumoInspect(full)
      out.drops = { skippedSamples: inspect?.skipped ?? null }
      if (inspect) {
        out.nominalHz = inspect.nominalHz
        out.largestGapSeconds = inspect.largestGapSeconds
        out.cameraTravelMetres = inspect.cameraTravelMetres
        out.depthGrid = inspect.depth
        out.imageSize = inspect.image
        out.meshSections = inspect.sections
      }
    } else {
      out.drops = { skippedSamples: null }
    }
    return out
  }
  out.format = sniffed ?? 'unknown'
  out.reader = { cli: read.exit === 4 ? 'unsupported' : 'cannot_read', code: token(read.code), exit: read.exit }
  out.issues = []
  const sensors = (mcap) => {
    out.mcap = mcap
    out.streams = mcap.streams ?? []
    out.drops = mcap.events ? { droppedSamples: mcap.events.droppedSamples, byStream: mcap.events.droppedByStream } : null
    out.gaps = mcap.events ? { count: mcap.events.gaps } : null
    if (!mcap.indexed) out.issues.push('sensors_not_finalized')
    if (!mcap.events?.endEvent) out.issues.push('no_end_event')
  }
  if (sniffed === 'MCAP') {
    const mcap = await mcapSummary(full)
    sensors(mcap)
    const images = mcap.streams?.find((s) => s.id === 'image')
    if (!images || images.count === 0) out.issues.push('no_video_samples')
    out.complete = sensorsFinalized(mcap) && images !== undefined && images.count > 0
    out.status = out.complete ? 'complete' : 'partial'
    out.endReason = mcapEndReason(mcap)
  } else if (sniffed === 'KUMOC') {
    const manifest = readManifest(full)
    const parts = {}
    for (const name of ['video.mp4', 'sensors.mcap']) {
      parts[name] = existsSync(join(full, name)) ? statSync(join(full, name)).size : null
    }
    out.parts = parts
    if (!manifest.present) {
      out.issues.push('missing_manifest')
      out.manifest = { present: false }
    } else if (!manifest.readable) {
      out.issues.push('manifest_unreadable')
      out.manifest = { present: true, readable: false }
    } else {
      const value = manifest.value ?? {}
      out.manifest = {
        present: true,
        readable: true,
        status: code(value.status, manifestStatuses),
        endReason: code(value.endReason ?? value.reason, endReasons),
        format: code(value.format, manifestFormats),
        version: Number.isInteger(value.version) ? value.version : null,
      }
    }
    let videoUsable = false
    if (parts['video.mp4'] === null) out.issues.push('missing_video')
    else {
      out.video = await videoSummary(join(full, 'video.mp4'))
      videoUsable = out.video.readable === true && out.video.packets > 0
      if (!out.video.readable) out.issues.push('video_unreadable')
      else if (!(out.video.packets > 0)) out.issues.push('no_video_samples')
    }
    let sensorsDone = false
    if (parts['sensors.mcap'] === null) out.issues.push('missing_sensors')
    else {
      const mcap = await mcapSummary(join(full, 'sensors.mcap'))
      sensors(mcap)
      sensorsDone = sensorsFinalized(mcap)
    }
    out.complete = videoUsable && sensorsDone
    out.status = out.complete ? 'complete' : 'partial'
    out.endReason = out.mcap ? mcapEndReason(out.mcap) : 'no_sensors'
    if (out.manifest.status === 'complete' && !out.complete) out.issues.push('manifest_status_unproven')
  }
  return out
}

async function commandRecord(options) {
  if (!options['shane-present']) {
    throw new Failure(
      'refused',
      'record starts a camera capture and requires --shane-present.',
      'Rerun with --shane-present only while Shane is present and taking part.',
    )
  }
  if (!recordFormats.includes(options.format ?? '')) {
    throw new Failure('usage', '--format must be one of ' + recordFormats.join(', ') + '.', 'Usage: ' + commands.record.usage)
  }
  const seconds = Number(options.seconds)
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 900) {
    throw new Failure('usage', '--seconds must be a whole number from 1 to 900.', 'Usage: ' + commands.record.usage)
  }
  const device = await resolveDevice(options)
  const bundleId = bundleIdFor(options)
  const argv = [
    'xcrun',
    'devicectl',
    'device',
    'process',
    'launch',
    '--device',
    device.identifier,
    '--terminate-existing',
    '--json-output',
    '-',
    bundleId,
    '--',
    '-kumo-record',
    options.format,
    '-kumo-seconds',
    String(seconds),
  ]
  if (options['dry-run']) return { ok: true, dryRun: true, command: argv }
  const result = await devicectl(
    ['device', 'process', 'launch', '--device', device.identifier, '--terminate-existing'],
    { timeout: 120000, trailing: [bundleId, '--', '-kumo-record', options.format, '-kumo-seconds', String(seconds)] },
  )
  return { ok: true, started: true, format: options.format, seconds, processIdentifier: result.process?.processIdentifier ?? null, next: 'Poll state, then pull --latest after the recording ends.' }
}

async function commandStop(options) {
  const device = await resolveDevice(options)
  const args = ['device', 'notification', 'post', '--device', device.identifier, '--name', stopNotification]
  if (options['dry-run']) return { ok: true, dryRun: true, command: ['xcrun', 'devicectl', ...args, '--json-output', '-'] }
  await devicectl(args, { timeout: 60000 })
  return { ok: true, posted: stopNotification, next: 'Poll state until phase is idle, then pull --latest.' }
}

function bundleLocation(url) {
  return String(url ?? '').replace(/^file:\/\//, '').replace(/^\/private(?=\/)/, '')
}

async function commandInterrupt(options) {
  if (!options['shane-present']) {
    throw new Failure(
      'refused',
      'interrupt ends a live capture and requires --shane-present.',
      'Rerun with --shane-present only while Shane is present and taking part.',
    )
  }
  const bundleId = bundleIdFor(options)
  const device = await resolveDevice(options)
  const app = await installedApp(device, bundleId)
  const location = bundleLocation(app.bundleUrl)
  if (!app.installed || !location) {
    throw new Failure(
      'refused',
      'The app for the targeted bundle identifier could not be resolved on the phone, so no process will be targeted.',
      'Run status to confirm the app is installed for this bundle identifier, then rerun.',
    )
  }
  const prefix = location.endsWith('/') ? location : location + '/'
  const processes = await devicectl(['device', 'info', 'processes', '--device', device.identifier], { timeout: 60000 })
  const match = (processes.runningProcesses ?? []).find((p) => bundleLocation(p.executable).startsWith(prefix))
  const pid = match?.processIdentifier ?? null
  const args = ['device', 'process', 'terminate', '--device', device.identifier, '--pid', pid === null ? '<pid>' : String(pid)]
  if (!options.graceful) args.push('--kill')
  if (options['dry-run']) return { ok: true, dryRun: true, running: pid !== null, command: ['xcrun', 'devicectl', ...args, '--json-output', '-'] }
  if (pid === null) throw new Failure('not_found', 'The app is not running on the phone.', 'Start a recording with record first.')
  await devicectl(args, { timeout: 60000 })
  return { ok: true, terminated: true, signal: options.graceful ? 'SIGTERM' : 'SIGKILL', next: 'Run files, then pull --latest and summary to check the partial recording.' }
}

async function commandState(options) {
  const device = await resolveDevice(options)
  const bundleId = bundleIdFor(options)
  const scratch = mkdtempSync(join(tmpdir(), 'kumo-state-'))
  try {
    const destination = join(scratch, 'status.json')
    try {
      await devicectl(
        ['device', 'copy', 'from', '--device', device.identifier, '--source', statusPath, '--destination', destination, '--domain-type', 'appDataContainer', '--domain-identifier', bundleId],
        { timeout: 60000 },
      )
    } catch (error) {
      if (error instanceof Failure && error.code === 'device_command_failed') {
        throw new Failure('not_found', 'The phone has no recorder status file yet.', 'The experimental recorder has not run. Start it with record --shane-present.', error.detail)
      }
      throw error
    }
    if (!existsSync(destination)) {
      throw new Failure('not_found', 'The phone has no recorder status file yet.', 'The experimental recorder has not run. Start it with record --shane-present.')
    }
    let status
    try {
      status = JSON.parse(readFileSync(destination, 'utf8'))
    } catch {
      throw new Failure('device_command_failed', 'The status file is not valid JSON.', 'Retry state; if it persists the recorder is writing it non-atomically.')
    }
    return { ok: true, status }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function main() {
  let parsed
  try {
    parsed = parseArguments(process.argv.slice(2))
    if (parsed.help) {
      const spec = parsed.name ? commands[parsed.name] : null
      process.stdout.write((spec ? spec.usage + '\n\n' + spec.summary : helpText()) + '\n')
      return
    }
    const { name, options, positional } = parsed
    showIds = options['show-ids'] === true
    const handlers = {
      status: () => commandStatus(options),
      build: () => commandBuild(options),
      install: () => commandInstall(options),
      files: () => commandFiles(options),
      pull: () => commandPull(options, positional),
      summary: () => commandSummary(positional),
      record: () => commandRecord(options),
      stop: () => commandStop(options),
      interrupt: () => commandInterrupt(options),
      state: () => commandState(options),
    }
    const result = await handlers[name]()
    emit(result)
  } catch (error) {
    const failure = error instanceof Failure ? error : null
    const code = failure ? failure.code : 'unexpected'
    const exit = failure ? exits[code] : 1
    const message = failure ? failure.message : 'Unexpected failure (' + (error?.code ?? error?.name ?? 'error') + ').'
    const body = { ok: false, error: { code, exit, message, action: failure ? (failure.action ?? null) : 'Rerun the command; if it repeats, report the command and this code.' } }
    if (!failure && process.env.KUMO_DEVICE_DEBUG) process.stderr.write(String(error?.stack ?? error) + '\n')
    if (failure?.detail) body.error.detail = failure.detail
    emit(body)
    note('error (' + code + '): ' + message)
    note('fix: ' + body.error.action)
    process.exitCode = exit
  }
}

await main()
