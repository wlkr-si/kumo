#!/usr/bin/env node
import { spawn } from 'node:child_process'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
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
const recordingExtensions = ['.kumo', '.mcap', '.kumoc']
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
    'Selection: --device accepts a CoreDevice identifier, UDID or name. Without it the single connected LiDAR iPhone is used. Identifiers are hidden unless --show-ids is given.',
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
  const options = {}
  const positional = []
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--help' || arg === '-h') return { help: true, name }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      const kind = spec.flags[key]
      if (!kind) {
        throw new Failure('usage', 'Unknown option --' + key + ' for ' + name + '.', 'Usage: ' + spec.usage)
      }
      if (kind === 'bool') {
        if (eq !== -1) throw new Failure('usage', '--' + key + ' takes no value.', 'Usage: ' + spec.usage)
        options[key] = true
      } else {
        const value = eq === -1 ? rest[++i] : arg.slice(eq + 1)
        if (value === undefined || value === '') {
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

function note(message) {
  process.stderr.write(message + '\n')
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
  return (result.devices ?? [])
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
}

async function resolveDevice(options) {
  const phones = await listPhones()
  const selector = options.device ?? process.env.KUMO_DEVICE
  if (selector) {
    const found = phones.find((p) => [p.identifier, p.udid, p.name].includes(selector))
    if (!found) {
      throw new Failure(
        'no_device',
        'No connected iPhone matches the selector.',
        'Run status --show-ids to list connected iPhones and pass one with --device.',
      )
    }
    return found
  }
  const lidar = phones.filter((p) => p.lidar && p.pairing === 'paired')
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
  return options['bundle-id'] ?? process.env.KUMO_BUNDLE_ID ?? signingConfiguration().bundleId
}

async function installedApp(device, bundleId) {
  const result = await devicectl(
    ['device', 'info', 'apps', '--device', device.identifier, '--bundle-id', bundleId],
    { timeout: 60000 },
  )
  const app = (result.apps ?? []).find((a) => a.bundleIdentifier === bundleId)
  return app
    ? { installed: true, bundleId: app.bundleIdentifier, version: app.version, build: app.bundleVersion }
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
  const phones = await listPhones()
  const bundleId = bundleIdFor(options)
  const signing = signingConfiguration()
  const entries = []
  for (const phone of phones.filter((p) => p.lidar)) {
    const lock = await lockState(phone)
    let app = { installed: null }
    if (lock.reachable) {
      try {
        app = await installedApp(phone, bundleId)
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
  const app = await installedApp(device, bundleId)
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

function isRecordingName(name) {
  return recordingExtensions.some((ext) => name.endsWith(ext))
}

function nearestExisting(path) {
  let current = resolve(path)
  const rest = []
  while (!existsSync(current)) {
    rest.unshift(basename(current))
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return join(realpathSync(current), ...rest)
}

async function repositoryRoots() {
  const roots = new Set([realpathSync(root)])
  const list = await run('git', ['worktree', 'list', '--porcelain'])
  if (list.code === 0) {
    for (const line of list.stdout.split('\n')) {
      if (line.startsWith('worktree ') && existsSync(line.slice(9))) roots.add(realpathSync(line.slice(9)))
    }
  }
  return [...roots]
}

async function ensureOutsideRepository(path) {
  const candidate = nearestExisting(path)
  for (const repo of await repositoryRoots()) {
    if (candidate === repo || candidate.startsWith(repo + sep)) {
      throw new Failure(
        'refused',
        'The destination is inside the repository, where recordings must never be written.',
        'Pass --to with a directory outside every checkout, or set KUMO_DEVICE_DIR.',
      )
    }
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
    ? resolve(options.to)
    : join(process.env.KUMO_DEVICE_DIR ? resolve(process.env.KUMO_DEVICE_DIR) : join(homedir(), '.kumo', 'device'), stamp())
  await ensureOutsideRepository(parent)
  const device = await resolveDevice(options)
  const bundleId = bundleIdFor(options)
  const subdirectory = options.path ?? 'Documents'
  const items = await documentItems(device, bundleId, subdirectory)
  const recordings = items.filter((i) => isRecordingName(i.name))
  const item = name ? items.find((i) => i.name === name) : recordings[0]
  if (!item) {
    throw new Failure(
      'not_found',
      name ? 'No item with that name in ' + subdirectory + '.' : 'No recordings in ' + subdirectory + '.',
      'Run files to see what the app holds.',
    )
  }
  const target = join(parent, item.name)
  if (existsSync(target)) {
    throw new Failure('refused', 'The destination already holds an item with that name.', 'Choose a new --to directory; pull never overwrites.')
  }
  const partial = join(parent, '.partial-' + process.pid + '-' + item.name)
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
  const description = { name: item.name, kind: item.kind, bytes: item.bytes, files: item.files, to: parent }
  if (options['dry-run']) return { ok: true, dryRun: true, ...description, command: ['xcrun', 'devicectl', ...argv] }
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const started = Date.now()
  note('copying ' + item.name + ' (' + item.bytes + ' bytes)')
  try {
    await devicectl(argv, { timeout: 1800000 })
    const got = directoryBytes(partial)
    if (got.bytes !== item.bytes) {
      throw new Failure(
        'device_command_failed',
        'The copy has ' + got.bytes + ' bytes but the phone lists ' + item.bytes + '.',
        'Keep the phone unlocked and retry pull into a new directory.',
        'partial copy kept at ' + partial,
      )
    }
    if (existsSync(target)) throw new Failure('refused', 'The destination appeared during the copy.', 'Retry with a new --to directory.')
    renameSync(partial, target)
    return { ok: true, ...description, verifiedBytes: got.bytes, verifiedFiles: got.files, seconds: formatDuration(Date.now() - started) }
  } catch (error) {
    if (!(error instanceof Failure && error.detail?.startsWith('partial copy kept'))) {
      rmSync(partial, { recursive: true, force: true })
    }
    throw error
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

function sniffFormat(path) {
  const stat = statSync(path)
  if (stat.isDirectory()) return existsSync(join(path, 'manifest.json')) ? 'KUMOC' : 'DIRECTORY'
  const head = readFileSync(path).subarray(0, 8)
  if (head.subarray(1, 5).toString('latin1') === 'MCAP') return 'MCAP'
  return null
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

async function mcapFacts(path) {
  const info = await run('mcap', ['--color', 'never', 'info', '--time-format', 'ns', path], { timeout: 300000 })
  if (info.missing) return { available: false, reason: 'mcap_cli_missing' }
  if (info.code !== 0) return { available: true, indexed: false, reason: lastLines(info.stderr, 2) }
  const text = info.stdout
  const field = (name) => new RegExp('^' + name + ':\\s*(.*)$', 'm').exec(text)?.[1]?.trim()
  const start = Number(field('start'))
  const end = Number(field('end'))
  const streams = []
  for (const line of text.split('\n')) {
    const match = /^\t\((\d+)\)\s+(.+?)\s+(\d+)\s+msgs/.exec(line)
    if (match) {
      const count = Number(match[3])
      streams.push({
        id: match[2].trim(),
        count,
        startSeconds: null,
        endSeconds: null,
        observedHz: observedRate(count, 0, (end - start) / 1e9),
      })
    }
  }
  const result = {
    available: true,
    indexed: true,
    messages: Number(field('messages')),
    durationSeconds: end > start ? Math.round(((end - start) / 1e9) * 1e6) / 1e6 : 0,
    streams,
    events: null,
  }
  if (streams.some((s) => s.id === 'events')) {
    const cat = await run('mcap', ['cat', '--format', 'ndjson', '--topics', 'events', path], { timeout: 300000 })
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
    const byKind = {}
    const dropped = {}
    let droppedTotal = 0
    for (const event of events) {
      byKind[event.kind] = (byKind[event.kind] ?? 0) + 1
      if (event.kind === 'drop') {
        const count = Number(event.count ?? 0)
        droppedTotal += count
        const stream = event.stream ?? 'unknown'
        dropped[stream] = (dropped[stream] ?? 0) + count
      }
    }
    const end = events.findLast((e) => e.kind === 'end')
    result.events = {
      total: events.length,
      byKind,
      droppedSamples: droppedTotal,
      droppedByStream: dropped,
      gaps: byKind.gap ?? 0,
      interruptions: byKind.interruption ?? 0,
      endReason: end ? (end.detail?.reason ?? end.reason ?? 'end') : null,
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
    return { ...facts, indexed: false, recovered: true, recoveryNote: lastLines(recover.stderr, 1) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function mcapStatus(mcap) {
  if (mcap.indexed) return 'indexed'
  return mcap.recovered ? 'truncated_recovered' : 'unreadable'
}

function mcapEndReason(mcap) {
  if (mcap.events?.endReason) return mcap.events.endReason
  if (mcap.recovered || mcap.indexed) return 'no_end_event'
  return 'no_summary'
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
  if (!existsSync(path)) {
    throw new Failure('not_found', 'No recording at the given path.', 'Check the path with pull output or files, then rerun summary.')
  }
  const full = resolve(path)
  const stat = statSync(full)
  const sniffed = sniffFormat(full)
  const bytes = stat.isDirectory() ? directoryBytes(full).bytes : stat.size
  const read = await kumoDescribe(full)
  const out = { ok: true, container: stat.isDirectory() ? 'directory' : 'file', bytes }
  if (read.ok) {
    const d = read.json
    const times = d.frameTimes ?? []
    const gaps = frameGaps(times)
    out.format = d.format === 'KUMO' ? 'KUMO/1' : d.format
    out.reader = { cli: 'read' }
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
  out.reader = { cli: read.exit === 4 ? 'unsupported' : 'cannot_read', code: read.code, exit: read.exit, note: 'The repository CLI cannot read this format yet; facts below come from mcap and ffprobe.' }
  if (sniffed === 'MCAP') {
    const mcap = await mcapSummary(full)
    out.mcap = mcap
    out.status = mcapStatus(mcap)
    out.endReason = mcapEndReason(mcap)
    out.streams = mcap.streams ?? []
    out.drops = mcap.events ? { droppedSamples: mcap.events.droppedSamples, byStream: mcap.events.droppedByStream } : null
    out.gaps = mcap.events ? { count: mcap.events.gaps } : null
  } else if (sniffed === 'KUMOC') {
    const manifestPath = join(full, 'manifest.json')
    let manifest = null
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      manifest = null
    }
    const parts = {}
    for (const name of ['video.mp4', 'sensors.mcap']) {
      parts[name] = existsSync(join(full, name)) ? statSync(join(full, name)).size : null
    }
    out.parts = parts
    out.manifest = manifest
      ? { readable: true, status: manifest.status ?? null, endReason: manifest.endReason ?? manifest.reason ?? null, format: manifest.format ?? null, version: manifest.version ?? null }
      : { readable: false }
    if (existsSync(join(full, 'video.mp4'))) out.video = await videoSummary(join(full, 'video.mp4'))
    if (existsSync(join(full, 'sensors.mcap'))) {
      const mcap = await mcapSummary(join(full, 'sensors.mcap'))
      out.mcap = mcap
      out.streams = mcap.streams ?? []
      out.drops = mcap.events ? { droppedSamples: mcap.events.droppedSamples, byStream: mcap.events.droppedByStream } : null
      out.gaps = mcap.events ? { count: mcap.events.gaps } : null
    }
    out.status = out.manifest.status ?? (out.mcap ? mcapStatus(out.mcap) : 'no_sensors')
    out.endReason = out.mcap ? mcapEndReason(out.mcap) : (out.manifest.endReason ?? 'no_sensors')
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

async function commandInterrupt(options) {
  if (!options['shane-present']) {
    throw new Failure(
      'refused',
      'interrupt ends a live capture and requires --shane-present.',
      'Rerun with --shane-present only while Shane is present and taking part.',
    )
  }
  const device = await resolveDevice(options)
  const processes = await devicectl(['device', 'info', 'processes', '--device', device.identifier], { timeout: 60000 })
  const match = (processes.runningProcesses ?? []).find((p) => /\/Kumo\.app\//.test(p.executable ?? ''))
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
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } catch (error) {
    const failure = error instanceof Failure ? error : null
    const code = failure ? failure.code : 'unexpected'
    const exit = failure ? exits[code] : 1
    const message = failure ? failure.message : String(error?.message ?? error)
    const body = { ok: false, error: { code, exit, message, action: failure?.action ?? null } }
    if (failure?.detail) body.error.detail = failure.detail
    process.stdout.write(JSON.stringify(body, null, 2) + '\n')
    process.stderr.write('error (' + code + '): ' + message + '\n')
    if (failure?.action) process.stderr.write('fix: ' + failure.action + '\n')
    process.exitCode = exit
  }
}

await main()
