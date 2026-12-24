import { beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { AppState, StoreAccess } from '../src/state/store-state'
import type { RemoteDevice, RemoteSession, WorkspaceShortcut, WorkspaceView } from '../src/types'

const mocks = vi.hoisted(() => ({
  keys: new Map<string, string>(),
  authenticate: vi.fn(),
  listDevices: vi.fn(),
  removeAccountDevice: vi.fn(),
  deviceFor: vi.fn(),
  getPresence: vi.fn(),
  signInWith: vi.fn(),
  beforeWrite: vi.fn(),
}))
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))
vi.mock('expo-application', () => ({ applicationId: 'test' }))
vi.mock('expo-device', () => ({ modelName: 'TestPhone' }))
vi.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
  randomUUID: () => globalThis.crypto.randomUUID(),
}))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async (key: string) => mocks.keys.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { await mocks.beforeWrite(key, value); mocks.keys.set(key, value) },
  deleteItemAsync: async (key: string) => { mocks.keys.delete(key) },
}))
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), selectionAsync: vi.fn(), NotificationFeedbackType: { Success: 'success' } }))
vi.mock('../src/services/remote-runtime', () => ({ AndroidRemoteRuntime: class {} }))
vi.mock('../src/services/server-session', () => ({ serverSession: {
  authenticate: mocks.authenticate,
  clearCredentials: (clear: () => Promise<void>) => clear(),
} }))
vi.mock('../src/services/login', () => ({
  loginFlow: { createContext: async (baseUrl: string) => ({ baseUrl }), signInWith: mocks.signInWith },
  passwordLoginChannel: { busyAction: 'login' },
}))
vi.mock('../src/services/download-cache', () => ({ clearDownloads: vi.fn() }))
vi.mock('../src/services/browse-memory', () => ({ hostListScope: vi.fn(), pruneHiddenOfflineHosts: vi.fn() }))

import { RemoteApiError } from '../src/lib/errors'
import { createAccountActions } from '../src/state/account-actions'
import { AccountEffects } from '../src/state/account-effects'
import { SessionRuntime } from '../src/state/session-runtime'
import { createWorkspaceActions } from '../src/state/workspace-actions'
import { initialData } from '../src/state/store-state'
import {
  createDeviceIdentity, loadFavoriteWorkspaces, loadLastConnectedDeviceId, loadRecentWorkspaces,
  loadTrustedHosts, saveFavoriteWorkspaces, saveLastConnectedDeviceId, saveRecentWorkspaces, saveServerConfig, trustHost,
} from '../src/services/storage'

const url = 'https://example.invalid'
const host = (deviceId: string): RemoteDevice => ({
  deviceId, name: 'Test Host', platform: 'linux', identityKey: 'test-key', membershipId: `membership-${deviceId}`,
  online: false, trusted: true, fingerprint: 'test-fingerprint',
})
const shortcut = (deviceId: string): WorkspaceShortcut => ({
  deviceId, deviceName: 'Test Host', key: `workspace-${deviceId}`, workspaceId: `workspace-${deviceId}`,
  backend: 'harness', title: 'Test Workspace', path: '/test-workspace', addedAt: 1,
})
function createStore() {
  let state = { ...initialData(), disconnect: vi.fn(async () => undefined) } as unknown as AppState
  const access: StoreAccess = {
    get: () => state,
    set: patch => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) } },
  }
  const effects = new AccountEffects()
  const runtime = new SessionRuntime(access, undefined, effects)
  access.set(createAccountActions(access, effects))
  access.set(createWorkspaceActions({
    ...access, connection: runtime.connection,
    getConnectionGeneration: () => runtime.connectionGeneration,
    closeActiveCursorStream: async () => undefined,
  }, effects))
  return { ...access, runtime }
}
function prepare() {
  vi.resetAllMocks()
  mocks.keys.clear()
  mocks.authenticate.mockResolvedValue({ api: {
    listDevices: mocks.listDevices, deviceFor: mocks.deviceFor, getPresence: mocks.getPresence,
    removeAccountDevice: mocks.removeAccountDevice,
  } })
  mocks.deviceFor.mockImplementation(async (id: string) => ({ ...host(id), role: 'host' }))
  mocks.getPresence.mockResolvedValue({ online: false })
}
beforeEach(prepare)

async function seed(account: string, ids: string[], lastId: string, pin = true) {
  await saveServerConfig({ baseUrl: url, account, loginMethod: 'password' })
  await createDeviceIdentity()
  if (pin) for (const id of ids) await trustHost(host(id))
  await saveFavoriteWorkspaces(ids.map(shortcut))
  await saveRecentWorkspaces(ids.map(shortcut))
  await saveLastConnectedDeviceId(lastId)
}

