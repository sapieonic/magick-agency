import { describe, expect, it } from 'vitest';
import {
  MOBILE_STATION_HEARTBEAT_GRACE_MS,
  MOBILE_STATION_PROBE_MS,
  STATION_HEARTBEAT_GRACE_MS,
  STATION_HEARTBEAT_SWEEP_MS,
  WEB_STATION_APP_SILENCE_MS,
  WEB_STATION_PRESENCE_RENEW_MS,
  WEB_STATION_PROBE_MS,
  stationAppSilenceMs,
  stationHeartbeatGraceMs,
  stationProbeMs,
} from '../../../src/timers.js';

// The station liveness numbers, as relations rather than only values: the mobile
// backstop is "a silent phone is closed within about 10–15s", and that is a property
// of three numbers together, so a retune of one that breaks it fails here.
describe('station liveness timers', () => {
  it('pins the values (SNAPSHOT)', () => {
    expect(STATION_HEARTBEAT_GRACE_MS).toBe(30_000);
    expect(MOBILE_STATION_HEARTBEAT_GRACE_MS).toBe(10_000);
    expect(MOBILE_STATION_PROBE_MS).toBe(3_000);
    expect(STATION_HEARTBEAT_SWEEP_MS).toBe(5_000);
    expect(WEB_STATION_PROBE_MS).toBe(10_000);
    expect(WEB_STATION_PRESENCE_RENEW_MS).toBe(8_000);
    expect(WEB_STATION_APP_SILENCE_MS).toBe(180_000);
  });

  it('serves each client kind its own grace; the web keeps the 30s it always had', () => {
    expect(stationHeartbeatGraceMs('web')).toBe(STATION_HEARTBEAT_GRACE_MS);
    expect(stationHeartbeatGraceMs('mobile')).toBe(MOBILE_STATION_HEARTBEAT_GRACE_MS);
  });

  it('probes each client kind at its own cadence; only the web has an app-silence backstop', () => {
    expect(stationProbeMs('web')).toBe(WEB_STATION_PROBE_MS);
    expect(stationProbeMs('mobile')).toBe(MOBILE_STATION_PROBE_MS);
    expect(stationAppSilenceMs('web')).toBe(WEB_STATION_APP_SILENCE_MS);
    expect(stationAppSilenceMs('mobile')).toBeNull();
  });

  it('a silent mobile station is closed within 15s, and only after three probes went unanswered', () => {
    expect(MOBILE_STATION_HEARTBEAT_GRACE_MS + STATION_HEARTBEAT_SWEEP_MS).toBeLessThanOrEqual(15_000);
    expect(MOBILE_STATION_PROBE_MS * 3).toBeLessThanOrEqual(MOBILE_STATION_HEARTBEAT_GRACE_MS);
  });

  it('a web station whose pongs stop is closed within 35s, as before, and only after three probes went unanswered', () => {
    expect(STATION_HEARTBEAT_GRACE_MS + STATION_HEARTBEAT_SWEEP_MS).toBeLessThanOrEqual(35_000);
    expect(WEB_STATION_PROBE_MS * 3).toBeLessThanOrEqual(STATION_HEARTBEAT_GRACE_MS);
  });

  it('a pong renews a web station\'s presence often enough for its 30s ownership key, and a visible tab\'s pings mostly do it', () => {
    // Renewed by the first pong at least WEB_STATION_PRESENCE_RENEW_MS after the last renewal:
    // at worst one probe later, so twice inside the ownership key's 30s TTL.
    expect(WEB_STATION_PRESENCE_RENEW_MS + WEB_STATION_PROBE_MS).toBeLessThan(STATION_HEARTBEAT_GRACE_MS / 1.5);
    // Under a probe, so a throttled tab is renewed by every pong; not far under, so a tab
    // pinging every 10s is renewed by its pings and not by most pongs as well.
    expect(WEB_STATION_PRESENCE_RENEW_MS).toBeLessThan(WEB_STATION_PROBE_MS);
    expect(WEB_STATION_PRESENCE_RENEW_MS).toBeGreaterThanOrEqual(WEB_STATION_PROBE_MS / 2);
  });

  it('the web backstop never closes a tab Chrome throttles to one ping a minute, nor stands in for the 30s grace', () => {
    // Chrome's intensive throttling runs a hidden tab's timers about once a minute; a
    // throttled ping can land late, so the backstop allows at least two missed minutes.
    expect(WEB_STATION_APP_SILENCE_MS).toBeGreaterThanOrEqual(3 * 60_000);
    expect(WEB_STATION_APP_SILENCE_MS).toBeGreaterThan(STATION_HEARTBEAT_GRACE_MS * 2);
  });
});
