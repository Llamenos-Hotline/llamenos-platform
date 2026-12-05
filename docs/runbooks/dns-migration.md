# DNS Migration: moving to a new DNS provider

## Purpose

Migrate DNS for `api.example.org`, `updates.example.org`, and `releases.example.org` from your current DNS provider to a new one.

## Prerequisites

- An account with the new DNS provider, with DNS management enabled
- Access to the current DNS provider's dashboard
- Access to domain registrar (for NS record changes)
- The target VPS already provisioned and accessible

## Steps

### Phase 1: Preparation (1 day before cutover)

#### 1. Lower TTLs at the current provider

In the current provider's DNS dashboard, set TTL to 60 seconds for:
- `api.example.org` A record
- `updates.example.org` A record (if exists)
- `releases.example.org` A record (if exists)

#### 2. Document current records

```bash
dig +short api.example.org A
dig +short api.example.org AAAA
# Record all values for rollback
```

#### 3. Create records at the new provider

In the new provider's DNS management panel:

| Type | Name | Value | TTL |
|---|---|---|---|
| A | api | `<VPS_IPv4>` | 300 |
| A | updates | `<VPS_IPv4>` | 300 |
| A | releases | `<VPS_IPv4>` | 300 |
| AAAA | api | `<VPS_IPv6>` | 300 |
| AAAA | updates | `<VPS_IPv6>` | 300 |
| AAAA | releases | `<VPS_IPv6>` | 300 |

Records must be DNS-only (not proxied): the Android client pins the Let's Encrypt chain.

### Phase 2: Cutover

#### 4. Update NS records at registrar

Change nameservers to the new provider's nameservers, as listed in its control panel.

#### 5. Verify propagation

```bash
# Check from multiple resolvers
for ns in 8.8.8.8 1.1.1.1 9.9.9.9; do
  echo "=== $ns ==="
  dig @$ns +short api.example.org A
  dig @$ns +short updates.example.org A
  dig @$ns +short releases.example.org A
done

# Full trace
dig +trace api.example.org
```

#### 6. Run Ansible preflight DNS validation

```bash
./deploy/scripts/deploy-official.sh --tags preflight
```

Expected: all DNS assertions pass.

### Phase 3: Stabilization

#### 7. Raise TTLs

After 24h of stable operation, update TTLs to 3600 at the new provider.

#### 8. Retire the old host

If the cutover also moved the service to a new VPS, after 48h monitoring:
- Verify no traffic reaches the old server
- Decommission the old VPS
- Remove it from any remaining configuration

## Rollback

If issues arise during cutover:

1. Revert NS records at registrar to the previous provider's nameservers
2. The previous provider's records are still present (not deleted) — traffic resumes within TTL
3. Investigate and retry migration

## Verification

```bash
# All three names resolve to the target VPS IP
curl -s https://api.example.org/api/health/ready
curl -s https://updates.example.org/health
curl -s https://releases.example.org/desktop/latest.json | jq .version
```