async function expectShortcuts(store: StoreAccess, ids: string[], lastId?: string) {
  const expected = ids.map(shortcut)
  expect(store.get().favoriteWorkspaces).toEqual(expected)
  expect(store.get().recentWorkspaces).toEqual(expected)
  expect(store.get().lastConnectedDeviceId).toBe(lastId)
  expect(await loadFavoriteWorkspaces()).toEqual(expected)
  expect(await loadRecentWorkspaces()).toEqual(expected)
  expect(await loadLastConnectedDeviceId()).toBe(lastId)
}

it('reconciles remembered workspaces and last Host on reauthentication, including after restart', async () => {
  await runScenarios([
    { name: 'different account, no memberships', account: 'B', remaining: [], last: undefined },
    { name: 'same account, one removed Host', account: 'A', remaining: ['retained'], last: undefined },
    { name: 'same account, offline Hosts remain authorized', account: 'A', remaining: ['removed', 'retained'], last: 'removed' },
  ].map(({ name, account, remaining, last }) => ({ name, run: async () => {
    const ids = ['removed', 'retained']
    await seed('A', ids, 'removed')
    mocks.listDevices.mockResolvedValue(ids.map(host))
    const store = createStore()
    await store.get().bootstrap()
    await expectShortcuts(store, ids, 'removed')
    mocks.listDevices.mockRejectedValueOnce(new RemoteApiError('DEVICE_REVOKED', 'revoked'))
    await store.get().refreshDevices()
    expect(store.get().reauthRequired).toBe(true)
    mocks.signInWith.mockResolvedValue({ account, loginMethod: 'password' })
    mocks.listDevices.mockResolvedValue(remaining.map(host))
    expect(await store.get().configureServer(url, account, 'test-password')).toBe(true)
    expect(store.get().account).toBe(account)
    expect(store.get().devices.map(device => device.deviceId)).toEqual(remaining)
    expect((await loadTrustedHosts()).map(device => device.deviceId)).toEqual(remaining)
    await expectShortcuts(store, remaining, last)
    expect(store.get().pendingAutoConnectDeviceId).toBeUndefined()
    const restarted = createStore()
    await restarted.get().bootstrap()
    await expectShortcuts(restarted, remaining, last)
  } })), prepare)
})

it('prunes stale shortcuts without a remaining trust pin, but preserves memberships on descriptor or directory failure', async () => {
  await runScenarios([
    { name: 'already forgotten Host', list: [], expected: [], last: undefined },
    { name: 'listed Host with unavailable descriptor', list: ['retained'], expected: ['retained'], last: 'retained' },
    { name: 'directory unavailable', list: undefined, expected: ['retained'], last: 'retained' },
  ].map(({ name, list, expected, last }) => ({ name, run: async () => {
    await seed('A', ['retained'], 'retained', false)
    mocks.deviceFor.mockRejectedValue(new Error('descriptor unavailable'))
    if (list === undefined) mocks.listDevices.mockRejectedValue(new Error('directory unavailable'))
    else mocks.listDevices.mockResolvedValue(list.map(host))
    const store = createStore()
    await store.get().bootstrap()
    await expectShortcuts(store, expected, last)
  } })), prepare)
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const newWorkspace: WorkspaceView = {
  workspaceId: 'new-workspace', title: 'New Workspace', path: '/new-workspace',
  backend: 'harness', sessionIds: ['new-session'], createdAt: '', updatedAt: '',
}
const newSession: RemoteSession = {
  sessionId: 'new-session', running: false, blank: false, updatedAt: 1,
}

it('serializes refresh pruning, favorite changes and recent visits, including late visits to removed Hosts', async () => {
  await seed('A', ['removed', 'retained'], 'removed')
  mocks.listDevices.mockResolvedValue(['removed', 'retained'].map(host))
  const store = createStore()
  await store.get().bootstrap()
  store.set({ selectedDevice: host('retained'), workspaces: [newWorkspace] })
  const entered = deferred(), release = deferred()
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) { entered.resolve(); await release.promise }
  })
  mocks.listDevices.mockResolvedValue([host('retained')])
  const refreshing = store.get().refreshDevices()
  await entered.promise
  const favorite = store.get().toggleFavoriteWorkspace(newWorkspace)
  const recent = store.runtime.rememberRecentWorkspace(newSession)
  const remove = store.get().removeFavoriteWorkspace('retained', 'workspace-retained')
  release.resolve()
  await Promise.all([refreshing, favorite, recent, remove])
  expect(store.get().favoriteWorkspaces.map(item => item.workspaceId)).toEqual(['new-workspace'])
  expect(store.get().recentWorkspaces.map(item => item.workspaceId)).toEqual(['new-workspace', 'workspace-retained'])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  store.set({ selectedDevice: host('removed') })
  await store.runtime.rememberRecentWorkspace(newSession)
  expect(await store.get().toggleFavoriteWorkspace(newWorkspace)).toBe(false)
  expect(store.get().favoriteWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().recentWorkspaces.every(item => item.deviceId === 'retained')).toBe(true)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
})

