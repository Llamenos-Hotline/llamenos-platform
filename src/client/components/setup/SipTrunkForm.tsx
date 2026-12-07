import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '@/lib/toast'
import { useProvisionSipTrunk, useSipTrunkStatus } from '@/lib/queries/provider-setup'
import type { SipTrunkAuthentication, SipTrunkCarrierState } from '@protocol/schemas/provider-setup'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Loader2, Plus, X } from 'lucide-react'

interface Props {
  /**
   * The server answers "no trunk" for a hub that has not saved the provider, so
   * nothing is read, and nothing offered for provisioning, until it is saved.
   */
  providerSaved: boolean
}

const CARRIER_STATE_LABEL: Record<SipTrunkCarrierState, string> = {
  reachable: 'sipTrunk.carrierReachable',
  unreachable: 'sipTrunk.carrierUnreachable',
  unknown: 'sipTrunk.carrierUnknown',
}

const CARRIER_STATE_STYLE: Record<SipTrunkCarrierState, string> = {
  reachable: 'bg-green-500/10 text-green-700 dark:text-green-400 border-green-500/20',
  unreachable: 'bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/20',
  unknown: 'bg-muted text-muted-foreground border-border',
}

/**
 * Point a self-hosted Asterisk at the operator's carrier (#1330): the carrier's SIP
 * host, how the PBX authenticates with it, and the addresses it sends calls from.
 * The carrier password is write-only — it is cleared once the PBX has it and no
 * response ever carries it back.
 */
export function SipTrunkForm({ providerSaved }: Props) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const status = useSipTrunkStatus(providerSaved)
  const provision = useProvisionSipTrunk()

  const [host, setHost] = useState('')
  const [authentication, setAuthentication] = useState<SipTrunkAuthentication>('ip')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [inbound, setInbound] = useState<string[]>([])

  const registration = authentication === 'registration'
  const complete = host.trim() !== '' && (!registration || (username.trim() !== '' && password !== ''))

  function updateInbound(index: number, value: string) {
    setInbound(current => current.map((entry, i) => (i === index ? value : entry)))
  }

  async function handleProvision() {
    const inboundMatch = inbound.map(entry => entry.trim()).filter(Boolean)
    try {
      await provision.mutateAsync({
        provider: 'asterisk',
        domain: host.trim(),
        ...(registration && { username: username.trim(), password }),
        ...(inboundMatch.length > 0 && { inboundMatch }),
      })
      setPassword('')
      toast(t('sipTrunk.provisioned'), 'success')
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const held = status.data?.provisioned ? status.data : undefined

  return (
    <div className="space-y-3 rounded-lg border border-border p-4" data-testid="sip-trunk-section">
      <h4 className="text-sm font-medium">{t('sipTrunk.title')}</h4>

      {providerSaved ? (
        <div
          className="flex flex-wrap items-center gap-2 text-xs"
          data-testid="sip-trunk-status"
          data-provisioned={held ? 'true' : 'false'}
          data-carrier={held?.carrier ?? ''}
          data-authentication={held?.authentication ?? ''}
        >
          {status.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : held ? (
            <>
              {held.carrier && (
                <Badge variant="outline" className={CARRIER_STATE_STYLE[held.carrier]} data-testid="sip-trunk-carrier">
                  {t(CARRIER_STATE_LABEL[held.carrier])}
                </Badge>
              )}
              <span className="text-muted-foreground" data-testid="sip-trunk-held-host">{held.domain}</span>
              <span className="text-muted-foreground">
                {held.authentication === 'registration'
                  ? `${t('sipTrunk.authRegistration')} (${held.username})`
                  : t('sipTrunk.authIp')}
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">{status.isError ? status.error.message : t('sipTrunk.statusNone')}</span>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="sip-trunk-save-first">{t('sipTrunk.saveFirst')}</p>
      )}

      <div className="space-y-1">
        <Label htmlFor="sip-trunk-host">{t('sipTrunk.host')}</Label>
        <p className="text-xs text-muted-foreground">{t('sipTrunk.hostHelp')}</p>
        <Input
          id="sip-trunk-host"
          value={host}
          onChange={e => setHost(e.target.value)}
          placeholder="sip.carrier.example:5060"
          autoComplete="off"
          data-testid="sip-trunk-host"
        />
      </div>

      <div className="space-y-2">
        <Label>{t('sipTrunk.authentication')}</Label>
        <RadioGroup
          value={authentication}
          onValueChange={value => setAuthentication(value as SipTrunkAuthentication)}
          className="grid-cols-1 gap-2 sm:grid-cols-2"
        >
          <Label className="flex items-center gap-2 font-normal">
            <RadioGroupItem value="ip" data-testid="sip-trunk-auth-ip" />
            {t('sipTrunk.authIp')}
          </Label>
          <Label className="flex items-center gap-2 font-normal">
            <RadioGroupItem value="registration" data-testid="sip-trunk-auth-registration" />
            {t('sipTrunk.authRegistration')}
          </Label>
        </RadioGroup>
      </div>

      {registration && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="sip-trunk-username">{t('sipTrunk.username')}</Label>
              <Input
                id="sip-trunk-username"
                value={username}
                onChange={e => setUsername(e.target.value)}
                autoComplete="off"
                data-testid="sip-trunk-username"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sip-trunk-password">{t('sipTrunk.password')}</Label>
              <Input
                id="sip-trunk-password"
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                autoComplete="new-password"
                data-testid="sip-trunk-password"
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t('sipTrunk.passwordHelp')}</p>
        </div>
      )}

      <div className="space-y-2">
        <Label>{t('sipTrunk.inbound')}</Label>
        <p className="text-xs text-muted-foreground">{t('sipTrunk.inboundHelp')}</p>
        {inbound.map((entry, index) => (
          <div key={index} className="flex gap-2">
            <Input
              value={entry}
              onChange={e => updateInbound(index, e.target.value)}
              placeholder="203.0.113.0/24"
              autoComplete="off"
              aria-label={t('sipTrunk.inbound')}
              data-testid={`sip-trunk-inbound-${index}`}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t('sipTrunk.removeInbound')}
              onClick={() => setInbound(current => current.filter((_, i) => i !== index))}
              data-testid={`sip-trunk-remove-inbound-${index}`}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setInbound(current => [...current, ''])}
          data-testid="sip-trunk-add-inbound"
        >
          <Plus className="h-3.5 w-3.5" />
          {t('sipTrunk.addInbound')}
        </Button>
      </div>

      <Button
        type="button"
        size="sm"
        onClick={handleProvision}
        disabled={!providerSaved || !complete || provision.isPending}
        data-testid="sip-trunk-provision"
      >
        {provision.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {t('sipTrunk.provision')}
      </Button>
    </div>
  )
}
