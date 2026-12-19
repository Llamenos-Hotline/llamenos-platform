# Self-hosted macOS runner availability alerts

The runner watchdog detects a total loss of iOS runner availability. Once per
minute it reads the repository's self-hosted runners through GitHub's API and
checks an explicit set of expected runner names carrying the configured iOS
label. The shipped expected set contains exactly the four current live runners.
Retired runner registrations are outside that set: they do not add capacity,
delay an alert, or appear in alert text.

An `online` runner restores availability whether it is idle or `busy`. Normal
job completion therefore does not page. When every expected runner is offline,
missing, or missing the iOS label, the watchdog starts one persistent failure
timer. An API error, malformed response, duplicate expected registration, or
unknown runner status follows the same fail-closed path: availability remains
unproven and the timer is not reset. Only a successful read showing an expected
online runner with the label clears it.

If unavailable or unreadable state lasts **more than 10 minutes**, the watchdog
opens one `[runner-watchdog] iOS runner availability` tracking issue. If that
issue already exists, it comments on it instead of creating another. Repeated
checks do not create further alerts while the incident is active. A confirmed
online runner closes the issue with a recovery comment. An unreadable check
never resolves an incident.

Alert bodies contain counts and generic guidance, not runner or host names.

## Install and configure

Installation is an operator action on the machine that runs the fleet watchdog:

```sh
ln -sf "$PWD/orchestrator/bin/llamenos-runner-watchdog" \
  ~/.local/bin/llamenos-runner-watchdog
cp orchestrator/systemd/llamenos-runner-watchdog.{service,timer} \
  ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now llamenos-runner-watchdog.timer
```

The service reads `~/.llamenos-fleet/env`. The GitHub credential needs
permission to read repository self-hosted runners. The default issue receiver
also needs permission to list, create, comment on, and close issues. A `403`
runner API response is unreadable state, not an empty runner pool.

Generic configuration example:

```sh
export WATCHDOG_RUNNER_NAMES='<runner-name-1> <runner-name-2>'
export WATCHDOG_RUNNER_LABEL='ios-e2e'
export WATCHDOG_RUNNER_OFFLINE_MINUTES='10'
export WATCHDOG_RUNNER_ALERT_RECEIVER='issue'
export WATCHDOG_RUNNER_ALERT_ISSUE_LABEL='ci'
```

`WATCHDOG_RUNNER_NAMES` accepts whitespace- or comma-separated exact runner
names. Set it to every live runner that must be monitored; remove retired names
when capacity is retired. `WATCHDOG_RUNNER_LABEL` defaults to `ios-e2e`, and
`WATCHDOG_RUNNER_OFFLINE_MINUTES` defaults to `10`.

`WATCHDOG_RUNNER_GH_REPO` can select an `<owner>/<repo>`; otherwise the
watchdog derives it from the checkout's `origin`. State lives in
`~/.llamenos-fleet/watchdog/runner-availability.json`. Operators with a separate
watchdog state directory can set `FLEET_WATCHDOG_DIR` or
`WATCHDOG_RUNNER_STATE_DIR`.

To use another alert receiver, set `WATCHDOG_RUNNER_ALERT_RECEIVER` to an
executable path instead of `issue`. The watchdog runs it directly, without a
shell, and writes one JSON `alert` or `resolve` message to standard input. The
message includes the generic body and observation. The command must exit zero
to acknowledge delivery. Delivery failures are retried on later checks without
resetting the failure timer.

Check the schedule and recent decisions with:

```sh
systemctl --user status llamenos-runner-watchdog.timer
journalctl --user -u llamenos-runner-watchdog.service --since '-1h'
```

## Recover runners after a reboot

A reboot can require two separate human actions before any runner service can
accept work:

1. **Unlock FileVault at the pre-boot console.** A FileVault-enabled Mac may
   remain at the disk-unlock screen before macOS starts, so SSH and runner
   services are unavailable. Unlock the disk from the local or remote-console
   path provided by the host. Do not disable disk encryption to make CI restart.
2. **Log in to the runner account's graphical session.** The runner
   LaunchAgents and simulator access used by these jobs require the intended
   user login context. Complete the manual login after macOS starts. Do not
   enable automatic login or weaken the host's login policy as an alert fix.

After the console steps, verify the runner services and let the next watchdog
check confirm recovery:

```sh
bash scripts/ci/mac-ci-work-volume.sh runner-health
bash scripts/ci/mac-ci-work-volume.sh runner-start
bash scripts/ci/mac-ci-work-volume.sh runner-health
```

Start only missing runner processes, and do not interrupt a runner with a job
in flight. GitHub's runner list must show at least one expected runner `online`;
`busy` is healthy. The watchdog then resolves the tracking issue automatically.
If the API remains unreadable, repair the credential or API path instead of
treating the alert as recovered.

For disk-related failures after the runners return, use
[Self-hosted macOS iOS runners: provisioning and disk operations](mac-ci-runner-disk.md).