it('publishes a completed shortcut write even when a newer refresh fails', async () => {
  await seed('A', ['removed', 'retained'], 'removed', false)
  mocks.listDevices.mockResolvedValue(['removed', 'retained'].map(host))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) { entered.resolve(); await release.promise }
  })
  mocks.listDevices.mockResolvedValueOnce([host('retained')]).mockRejectedValueOnce(new Error('directory unavailable'))
  const refreshing = store.get().refreshDevices()
  await entered.promise
  const newer = store.get().refreshDevices()
  release.resolve()
  await Promise.all([refreshing, newer])
  expect(store.get().favoriteWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().recentWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  expect(store.get().lastConnectedDeviceId).toBeUndefined()
  expect(await loadLastConnectedDeviceId()).toBeUndefined()
})

it('keeps successfully persisted fields in sync and retries failed shortcut pruning', async () => {
  await seed('A', ['removed', 'retained'], 'removed', false)
  mocks.listDevices.mockResolvedValue(['removed', 'retained'].map(host))
  const store = createStore()
  await store.get().bootstrap()
  mocks.listDevices.mockResolvedValue([host('retained')])
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) throw new Error('storage unavailable')
  })
  await store.get().refreshDevices()
  expect(store.get().error).toBeTruthy()
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect(store.get().favoriteWorkspaces.map(item => item.deviceId)).toEqual(['removed', 'retained'])
  expect(store.get().recentWorkspaces.map(item => item.deviceId)).toEqual(['retained'])
  expect(await loadFavoriteWorkspaces()).toEqual(store.get().favoriteWorkspaces)
  expect(await loadRecentWorkspaces()).toEqual(store.get().recentWorkspaces)
  expect(await loadLastConnectedDeviceId()).toBeUndefined()
  expect(store.get().lastConnectedDeviceId).toBeUndefined()
  mocks.beforeWrite.mockReset()
  await store.get().refreshDevices()
  await expectShortcuts(store, ['retained'])
  expect(store.get().error).toBeUndefined()
})

it('invalidates queued shortcut mutations before switching to a different account', async () => {
  await seed('A', ['removed', 'retained'], 'removed', false)
  mocks.listDevices.mockResolvedValue(['removed', 'retained'].map(host))
  const store = createStore()
  await store.get().bootstrap()
  store.set({ selectedDevice: host('retained'), workspaces: [newWorkspace] })
  const entered = deferred(), release = deferred()
  mocks.beforeWrite.mockImplementation(async (key: string) => {
    if (key.includes('favorite-workspaces')) { entered.resolve(); await release.promise }
  })
  mocks.listDevices.mockResolvedValueOnce([host('retained')]).mockResolvedValue([])
  const refreshing = store.get().refreshDevices()
  await entered.promise
  const favorite = store.get().toggleFavoriteWorkspace(newWorkspace)
  const recent = store.runtime.rememberRecentWorkspace(newSession)
  mocks.signInWith.mockResolvedValue({ account: 'B', loginMethod: 'password' })
  const signingIn = store.get().configureServer(url, 'B', 'test-password')
  release.resolve()
  await Promise.all([refreshing, favorite, recent, signingIn])
  expect(await favorite).toBe(false)
  expect(store.get().account).toBe('B')
  await expectShortcuts(store, [])
  expect(mocks.beforeWrite.mock.calls.filter(([key, value]) =>
    String(key).includes('workspaces') && String(value).includes('new-workspace'))).toEqual([])
})

