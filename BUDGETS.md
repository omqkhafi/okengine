# Budgets

Published numbers from [`budgets.json`](budgets.json). Refresh with `bun run budgets`.

_okengine v0.24.1 · measured 2026-12-21T16:17:45.149Z_

Core rows are absolute AGENTS caps (plus HTTP-ping samples). Only an absolute cap fails a build. Moves against the last committed value are report-only flags, printed by the `perf-report` CI job and by `bun run budgets`: an absolute sample that reaches 2× its last committed value while still under the cap (cold start, and any other absolute row with the same headroom), and an Exports, Plugins, or Drivers sample that grows past max +256 B or +2% of the prior [`budgets.json`](budgets.json). Cold start keeps the best of five rounds and confirms a flag once, so one noisy run does not raise it. Export gzip excludes hard/optional externals (`zod`, `sently`, `oxc-parser`, `ajv`, DuckDB, FormatJS). The `okengine` export row is the **thin root** (gzip); use `okengine/full` for the legacy mega-barrel and `okengine/http` for HTTP-only apps.

## Core

|                                        | Measured  | Limit     |
| -------------------------------------- | --------- | --------- |
| Kernel (edge profile)                  | 16.20 kB  | 17.00 kB  |
| Decision module                        | 5.94 kB   | 5.94 kB   |
| Client runtime                         | 5.09 kB   | 6.00 kB   |
| Console initial load                   | 364.20 kB | 700.00 kB |
| Cold start on Bun                      | 17.948 ms | 75.000 ms |
| p99 routing overhead                   | 0.001 ms  | 1.000 ms  |
| HTTP ping app (gzip, externals) _flag_ | 47.44 kB  | 46.50 kB  |
| HTTP ping app (raw, externals) _flag_  | 143.82 kB | 136.29 kB |

## Exports

|                 | Measured  | Ceiling   |
| --------------- | --------- | --------- |
| okengine _flag_ | 131.25 kB | 114.10 kB |
| ai              | 19.49 kB  | 19.99 kB  |
| auth _flag_     | 22.11 kB  | 18.84 kB  |
| channel         | 7.81 kB   | 8.11 kB   |
| client          | 8.92 kB   | 9.23 kB   |
| client-react    | 6.52 kB   | 13.97 kB  |
| client/agent    | 1.58 kB   | 1.87 kB   |
| client/auth     | 8.64 kB   | 8.94 kB   |
| client/explain  | 1.05 kB   | 1.35 kB   |
| clock _flag_    | 19.18 kB  | 18.17 kB  |
| compiler _flag_ | 41.57 kB  | 32.56 kB  |
| config          | 1.46 kB   | 1.48 kB   |
| console         | 177.13 kB | 179.92 kB |
| full _flag_     | 146.13 kB | 129.98 kB |
| gate            | 4.52 kB   | 4.77 kB   |
| http _flag_     | 48.88 kB  | 48.04 kB  |
| i18n _flag_     | 7.53 kB   | 5.76 kB   |
| journal _flag_  | 5.81 kB   | 5.74 kB   |
| kernel _flag_   | 55.76 kB  | 54.25 kB  |
| mcp _flag_      | 12.20 kB  | 12.02 kB  |
| okid            | 883 B     | 998 B     |
| plugins         | 36.29 kB  | 36.85 kB  |
| runs _flag_     | 11.52 kB  | 9.62 kB   |
| signal          | 1.28 kB   | 1.54 kB   |
| store _flag_    | 52.09 kB  | 37.98 kB  |
| tables          | 3.54 kB   | 3.79 kB   |
| test _flag_     | 124.46 kB | 54.80 kB  |
| testing _flag_  | 124.46 kB | 54.80 kB  |
| vault           | 13.38 kB  | 13.42 kB  |

## Plugins

### Auth

|                  | Measured | Ceiling |
| ---------------- | -------- | ------- |
| username _flag_  | 7.57 kB  | 7.54 kB |
| anonymous _flag_ | 5.42 kB  | 5.38 kB |
| magicLink _flag_ | 6.70 kB  | 6.58 kB |
| otp _flag_       | 8.85 kB  | 8.76 kB |
| twoFactor _flag_ | 8.72 kB  | 8.67 kB |
| passkey _flag_   | 7.10 kB  | 7.05 kB |

### OAuth

|              | Measured | Ceiling  |
| ------------ | -------- | -------- |
| oauth _flag_ | 13.45 kB | 13.44 kB |
| mcpOauth     | 8.48 kB  | 8.64 kB  |

### Security

|             | Measured | Ceiling |
| ----------- | -------- | ------- |
| headers     | 4.11 kB  | 4.25 kB |
| cors        | 3.94 kB  | 4.08 kB |
| csrf        | 3.56 kB  | 3.70 kB |
| ipAllowlist | 3.64 kB  | 3.78 kB |

### Ops

|                 | Measured | Ceiling |
| --------------- | -------- | ------- |
| maintenanceMode | 3.46 kB  | 3.60 kB |

### Perf

|             | Measured | Ceiling |
| ----------- | -------- | ------- |
| compression | 3.76 kB  | 3.91 kB |

