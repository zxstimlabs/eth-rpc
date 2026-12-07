/**
 * The live dashboard: polls the ops view and redraws. Nothing is kept but the
 * latest snapshot, in memory.
 */

import { Box, Text, useApp, useInput } from 'ink'
import { type ReactNode, useState, useSyncExternalStore } from 'react'
import { bar, clock, duration, latency, num, percent, span, sparkline } from '../format'
import { fetchSnapshot, type Snapshot } from '../snapshot'
import { activityOf, type ChainLoad, problemsOf, type StatusClasses, todayOf, windowOf } from '../summary'
import { createPoller } from './poller'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

export type AppProps = {
  url: string
  budget: number
  intervalMs: number
  /** Where snapshots come from. Tests pass a fake. */
  load?: (url: string) => Promise<Snapshot>
}

export function App({ url, budget, intervalMs, load = fetchSnapshot }: AppProps) {
  const { exit } = useApp()
  // The dashboard's props don't change while it runs: one poller for its life.
  const [poller] = useState(() => createPoller(load, url, intervalMs))
  const { snapshot, error, fetchedAt, now } = useSyncExternalStore(poller.subscribe, poller.getState)

  useInput((input, key) => {
    if (input === 'q' || key.escape) exit()
    if (input === 'r') void poller.refresh()
  })

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header snapshot={snapshot} url={url} />
      {error && (
        <Text color="red">
          ✗ {error}
          {snapshot ? ' (showing the last snapshot)' : ''}
        </Text>
      )}
      {snapshot ? <Body snapshot={snapshot} budget={budget} stale={error !== null} /> : !error && <Text dimColor>reading {url}/stats …</Text>}
      <Box marginTop={1}>
        <Text dimColor>
          q quit · r refresh now{fetchedAt === null ? '' : ` · updated ${duration(now - fetchedAt)} ago, every ${duration(intervalMs)}`}
        </Text>
      </Box>
    </Box>
  )
}

function Header({ snapshot, url }: { snapshot: Snapshot | null; url: string }) {
  return (
    <Text>
      <Text bold>zxrpc</Text>
      {snapshot ? (
        <>
          {' · '}
          {snapshot.service} {snapshot.version} · up {duration(Date.parse(snapshot.now) - Date.parse(snapshot.startedAt))} · <Dot ok={snapshot.health.redis} /> Redis <Dot ok={snapshot.health.postgres} /> Postgres
        </>
      ) : (
        <Text dimColor> · {url}</Text>
      )}
    </Text>
  )
}

const Dot = ({ ok }: { ok: boolean }) => <Text color={ok ? 'green' : 'red'}>●</Text>

function Body({ snapshot: s, budget, stale }: { snapshot: Snapshot; budget: number; stale: boolean }) {
  const problems = problemsOf(s, budget)
  const minute = windowOf(s.minutes.slice(-1), MINUTE_MS)
  const lastHour = s.hours.at(-1)
  const hour = lastHour ? windowOf([lastHour], HOUR_MS) : null
  const today = todayOf(s, budget)
  const perMinute = s.minutes.map((m) => windowOf([m], MINUTE_MS)?.calls ?? 0)

  return (
    <Box flexDirection="column">
      {problems.map((p) => (
        <Text key={p.message} color={p.severity === 'error' ? 'red' : 'yellow'}>
          {p.severity === 'error' ? '✗' : '⚠'} {p.message}
        </Text>
      ))}

      <Section title={minute ? `LAST MINUTE ${clock(minute.from)}` : 'LAST MINUTE'} stale={stale}>
        {minute ? (
          <>
            <Text>
              {num(minute.calls)} calls · peak {minute.peakInFlight} in flight
            </Text>
            <ChainTable chains={minute.chains} />
            <Statuses keyless={minute.status.keyless} billed={minute.status.billed} />
          </>
        ) : (
          <Text dimColor>no completed minute yet (the server started {duration(Date.parse(s.now) - Date.parse(s.startedAt))} ago)</Text>
        )}
      </Section>

      <Section title={`LAST ${perMinute.length} MINUTES · calls per minute`} stale={stale}>
        <Text>
          <Text color="cyan">{sparkline(perMinute)}</Text>
          {'  '}max {num(Math.max(0, ...perMinute))}/min
        </Text>
      </Section>

      <Section title={`TODAY (UTC) · since ${clock(today.since)}`} stale={stale}>
        <Meter label="upstream calls" used={today.upstreamCalls} limit={today.budget} />
        {today.free ? <Meter label="free calls" used={today.free.used} limit={today.free.limit} /> : <Text dimColor>free calls: unknown (Redis unreadable)</Text>}
      </Section>

      <Section title={hour && lastHour ? `LAST HOUR ${span(hour.from, hour.to)}` : 'LAST HOUR'} stale={stale}>
        {hour && lastHour ? <HourActivity hour={hour.calls} peak={hour.peakInFlight} bucket={lastHour} /> : <Text dimColor>no completed hour yet</Text>}
      </Section>

      <Section title={s.billing ? `BILLING · as of ${clock(s.billing.asOf)}` : 'BILLING'} stale={stale}>
        {s.billing ? (
          <>
            <Text>
              {num(s.billing.accounts)} accounts · {num(s.billing.keys.active)} keys ({num(s.billing.keys.revoked)} revoked) · {num(s.billing.payments.count)} payments → {num(s.billing.payments.credits)} credits
            </Text>
            <Text>
              unspent credits ≤ {num(s.billing.credits.balance)} in balances + {num(s.billing.credits.leased)} leased
            </Text>
          </>
        ) : (
          <Text dimColor>unknown (Postgres unreadable)</Text>
        )}
      </Section>
    </Box>
  )
}

