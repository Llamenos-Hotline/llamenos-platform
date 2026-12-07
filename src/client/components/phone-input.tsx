import * as React from 'react'
import { useState, forwardRef } from 'react'
import { useTranslation } from 'react-i18next'
import PhoneInputPrimitive, {
  getCountryCallingCode,
  type Country,
  type Value,
} from 'react-phone-number-input'
import { parseIncompletePhoneNumber } from 'libphonenumber-js/min'
import flags from 'react-phone-number-input/flags'
import { CheckIcon, ChevronsUpDown, Globe } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { cn } from '@/lib/utils'
import { isDialablePhone } from '@protocol/schemas/common'
import { useConfig } from '@/lib/config'

const E164_REGEX = /^\+\d{7,15}$/

type ValidationState = 'empty' | 'partial' | 'valid' | 'invalid'

function getValidationState(value: string, dialable: boolean): ValidationState {
  if (!value || value === '+') return 'empty'
  if (dialable ? isDialablePhone(value) : isValidE164(value)) return 'valid'
  // Still typing — don't show error for short partial numbers
  const digits = value.replace(/\D/g, '')
  if (digits.length < 7) return 'partial'
  return 'invalid'
}

/** Digits with no leading `+`: a national-format number, which only a country can turn into a phone number. */
function isNationalFormat(text: string): boolean {
  // Keeps the digits, and a `+` only where it leads — the library's own reading of the text.
  const characters = parseIncompletePhoneNumber(text)
  return characters !== '' && !characters.startsWith('+')
}

// --- Static sub-components ---

type InputComponentProps = React.ComponentProps<'input'> & {
  /** Whether the field can read this text. Refused text never reaches the library. */
  accepts: (text: string) => boolean
}

const InputComponent = forwardRef<HTMLInputElement, InputComponentProps>(
  ({ className, accepts, onChange, ...props }, ref) => (
    <Input
      ref={ref}
      className={cn('rounded-s-none rounded-e-lg', className)}
      onChange={(event) => { if (accepts(event.target.value)) onChange?.(event) }}
      {...props}
    />
  ),
)
InputComponent.displayName = 'PhoneInputField'

function FlagComponent({ country, countryName }: { country: string; countryName: string }) {
  const Flag = flags[country as keyof typeof flags]
  return (
    <span className="flex h-4 w-6 overflow-hidden rounded-sm bg-foreground/20 [&_svg]:size-full">
      {Flag ? <Flag title={countryName} /> : <span className="size-full" />}
    </span>
  )
}

type CountryEntry = { label: string; value: Country | undefined }

interface CountrySelectProps {
  disabled?: boolean
  /** Undefined while no country is selected: none is configured, picked or named by what was typed. */
  value?: Country
  options: CountryEntry[]
  onChange: (country: Country) => void
}

