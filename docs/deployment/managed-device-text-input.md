# Managed devices: keeping typed and spoken text on the device

Llámenos does not support an OS feature just because it exists if it sends what a
volunteer writes off the device. Keyboards are one such feature, in two ways:

- **Third-party keyboards and input methods** see every keystroke. They can learn from
  it, sync it to a cloud account, and offer cloud voice typing.
- **System dictation** (the microphone key) can send audio to the platform vendor.

An app can block the first on iOS, and can only ask for it on Android. Neither platform
lets an app switch dictation off. If you manage the volunteers' devices, this page is how
you close the rest of the gap with a device-management (MDM) profile. If you do not
manage them, the iOS app shows each volunteer a one-time notice on first unlock saying
the same thing and what to do about it. The Android and desktop apps do not show that
notice yet (see the table below).

## What the app does today, and what is planned

| Platform | Third-party keyboards | System dictation |
|---|---|---|
| iOS | **Blocked** app-wide. The app refuses every keyboard extension and has no setting to turn that off. | Cannot be blocked by an app. One-time notice on first unlock. |
| Android | **Nothing yet: planned, not in the app today** ([#3217](https://github.com/Llamenos-Hotline/llamenos-platform/issues/3217)). The planned behaviour is a warning when the active input method is not on a short allowlist. It will never block, because an assistive input method is how some volunteers type. | **Nothing yet: planned, not in the app today** ([#3217](https://github.com/Llamenos-Hotline/llamenos-platform/issues/3217)). The planned behaviour is a one-time notice on first unlock. |
| Desktop | **Nothing yet: planned, not in the app today** ([#3217](https://github.com/Llamenos-Hotline/llamenos-platform/issues/3217)). The planned behaviour is spellcheck, autocomplete and autocorrect off on every field that can hold user content. | **Nothing yet: planned, not in the app today** ([#3217](https://github.com/Llamenos-Hotline/llamenos-platform/issues/3217)). OS dictation cannot be disabled by an app; the planned behaviour is a one-time notice. |

Today, an Android volunteer gets no warning from the app about a cloud keyboard or
dictation. On a device you manage, the input-method restriction below is the only
control that protects them; apply it now, and keep it after the in-app warning ships.

Voice Control, VoiceOver, Switch Control and Full Keyboard Access on iOS, and TalkBack and
Switch Access on Android, are not keyboards. None of this affects them.

### A cost to know about

Blocking keyboard extensions on iOS also blocks **third-party assistive (AAC) keyboards**.
If a volunteer depends on one, tell the operator. Do not look for a way to re-enable
extensions: that decision belongs to the operator, and the answer may be a different
accommodation.

## iOS: turn dictation off on supervised devices

Dictation is a restriction in the `com.apple.applicationaccess` payload. It applies to
**supervised** devices only.

```xml
<key>PayloadType</key>
<string>com.apple.applicationaccess</string>
<key>PayloadVersion</key>
<integer>1</integer>
<key>PayloadIdentifier</key>
<string>example.restrictions.dictation</string>
<key>PayloadUUID</key>
<string>REPLACE-WITH-A-NEW-UUID</string>

<!-- No dictation: the microphone key on the keyboard is removed. -->
<key>allowDictation</key>
<false/>
```

From iOS 26.4 Apple deprecates that key in favour of the declarative configuration
`com.apple.configuration.keyboard.settings`, whose `AllowDictation` setting does the same.
Check Apple's current schema for the OS versions you run; use whichever your MDM
vendor supports.

Apple has no MDM restriction that blocks third-party keyboards. The app does that itself.

## Android: restrict input methods on a managed device

On a fully managed or work-profile device, Android Enterprise lets an MDM restrict which
input methods may be enabled (`DevicePolicyManager.setPermittedInputMethods`; most MDMs
expose it as "permitted input methods" or "allowed keyboards"). Permit the system
keyboard that ships with the device, and any assistive input method a volunteer
depends on. Leave out keyboards with cloud sync or cloud voice typing.

Whether voice typing is available then depends on that keyboard; pick one whose voice
input runs on the device, or switch the voice input off in the keyboard's own managed
configuration if it offers one.

## Check it

1. On a managed device, open a note and look at the keyboard: no microphone key on iOS
   (supervised) after the profile installs.
2. On iOS, confirm a third-party keyboard you install from the App Store is not offered
   inside Llámenos, and is still available in other apps.
3. On Android, switch to a keyboard that is not permitted and confirm the system refuses.
