import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SectionBanner, SectionBody, SectionDescription, SectionField, SectionToggleField } from '@/components/admin-shell/section-layout'
import { NoActiveHubNotice } from '@/components/no-active-hub-notice'
import { useAuth } from '@/lib/auth'
import { useToast } from '@/lib/toast'
import { useActiveHubId } from '@/lib/hub-owned'
import { SIMULATION_STATUS_QUERY_KEY } from '@/lib/use-simulation-available'
import {
  ApiError,
  getSimulatedTelephonyStatus,
  setSimulatedTelephony,
  simulateIncomingCall,
  simulateCallerHangup,
  simulateVoicemail,
  simulateIncomingMessage,
} from '@/lib/api'
import { messagingChannelTypeSchema, type MessagingChannelType } from '@protocol/schemas'

/** Brand names, not translatable copy. */
const CHANNEL_LABELS: Record<MessagingChannelType, string> = {
  sms: 'SMS',
  whatsapp: 'WhatsApp',
  signal: 'Signal',
  rcs: 'RCS',
  telegram: 'Telegram',
}

interface ActionResult {
  id: number
  kind: string
  ok: boolean
  text: string
  /** The call or conversation the action produced, for whoever drives the next step. */
  ref?: string
}

/** The `error` code a simulation route answered with, when it sent one. */
function errorCode(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null
  try {
    const parsed: unknown = JSON.parse(err.body)
    if (parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string') return parsed.error
  } catch { /* not JSON */ }
  return null
}

/**
 * Every `error` code the simulation routes answer with that has operator-facing text. Each
 * code maps to a literal `t('testTools.errors.<code>')` call in `describeFailure` so the i18n
 * validators can see (and check in every locale) every key this section can render.
 */
type SimulationErrorCode =
  | 'banned'
  | 'mock-not-enabled'
  | 'no-volunteers'
  | 'ringing-failed'
  | 'call-not-found'
  | 'not-a-simulated-call'
  | 'unknown-hub'

export function TestToolsSection() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const { hasPermission } = useAuth()
  const hubId = useActiveHubId()
  const queryClient = useQueryClient()

  const canTelephony = hasPermission('settings:manage-telephony')
  const canMessaging = hasPermission('settings:manage-messaging')

  const statusQuery = useQuery({
    queryKey: [SIMULATION_STATUS_QUERY_KEY, hubId],
    queryFn: getSimulatedTelephonyStatus,
    enabled: hubId !== null && canTelephony,
  })

  const [busy, setBusy] = useState<string | null>(null)
  const [results, setResults] = useState<ActionResult[]>([])
  const [callerNumber, setCallerNumber] = useState('')
  const [activeCallId, setActiveCallId] = useState<string | null>(null)
  const [channel, setChannel] = useState<MessagingChannelType>('sms')
  const [senderNumber, setSenderNumber] = useState('')
  const [messageBody, setMessageBody] = useState(() => t('testTools.messages.defaultBody'))

  if (!hubId) return <NoActiveHubNotice />
  if (statusQuery.isLoading) return <div className="text-muted-foreground">{t('common.loading')}</div>
  if (statusQuery.isError) return <div className="text-muted-foreground">{t('common.error')}</div>
  if (!statusQuery.data?.available) {
    return (
      <SectionBody>
        <SectionBanner tone="warn" data-testid="test-tools-unavailable">{t('testTools.unavailable')}</SectionBanner>
      </SectionBody>
    )
  }
  const mockEnabled = statusQuery.data.enabled

  function record(kind: string, ok: boolean, text: string, ref?: string) {
    setResults((prev) => [{ id: (prev[0]?.id ?? 0) + 1, kind, ok, text, ref }, ...prev].slice(0, 20))
  }

  function describeFailure(err: unknown): string {
    // Any code outside SimulationErrorCode (or none) gets the generic message — never the raw code.
    const code = errorCode(err) as SimulationErrorCode | null
    switch (code) {
      case 'banned': return t('testTools.errors.banned')
      case 'mock-not-enabled': return t('testTools.errors.mock-not-enabled')
      case 'no-volunteers': return t('testTools.errors.no-volunteers')
      case 'ringing-failed': return t('testTools.errors.ringing-failed')
      case 'call-not-found': return t('testTools.errors.call-not-found')
      case 'not-a-simulated-call': return t('testTools.errors.not-a-simulated-call')
      case 'unknown-hub': return t('testTools.errors.unknown-hub')
      default: return t('testTools.errors.generic')
    }
  }

  async function run(action: string, work: () => Promise<void>) {
    setBusy(action)
    try {
      await work()
    } catch (err) {
      record(action, false, describeFailure(err))
      toast(describeFailure(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const toggleProvider = (enabled: boolean) => run('provider', async () => {
    const next = await setSimulatedTelephony({ enabled })
    queryClient.setQueryData([SIMULATION_STATUS_QUERY_KEY, hubId], next)
    if (!next.enabled) setActiveCallId(null)
    record('provider', true, t(next.enabled ? 'testTools.results.providerOn' : 'testTools.results.providerOff'))
  })

  const simulateCall = () => run('call', async () => {
    const res = await simulateIncomingCall(callerNumber.trim() ? { callerNumber: callerNumber.trim() } : {})
    setActiveCallId(res.callId)
    record('call', true, t('testTools.results.ringing', { count: res.volunteersNotified, number: res.callerNumber, callId: res.callId }), res.callId)
  })

  const callerHangsUp = () => run('hangup', async () => {
    if (!activeCallId) return
    const res = await simulateCallerHangup({ callId: activeCallId })
    setActiveCallId(null)
    record('hangup', true, t('testTools.results.hungUp', { callId: res.callId }), res.callId)
  })

  const leaveVoicemail = () => run('voicemail', async () => {
    if (!activeCallId) return
    const res = await simulateVoicemail({ callId: activeCallId, recordingSid: `mock-rec-${crypto.randomUUID()}` })
    setActiveCallId(null)
    record('voicemail', true, t(res.recordingDeletion === 'deleted' ? 'testTools.results.voicemail' : 'testTools.results.voicemailKept', { callId: res.callId }), res.callId)
  })

  const sendMessage = () => run('message', async () => {
    const res = await simulateIncomingMessage({
      channel,
      body: messageBody,
      ...(senderNumber.trim() ? { senderNumber: senderNumber.trim() } : {}),
    })
    record('message', true, t(res.isNew ? 'testTools.results.messageNew' : 'testTools.results.messageExisting', {
      conversationId: res.conversationId,
      channel: CHANNEL_LABELS[res.channel],
      number: res.senderNumber,
    }), res.conversationId)
  })

  return (
    <SectionBody data-testid="test-tools-section">
      <SectionDescription>{t('testTools.description')}</SectionDescription>
      <SectionBanner tone="warn">{t('testTools.audioNote')}</SectionBanner>

      {canTelephony && (
        <div className="space-y-5" data-testid="test-tools-calls">
          <h2 className="text-base font-semibold">{t('testTools.calls.title')}</h2>
          <SectionToggleField label={t('testTools.calls.providerLabel')} htmlFor="test-tools-provider" help={t('testTools.calls.providerHelp')}>
            <Switch
              id="test-tools-provider"
              data-testid="test-tools-provider-switch"
              checked={mockEnabled}
              disabled={busy !== null}
              onCheckedChange={toggleProvider}
            />
          </SectionToggleField>
          <SectionField label={t('testTools.calls.callerNumber')} htmlFor="test-tools-caller-number" help={t('testTools.calls.callerNumberHelp')}>
            <Input
              id="test-tools-caller-number"
              data-testid="test-tools-caller-number"
              inputMode="tel"
              placeholder="+15555550142"
              value={callerNumber}
              onChange={(e) => setCallerNumber(e.target.value)}
            />
          </SectionField>
          <div className="flex flex-wrap gap-3">
            <Button data-testid="test-tools-simulate-call" disabled={!mockEnabled || busy !== null} onClick={simulateCall}>
              {t('testTools.calls.simulateCall')}
            </Button>
            <Button variant="outline" data-testid="test-tools-caller-hangup" disabled={!activeCallId || busy !== null} onClick={callerHangsUp}>
              {t('testTools.calls.callerHangsUp')}
            </Button>
            <Button variant="outline" data-testid="test-tools-voicemail" disabled={!activeCallId || busy !== null} onClick={leaveVoicemail}>
              {t('testTools.calls.leaveVoicemail')}
            </Button>
          </div>
        </div>
      )}

      {canMessaging && (
        <div className="space-y-5" data-testid="test-tools-messages">
          <h2 className="text-base font-semibold">{t('testTools.messages.title')}</h2>
          <SectionField label={t('testTools.messages.channel')} htmlFor="test-tools-message-channel">
            <Select value={channel} onValueChange={(v) => setChannel(messagingChannelTypeSchema.parse(v))}>
              <SelectTrigger id="test-tools-message-channel" data-testid="test-tools-message-channel"><SelectValue /></SelectTrigger>
              <SelectContent>
                {messagingChannelTypeSchema.options.map((c) => (
                  <SelectItem key={c} value={c} data-testid={`test-tools-message-channel-${c}`}>{CHANNEL_LABELS[c]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SectionField>
          <SectionField label={t('testTools.messages.senderNumber')} htmlFor="test-tools-message-sender" help={t('testTools.messages.senderNumberHelp')}>
            <Input
              id="test-tools-message-sender"
              data-testid="test-tools-message-sender"
              inputMode="tel"
              placeholder="+15555550142"
              value={senderNumber}
              onChange={(e) => setSenderNumber(e.target.value)}
            />
          </SectionField>
          <SectionField label={t('testTools.messages.body')} htmlFor="test-tools-message-body">
            <Input
              id="test-tools-message-body"
              data-testid="test-tools-message-body"
              value={messageBody}
              maxLength={2000}
              onChange={(e) => setMessageBody(e.target.value)}
            />
          </SectionField>
          <Button data-testid="test-tools-send-message" disabled={busy !== null || messageBody.trim() === ''} onClick={sendMessage}>
            {t('testTools.messages.send')}
          </Button>
        </div>
      )}

      <div className="space-y-2" data-testid="test-tools-results">
        <h2 className="text-base font-semibold">{t('testTools.results.title')}</h2>
        {results.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="test-tools-results-empty">{t('testTools.results.empty')}</p>
        ) : (
          <ul className="space-y-1.5">
            {results.map((r) => (
              <li
                key={r.id}
                data-testid="test-tools-result"
                data-kind={r.kind}
                data-ok={r.ok}
                data-ref={r.ref}
                className={r.ok ? 'text-sm' : 'text-sm text-destructive'}
              >
                {r.text}
              </li>
            ))}
          </ul>
        )}
      </div>
    </SectionBody>
  )
}
