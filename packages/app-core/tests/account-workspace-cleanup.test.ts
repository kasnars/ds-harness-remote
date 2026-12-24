import { beforeEach, expect, it, vi } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'
import type { AppState, StoreAccess } from '../src/state/store-state'
import type { RemoteDevice, WorkspaceShortcut } from '../src/types'

const mocks = vi.hoisted(() => ({
  keys: new Map<string, string>(),
  authenticate: vi.fn(),
  listDevices: vi.fn(),
  deviceFor: vi.fn(),
  getPresence: vi.fn(),
  signInWith: vi.fn(),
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
  setItemAsync: async (key: string, value: string) => { mocks.keys.set(key, value) },
  deleteItemAsync: async (key: string) => { mocks.keys.delete(key) },
}))
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), NotificationFeedbackType: { Success: 'success' } }))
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
  access.set(createAccountActions(access))
  return access
}
function prepare() {
  vi.resetAllMocks()
  mocks.keys.clear()
  mocks.authenticate.mockResolvedValue({ api: {
    listDevices: mocks.listDevices, deviceFor: mocks.deviceFor, getPresence: mocks.getPresence,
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
