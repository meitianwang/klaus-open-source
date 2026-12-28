import { describe, expect, test } from 'bun:test'
import {
  extract12BandLogSpectrum,
  RealtimeReconnectController,
  REALTIME_RECONNECT_DELAYS_SEC,
} from './quick-input-helpers'

describe('Batch 1 audio spectrum & realtime reconnect helpers', () => {
  test('extract12BandLogSpectrum returns 12 bounded log-spaced bands across presets', () => {
    const bins = new Uint8Array(64)
    for (let i = 0; i < bins.length; i++) bins[i] = Math.min(255, 20 + i * 3)
    const calm = extract12BandLogSpectrum(bins, { preset: 'calm' })
    const vivid = extract12BandLogSpectrum(bins, { preset: 'vivid' })
    expect(calm.bands).toHaveLength(12)
    expect(vivid.bands).toHaveLength(12)
    for (const v of [...calm.bands, ...vivid.bands]) {
      expect(v).toBeGreaterThanOrEqual(0.14)
      expect(v).toBeLessThanOrEqual(1)
    }
    const calmAvg = calm.bands.reduce((a, b) => a + b, 0) / 12
    const vividAvg = vivid.bands.reduce((a, b) => a + b, 0) / 12
    expect(vividAvg).toBeGreaterThan(calmAvg)
  })

  test('RealtimeReconnectController follows 3s -> 6s -> 12s schedule and cancels cleanly', () => {
    expect([...REALTIME_RECONNECT_DELAYS_SEC]).toEqual([3, 6, 12])
    const ctrl = new RealtimeReconnectController()
    const ticks: Array<[number, number]> = []
    const ok1 = ctrl.schedule({
      onTick: (sec, attempt) => ticks.push([sec, attempt]),
      onReconnect: () => {},
    })
    expect(ok1).toBe(true)
    expect(ctrl.active).toBe(true)
    expect(ctrl.countdownSec).toBe(3)
    expect(ticks).toEqual([[3, 1]])
    ctrl.cancel()
    expect(ctrl.active).toBe(false)
    expect(ctrl.countdownSec).toBe(0)
  })
})