it('ignores an in-flight directory response after a successful explicit Host removal', async () => {
  const ids = ['removed', 'retained']
  await seed('A', ids, 'removed')
  mocks.listDevices.mockResolvedValue(ids.map(host))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.listDevices.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return ids.map(host)
  }).mockResolvedValue([host('retained')])
  const refreshing = store.get().refreshDevices()
  await entered.promise
  expect(await store.get().forgetDevice('removed')).toBe(true)
  expect(mocks.removeAccountDevice).toHaveBeenCalledTimes(1)
  expect(mocks.removeAccountDevice).toHaveBeenCalledWith('removed')
  release.resolve()
  await refreshing
  expect(store.get().refreshing).toBe(false)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(['retained'])
  expect((await loadTrustedHosts()).map(item => item.deviceId)).toEqual(['retained'])
  await expectShortcuts(store, ['retained'])

  store.set({ selectedDevice: host('removed'), workspaces: [newWorkspace] })
  expect(await store.get().toggleFavoriteWorkspace(newWorkspace)).toBe(false)
  await store.runtime.rememberRecentWorkspace(newSession)
  await expectShortcuts(store, ['retained'])

  // A later authoritative refresh still works, including a legitimately re-added Host.
  mocks.listDevices.mockResolvedValue(ids.map(host))
  await store.get().refreshDevices()
  expect(store.get().devices.find(item => item.deviceId === 'removed')?.trusted).toBe(false)
})

it('keeps an in-flight directory response when explicit Host removal fails', async () => {
  const ids = ['removed', 'retained']
  await seed('A', ids, 'removed')
  mocks.listDevices.mockResolvedValue(ids.map(host))
  const store = createStore()
  await store.get().bootstrap()
  const entered = deferred(), release = deferred()
  mocks.listDevices.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return ids.map(host)
  })
  const refreshing = store.get().refreshDevices()
  await entered.promise
  mocks.removeAccountDevice.mockRejectedValueOnce(new Error('remove failed'))
  expect(await store.get().forgetDevice('removed')).toBe(false)
  release.resolve()
  await refreshing
  expect(store.get().refreshing).toBe(false)
  expect(store.get().devices.map(item => item.deviceId)).toEqual(ids)
  await expectShortcuts(store, ids, 'removed')
})

it('removes deleted workspace shortcuts from memory, reports save failures and retries on refresh', async () => {
  await runScenarios([
    { name: 'favorite write fails', failures: ['favorite-workspaces'] },
    { name: 'recent write fails', failures: ['recent-workspaces'] },
    { name: 'both writes fail', failures: ['favorite-workspaces', 'recent-workspaces'] },
  ].map(({ name, failures }) => ({ name, run: async () => {
    const ids = ['removed', 'retained']
    await seed('A', ids, 'removed')
    mocks.listDevices.mockResolvedValue(ids.map(host))
    const store = createStore()
    await store.get().bootstrap()
    const target = { ...newWorkspace, workspaceId: 'workspace-removed' }
    const workspaceDelete = vi.fn(async () => undefined)
    const proxy = { workspaceDelete }
    Object.assign(store.runtime.connection, { requireProxy: () => proxy })
    store.set({
      connection: { phase: 'connected', stats: { mode: 'Relay', connected: true } },
      selectedDevice: host('removed'), workspaces: [target, newWorkspace],
    })
    mocks.beforeWrite.mockImplementation(async (key: string) => {
      if (failures.some(field => key.includes(field))) throw new Error('storage unavailable')
    })
    expect(await store.get().workspaceDelete(target.workspaceId)).toBe(true)
    expect(store.get().workspaces.map(item => item.workspaceId)).toEqual([newWorkspace.workspaceId])
    expect(store.get().favoriteWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().recentWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().error).toBeTruthy()
    expect(await loadFavoriteWorkspaces()).toEqual((failures.includes('favorite-workspaces') ? ids : ['retained']).map(shortcut))
    expect(await loadRecentWorkspaces()).toEqual((failures.includes('recent-workspaces') ? ids : ['retained']).map(shortcut))

    // Repeated storage failure must not undo the local removal or suppress the error.
    await store.get().refreshDevices()
    expect(store.get().devices.map(item => item.deviceId)).toEqual(ids)
    expect(store.get().favoriteWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().recentWorkspaces).toEqual([shortcut('retained')])
    expect(store.get().error).toBeTruthy()

    // Retrying during a normal directory refresh must not repeat the remote deletion.
    mocks.beforeWrite.mockReset()
    await store.get().refreshDevices()
    await expectShortcuts(store, ['retained'], 'removed')
    expect(store.get().error).toBeUndefined()
    expect(workspaceDelete).toHaveBeenCalledTimes(1)
    expect(workspaceDelete).toHaveBeenCalledWith(target.workspaceId)
    const restarted = createStore()
    await restarted.get().bootstrap()
    await expectShortcuts(restarted, ['retained'], 'removed')
  } })), prepare)
})
