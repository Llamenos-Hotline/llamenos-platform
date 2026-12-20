/**
 * config.ts — what the docs sweep covers, and which code areas each doc describes.
 *
 * Read by `inventory.ts`. Every glob is a Bun.Glob pattern matched against a
 * repo-relative POSIX path. Edit this file, not the script, when docs move or a
 * new code area grows docs.
 *
 * - AREAS are the sweep's unit of work and its weekly deep-dive rotation, in
 *   rotation order. A doc belongs to the FIRST area whose `include` matches it
 *   (so `deploy` claims the site's deploy pages before `site` sees them).
 * - EXCLUDE is the historical record: cited by the sweep, never rewritten.
 *   Every other tracked Markdown file that no area claims is reported as
 *   `unmapped`, so a new doc location cannot fall through silently.
 * - DRIFT_MAP pairs a code area with the docs that describe it. A code change
 *   since the last sweep with no change to any mapped doc is a drift candidate.
 */

export interface AreaConfig {
  id: string
  title: string
  /** Model tier for this area's researcher subagent. */
  researcherModel: 'sonnet' | 'opus'
  include: readonly string[]
}

export interface DriftEntry {
  id: string
  /** Code globs. Markdown files never count as code changes. */
  code: readonly string[]
  docs: readonly string[]
}

export interface SiteCollection {
  /** URL prefix the collection is served under, with leading and trailing slash. */
  urlPrefix: string
  /** Directory under `site/src/content`. */
  collection: string
  /** True when content lives under `<collection>/<locale>/`. */
  localized: boolean
}

export interface SweepConfig {
  areas: readonly AreaConfig[]
  exclude: readonly string[]
  /** Docs that are not Markdown but are still user-facing reference. */
  extraDocs: readonly string[]
  drift: readonly DriftEntry[]
  site: {
    contentRoot: string
    pagesRoot: string
    publicRoot: string
    defaultLocale: string
    /** Collections whose pages are translated, compared against the default locale. */
    translatedCollections: readonly string[]
    /** Most specific prefix first. */
    collections: readonly SiteCollection[]
  }
  /** Files scanned for Hono mounts (`.route('…')`) and handlers (`.get('…')`, `path: '…'`). */
  routeSources: readonly string[]
  /** URL prefix stripped from a documented route before it is matched. */
  apiPrefix: string
  /** Links to this repository's own GitHub tree, checked as repo paths. */
  repoUrlPattern: RegExp
  /** Env-var-shaped names that are the OS's or a tool's, never the repo's. */
  ambientEnv: readonly string[]
  /** Days of history the first sweep covers when no state file exists. */
  defaultSinceDays: number
}