function Section({ title, stale, children }: { title: string; stale: boolean; children: ReactNode }) {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={stale ? 'gray' : 'blue'}>
        {title}
      </Text>
      <Box flexDirection="column" paddingLeft={2}>
        {children}
      </Box>
    </Box>
  )
}

const COLUMNS = [
  ['chain', 18],
  ['calls', 9],
  ['keyless', 9],
  ['billed', 9],
  ['failed', 8],
  ['p50', 9],
  ['p95', 9],
] as const

function ChainTable({ chains }: { chains: ChainLoad[] }) {
  if (chains.length === 0) return <Text dimColor>no calls</Text>
  return (
    <Box flexDirection="column">
      <Box>
        {COLUMNS.map(([name, width]) => (
          <Box key={name} width={width}>
            <Text dimColor>{name}</Text>
          </Box>
        ))}
      </Box>
      {chains.map((c) => {
        const failed = c.failures['5xx'] + c.failures['429'] + c.failures.unreachable
        const cells = [c.chain, num(c.calls), num(c.keyless), num(c.billed), num(failed), latency(c.p50), latency(c.p95)]
        return (
          <Box key={c.chain}>
            {COLUMNS.map(([name, width], i) => (
              <Box key={name} width={width}>
                <Text color={name === 'failed' && failed > 0 ? 'red' : undefined}>{cells[i]}</Text>
              </Box>
            ))}
          </Box>
        )
      })}
    </Box>
  )
}

function Statuses({ keyless, billed }: { keyless: StatusClasses; billed: StatusClasses }) {
  return (
    <Box gap={4}>
      <RouteStatuses name="keyless" status={keyless} />
      <RouteStatuses name="billed" status={billed} />
    </Box>
  )
}

function RouteStatuses({ name, status: s }: { name: string; status: StatusClasses }) {
  return (
    <Text>
      {name} <Text color="green">{num(s['2xx'])}</Text> 2xx · <Text color={s['4xx'] ? 'yellow' : undefined}>{num(s['4xx'])}</Text> 4xx · <Text color={s['5xx'] ? 'red' : undefined}>{num(s['5xx'])}</Text> 5xx
    </Text>
  )
}

function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const share = used / Math.max(1, limit)
  return (
    <Box>
      <Box width={16}>
        <Text>{label}</Text>
      </Box>
      <Box width={22}>
        <Text>
          {num(used)} / {num(limit)}
        </Text>
      </Box>
      <Text color={share >= 0.9 ? 'red' : share >= 0.7 ? 'yellow' : 'green'}>{bar(used, limit)}</Text>
      <Text> {percent(used, limit)}</Text>
    </Box>
  )
}

function HourActivity({ hour, peak, bucket }: { hour: number; peak: number; bucket: Snapshot['hours'][number] }) {
  const a = activityOf([bucket])
  const registered = Object.entries(a.register)
    .map(([outcome, n]) => `${num(n)} ${outcome}`)
    .join(', ')
  return (
    <Box flexDirection="column">
      <Text>
        {num(hour)} calls · peak {peak} in flight · {num(a.scanUpstreamCalls)} scan calls upstream
      </Text>
      <Text>
        keys {registered || 'none registered'} · {num(a.revokes)} revoked · {num(a.balanceReads)} balance reads
      </Text>
      <Text>
        scans {num(a.scans.scanned)} ({num(a.scans.recent)} too soon, {num(a.scans.rationed)} rationed, {num(a.scans.chainFailed)} chain failures)
      </Text>
      <Text>
        credited {num(a.credited.payments)} payments → {num(a.credited.credits)} credits
      </Text>
      <Text>
        <Text color={a.outOfCredits ? 'yellow' : undefined}>402 {num(a.outOfCredits)}</Text> · <Text color={a.unavailable.redis + a.unavailable.billing ? 'red' : undefined}>503 {num(a.unavailable.redis + a.unavailable.billing)}</Text> · free limits {num(a.freeLimited.minute)} minute / {num(a.freeLimited.day)} day / {num(a.freeLimited.total)} total · <Text color={a.errors ? 'red' : undefined}>{num(a.errors)} errors</Text>
      </Text>
    </Box>
  )
}