function CountrySelect({ disabled, value: selectedCountry, options, onChange }: CountrySelectProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const { t } = useTranslation()

  return (
    <Popover open={open} modal onOpenChange={(o) => { setOpen(o); if (o) setSearch('') }}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="flex gap-1 rounded-e-none rounded-s-lg border-r-0 px-3 focus:z-10"
          disabled={disabled}
        >
          {selectedCountry ? (
            <>
              <FlagComponent country={selectedCountry} countryName={selectedCountry} />
              <span className="text-sm tabular-nums" data-testid="phone-calling-code">+{getCountryCallingCode(selectedCountry)}</span>
            </>
          ) : (
            <Globe className="size-4" aria-hidden />
          )}
          <ChevronsUpDown className={cn('-mr-2 size-4 opacity-50', disabled ? 'hidden' : 'opacity-100')} />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[300px] p-0" align="start">
        <Command>
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder={t('phone.searchCountry', 'Search country...')}
          />
          <CommandList className="max-h-[300px]">
            <CommandEmpty>{t('phone.noCountry', 'No country found.')}</CommandEmpty>
            <CommandGroup>
              {options
                .filter((o): o is { label: string; value: Country } => !!o.value)
                .map(({ value, label }) => (
                <CommandItem
                  key={value}
                  className="gap-2"
                  onSelect={() => {
                    onChange(value)
                    setOpen(false)
                  }}
                >
                  <FlagComponent country={value} countryName={label} />
                  <span className="flex-1 text-sm">{label}</span>
                  <span className="text-sm text-foreground/50">
                    +{getCountryCallingCode(value)}
                  </span>
                  <CheckIcon
                    className={cn('ml-auto size-4', value === selectedCountry ? 'opacity-100' : 'opacity-0')}
                  />
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

// --- Main component ---

interface PhoneInputProps {
  value: string
  onChange: (value: string) => void
  id?: string
  placeholder?: string
  required?: boolean
  className?: string
  /** `data-testid` for the underlying text input. */
  testId?: string
  /**
   * What the field calls a valid number. Left off, any E.164-shaped number is
   * valid — a ban list must accept the spoofed and unroutable numbers it exists
   * to block. On, the field only calls a number valid when `isDialablePhone`
   * accepts it (#2192): opt in where the number will be RUNG — an invite, a
   * user's profile.
   *
   * It decides validation only. How typed text is READ never depends on it:
   * every field reads national-format input in the deployment's default country
   * (`GET /api/config`), because a ban entered as `(212) 555-0133` must ban the
   * `+12125550133` the caller will ring from, not `+2125550133` (#3563).
   *
   * With no country to read it in (the deployment configures none and the admin
   * has picked none), national-format input is refused and the field says so:
   * it takes a number that starts with `+`, or a country from the selector.
   */
  dialable?: boolean
}

export function PhoneInput({
  value,
  onChange,
  id,
  placeholder,
  required,
  className,
  testId,
  dialable = false,
}: PhoneInputProps) {
  const { t } = useTranslation()
  // The deployment's configured country, never a constant: a guessed country
  // turns another country's national number into a valid but wrong one.
  const { defaultPhoneCountry } = useConfig()
  const [touched, setTouched] = useState(false)
  // The country the selector shows. The library reports it when it differs from
  // `defaultCountry` at mount, and on every change after — including the one it
  // makes itself when `defaultCountry` arrives late (`GET /api/config` still in
  // flight at mount). It leaves a user's pick or an entered number alone.
  const [country, setCountry] = useState<Country | undefined>(defaultPhoneCountry)
  const [refusedNational, setRefusedNational] = useState(false)

  // With no country selected the library would prefix `+` to national digits and
  // read them as another country's number: `(555) 555-0133` as Brazil's (#2192).
  function accepts(text: string): boolean {
    const refused = !country && isNationalFormat(text)
    setRefusedNational(refused)
    return !refused
  }
  const needsCountryCode = !country && refusedNational

  // Validation: don't show "invalid" for partial numbers (still typing)
  const validationState = getValidationState(value, dialable)
  const showValid = !needsCountryCode && touched && validationState === 'valid'
  const showInvalid = !needsCountryCode && touched && validationState === 'invalid'

  return (
    <div
      className={cn('space-y-1', className)}
      onBlur={() => setTouched(true)}
    >
      <PhoneInputPrimitive
        className="flex"
        // `international` is left unset, not `false`: an explicit `false` makes the library refuse a typed `+`.
        defaultCountry={defaultPhoneCountry}
        value={(value || undefined) as Value | undefined}
        onChange={(val?: Value) => onChange(val || '')}
        onCountryChange={(next?: Country) => { setCountry(next); setRefusedNational(false) }}
        numberInputProps={{ accepts }}
        flagComponent={FlagComponent}
        countrySelectComponent={CountrySelect}
        inputComponent={InputComponent}
        smartCaret={false}
        id={id}
        data-testid={testId}
        required={required}
        placeholder={placeholder}
      />
      {showValid && (
        <p className="text-xs text-green-600 dark:text-green-400">{t('phone.valid')}</p>
      )}
      {showInvalid && (
        <p role="alert" className="text-xs text-destructive">{t('phone.invalid')}</p>
      )}
      {needsCountryCode && (
        <p role="alert" className="text-xs text-destructive">{t('phone.countryCodeRequired')}</p>
      )}
      {!needsCountryCode && !touched && !value && (
        <p className="text-xs text-muted-foreground">
          {t(country ? 'phone.hint' : 'phone.countryCodeRequired')}
        </p>
      )}
    </div>
  )
}

/**
 * Whether `phone` has the E.164 shape: `+`, then 7–15 digits. Shape only — it
 * does not say a carrier can route the number. Callers that ring the number (an
 * invite, a user's profile) use `isDialablePhone`; a ban list uses this, because
 * the spoofed and malformed caller IDs it exists to block are not dialable.
 */
export function isValidE164(phone: string): boolean {
  return E164_REGEX.test(phone)
}