## Drivers

|                           | Measured | Ceiling  |
| ------------------------- | -------- | -------- |
| drivers                   | 65.04 kB | 85.69 kB |
| affected-rows             | 282 B    | 572 B    |
| ai-anthropic              | 1.88 kB  | 2.17 kB  |
| ai-mock                   | 1.17 kB  | 1.46 kB  |
| ai-openai-compatible      | 2.07 kB  | 2.36 kB  |
| ai-preconnect             | 229 B    | 521 B    |
| cdc-outbox _flag_         | 3.64 kB  | 2.61 kB  |
| channel-console           | 669 B    | 957 B    |
| channel-fcm               | 937 B    | 1.20 kB  |
| channel-msegat            | 708 B    | 1002 B   |
| channel-resend            | 353 B    | 643 B    |
| channel-sently-map        | 395 B    | 690 B    |
| channel-smtp              | 433 B    | 724 B    |
| channel-sndr              | 418 B    | 709 B    |
| channel-taqnyat           | 703 B    | 997 B    |
| channel-taqnyat-mail      | 417 B    | 708 B    |
| channel-taqnyat-whatsapp  | 796 B    | 1.06 kB  |
| channel-unifonic          | 726 B    | 1019 B   |
| channel-wa-cloud          | 773 B    | 1.04 kB  |
| channel-webpush           | 899 B    | 1.17 kB  |
| clock-postgres _flag_     | 4.79 kB  | 3.75 kB  |
| clock-rows                | 724 B    | 980 B    |
| drizzle-dialect           | 264 B    | 559 B    |
| external                  | 225 B    | 518 B    |
| fs                        | 641 B    | 930 B    |
| instances-postgres _flag_ | 2.78 kB  | 2.04 kB  |
| journal-postgres          | 10.50 kB | 10.73 kB |
| journal-rows              | 1006 B   | 1.23 kB  |
| kv-lua                    | 956 B    | 1.22 kB  |
| meilisearch               | 1.84 kB  | 2.13 kB  |
| memory _flag_             | 12.91 kB | 10.19 kB |
| oauth-apple               | 3.25 kB  | 3.54 kB  |
| oauth-discord             | 1.49 kB  | 1.77 kB  |
| oauth-facebook            | 1.50 kB  | 1.78 kB  |
| oauth-figma               | 1.49 kB  | 1.76 kB  |
| oauth-github              | 1.55 kB  | 1.83 kB  |
| oauth-google              | 2.84 kB  | 3.13 kB  |
| oauth-microsoft           | 2.95 kB  | 3.24 kB  |
| oauth-oidc                | 2.65 kB  | 2.93 kB  |
| oauth-shared              | 1.91 kB  | 2.20 kB  |
| oauth-x                   | 1.48 kB  | 1.77 kB  |
| oauth2-common             | 606 B    | 899 B    |
| oauth2-token              | 763 B    | 1.03 kB  |
| pg-ddl _flag_             | 2.05 kB  | 1008 B   |
| pg-extensions             | 6.61 kB  | 6.97 kB  |
| pg-rls                    | 5.12 kB  | 5.36 kB  |
| pg-rls-row-passes         | 2.43 kB  | 2.57 kB  |
| pg-roles                  | 1.04 kB  | 1.29 kB  |
| pg-vault-rls              | 692 B    | 987 B    |
| pglite                    | 863 B    | 1.04 kB  |
| pgvector                  | 1.25 kB  | 22.40 kB |
| postgres _flag_           | 3.39 kB  | 3.36 kB  |
| redis                     | 1.97 kB  | 2.25 kB  |
| s3                        | 1.79 kB  | 2.07 kB  |
| s3-ensure-bucket          | 1.08 kB  | 1.37 kB  |
| signal-engine             | 5.86 kB  | 5.98 kB  |
| signal-live-iter          | 408 B    | 699 B    |
| signal-memory             | 5.90 kB  | 6.02 kB  |
| signal-nats               | 6.39 kB  | 6.49 kB  |
| signal-postgres _flag_    | 10.17 kB | 9.83 kB  |
| signal-redis              | 9.64 kB  | 9.75 kB  |
| signal-retention          | 578 B    | 867 B    |
| signal-table-bus          | 6.18 kB  | 6.43 kB  |
| vault-1password           | 2.01 kB  | 2.30 kB  |
| vault-aws-secrets-manager | 1.52 kB  | 1.80 kB  |
| vault-azure-key-vault     | 1.52 kB  | 1.80 kB  |
| vault-builtin _flag_      | 12.34 kB | 11.98 kB |
| vault-doppler             | 1.67 kB  | 1.95 kB  |
| vault-dotenv-parse        | 678 B    | 971 B    |
| vault-env                 | 818 B    | 1.09 kB  |
| vault-gcp-secret-manager  | 1.77 kB  | 2.06 kB  |
| vault-managed             | 4.92 kB  | 5.23 kB  |
| vault-memory              | 324 B    | 617 B    |
| vault-remote-bag          | 1.09 kB  | 1.37 kB  |