export const CONFIG: SweepConfig = {
  areas: [
    {
      id: 'deploy',
      title: 'Deployment docs',
      researcherModel: 'sonnet',
      include: [
        'docs/deploy/**',
        'docs/deployment/**',
        'deploy/**/*.md',
        'site/src/content/docs/en/deploy/**',
        'docs/runbooks/deploy-*.md',
      ],
    },
    {
      id: 'site',
      title: 'Site docs and guides (English source)',
      researcherModel: 'sonnet',
      include: [
        'site/src/content/docs/en/**',
        'site/src/content/guides/en/**',
        'site/src/content/pages/en/**',
        'site/src/content/slides/**',
      ],
    },
    {
      id: 'operations',
      title: 'Operator handbook, quickstart, development setup, runbooks, DR',
      researcherModel: 'sonnet',
      include: [
        'README.md',
        'DEVELOPMENT.md',
        'CONTRIBUTING.md',
        'docs/OPERATOR_HANDBOOK.md',
        'docs/operator-handbook-cms.md',
        'docs/QUICKSTART.md',
        'docs/QUICK_REFERENCE.md',
        'docs/DEVELOPMENT_SETUP.md',
        'docs/DOCUMENTATION_GUIDE.md',
        'docs/RUNBOOK.md',
        'docs/DR_SCENARIOS.md',
        'docs/RELAY_OPERATIONS.md',
        'docs/CAPACITY_PLANNING.md',
        'docs/TEMPLATE_AUTHORING.md',
        'docs/DESKTOP_BUILD.md',
        'docs/REPRODUCIBLE_BUILDS.md',
        'docs/UPDATER_KEY_PROVENANCE.md',
        'docs/HUMAN_INSTRUCTIONS.md',
        'docs/INTERNAL_TESTING.md',
        'docs/KNOWN_FLAKES.md',
        'docs/runbooks/**',
        'docs/operations/**',
        'docs/telephony/hub-numbers.md',
      ],
    },
    {
      id: 'protocol-api',
      title: 'Protocol and API docs',
      researcherModel: 'opus',
      include: [
        'docs/protocol/**',
        'docs/api/**',
        'docs/ARCHITECTURE.md',
        'docs/architecture/**',
        'packages/protocol/**/*.md',
        'packages/crypto/**/*.md',
        'scripts/api-schema-binding/**/*.md',
        'src/client/lib/api/**/*.md',
      ],
    },
    {
      id: 'security',
      title: 'Security docs',
      researcherModel: 'opus',
      include: ['SECURITY.md', 'docs/security/**'],
    },
    {
      id: 'store-components-agents',
      // Agent instruction files are swept (read and reported) but never edited:
      // see write-bound.ts. Only the READMEs and store docs here are fixable.
      title: 'Store metadata, component READMEs, agent instructions',
      researcherModel: 'sonnet',
      include: [
        'docs/android-*.md',
        'docs/ios-app-store-metadata.md',
        'docs/play-console-checklist.md',
        'apps/**/*.md',
        'packages/**/*.md',
        'sip-bridge/**/*.md',
        'signal-notifier/**/*.md',
        'orchestrator/**/*.md',
        'scripts/**/*.md',
        'tests/**/README.md',
        'CLAUDE.md',
        'AGENTS.md',
        '.claude/skills/**',
        '.claude/agents/**/*.md',
        '.claude/agents/fragments/*.md.source',
        '.claude/coordination/**/*.md',
        '.github/**/*.md',
      ],
    },
  ],
  exclude: [
    'docs/epics/**',
    'docs/superpowers/**',
    'docs/plans/**',
    'docs/audits/**',
    'docs/security/SECURITY_AUDIT_*',
    'docs/security/*_AUDIT_*',
    'docs/security/audit-*',
    'docs/telephony/provider-retention-audit.md',
    'docs/ios-visual-audit-*',
    'docs/COMPLETED_BACKLOG.md',
    'docs/NEXT_BACKLOG.md',
    'NEXT_BACKLOG.md',
    'docs/DESIGN.md',
    'CHANGELOG.md',
    'CODE_OF_CONDUCT.md',
    'site/src/content/blog/**',
    // Translations (site content under a non-default locale) are excluded in code,
    // by `siteLocaleOf`: they are tracked by the locale report, never edited.
    '**/node_modules/**',
    '.claude/hookify.*',
    // Built from .claude/agents/fragments/** and shared/** by build-agents.sh:
    // the sweep checks the sources, so a stale line is reported once, not seven times.
    '.claude/agents/*-supervisor.md',
    'tests/**/fixtures/**',
  ],
  extraDocs: ['docs/security/trust-signoffs.json'],
  drift: [
    {
      id: 'worker-routes',
      code: ['apps/worker/routes/**', 'apps/worker/app.ts', 'apps/worker/openapi/**', 'apps/worker/schemas/**'],
      docs: ['docs/protocol/rest/**', 'docs/api/**', 'site/src/content/docs/en/reference/api-reference.md'],
    },
    {
      id: 'protocol-crypto',
      code: ['packages/protocol/**', 'packages/crypto/src/**'],
      docs: [
        'docs/protocol/**',
        'docs/security/CRYPTO_ARCHITECTURE.md',
        'docs/architecture/E2EE_ARCHITECTURE.md',
        '.claude/skills/protocol-schema-change/**',
        '.claude/skills/e2ee-envelope-operations/**',
      ],
    },
    {
      id: 'deploy-infra',
      code: ['deploy/ansible/**', 'deploy/docker/**', 'deploy/helm/**', 'deploy/opentofu/**', 'deploy/scripts/**'],
      docs: ['deploy/**/*.md', 'docs/deploy/**', 'docs/deployment/**', 'docs/runbooks/**', 'site/src/content/docs/en/deploy/**'],
    },
    {
      id: 'telephony',
      code: ['apps/worker/telephony/**', 'sip-bridge/**'],
      docs: [
        'site/src/content/docs/en/deploy/providers/**',
        'docs/telephony/hub-numbers.md',
        'sip-bridge/**/*.md',
        '.claude/skills/telephony-messaging-adapters/**',
        'site/src/content/guides/en/call-handling.md',
        'site/src/content/guides/en/in-app-calling.md',
      ],
    },
    {
      id: 'messaging',
      code: ['apps/worker/messaging/**', 'signal-notifier/**'],
      docs: [
        'site/src/content/docs/en/deploy/providers/{signal,sms,whatsapp}.md',
        'site/src/content/guides/en/messaging-channels.md',
        'signal-notifier/**/*.md',
        '.claude/skills/telephony-messaging-adapters/**',
      ],
    },
    {
      id: 'desktop-client',
      code: ['src/client/**', 'apps/desktop/src/**'],
      docs: [
        'site/src/content/guides/en/**',
        'site/src/content/docs/en/{admin,volunteer,reporter}-guide.md',
        'apps/desktop/**/*.md',
      ],
    },
    {
      id: 'mobile-clients',
      code: ['apps/ios/Sources/**', 'apps/android/app/src/main/**'],
      docs: [
        'site/src/content/docs/en/mobile-guide.md',
        'site/src/content/guides/en/**',
        'docs/ios-app-store-metadata.md',
        'docs/android-*.md',
        'docs/play-console-checklist.md',
        'apps/ios/**/*.md',
        'apps/android/**/*.md',
      ],
    },
    {
      id: 'dev-tooling',
      code: ['package.json', 'scripts/*.ts', 'scripts/*.sh', 'scripts/lib/**'],
      docs: ['docs/DEVELOPMENT_SETUP.md', 'docs/QUICKSTART.md', 'docs/QUICK_REFERENCE.md', 'DEVELOPMENT.md', 'CLAUDE.md'],
    },
    {
      id: 'database',
      code: ['drizzle/**', 'apps/worker/db/**'],
      docs: ['docs/runbooks/migrations.md', 'docs/operations/backup-restore.md', 'docs/security/DATA_CLASSIFICATION.md'],
    },
    {
      id: 'auth-middleware',
      code: ['apps/worker/middleware/**', 'apps/worker/routes/auth.ts', 'apps/worker/routes/sessions.ts'],
      docs: ['docs/security/**', 'docs/protocol/authentication.md', 'docs/protocol/permissions.md'],
    },
    {
      id: 'i18n',
      code: ['packages/i18n/**'],
      docs: ['.claude/skills/i18n-string-workflow/**', 'packages/i18n/**/*.md'],
    },
    {
      id: 'orchestrator',
      code: ['orchestrator/src/**', 'orchestrator/bin/**', 'orchestrator/systemd/**'],
      docs: ['orchestrator/**/*.md', '.claude/skills/fleet-review-and-merge/**'],
    },
    {
      id: 'release-ci',
      code: ['.github/workflows/**', 'scripts/release/**', 'knope.toml'],
      docs: [
        'docs/REPRODUCIBLE_BUILDS.md',
        'docs/runbooks/*-release.md',
        '.claude/skills/release-deployment/**',
        '.claude/skills/release-signing/**',
      ],
    },
  ],
  site: {
    contentRoot: 'site/src/content',
    pagesRoot: 'site/src/pages',
    publicRoot: 'site/public',
    defaultLocale: 'en',
    translatedCollections: ['docs', 'guides', 'pages'],
    collections: [
      { urlPrefix: '/docs/guides/', collection: 'guides', localized: true },
      { urlPrefix: '/docs/', collection: 'docs', localized: true },
      { urlPrefix: '/blog/', collection: 'blog', localized: false },
      { urlPrefix: '/slides/', collection: 'slides', localized: false },
      { urlPrefix: '/', collection: 'pages', localized: true },
    ],
  },
  routeSources: ['apps/worker/**/*.ts'],
  apiPrefix: '/api',
  repoUrlPattern: /^https:\/\/github\.com\/[^/]+\/llamenos-platform\/(?:blob|tree)\/main\/([^?#]+)(#.*)?$/,
  ambientEnv: [
    'HOME', 'PATH', 'USER', 'SHELL', 'PWD', 'TMPDIR', 'LANG', 'TERM', 'EDITOR',
    'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'NODE_ENV', 'CI',
    'GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_ACTIONS', 'RUST_LOG', 'RUST_BACKTRACE',
    'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'JAVA_HOME', 'DEVELOPER_DIR', 'DOCKER_HOST',
    'KUBECONFIG', 'SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'GDK_BACKEND', 'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'CODE_SIGN_IDENTITY', 'PROVISIONING_PROFILE_SPECIFIER',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
    'COPILOT_GITHUB_TOKEN',
  ],
  defaultSinceDays: 30,
}
