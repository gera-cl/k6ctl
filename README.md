# k6ctl v2.1.0

CLI to run, size, observe, and manage [k6](https://k6.io/) load tests on Kubernetes using the [k6-operator](https://github.com/grafana/k6-operator).

## Highlights in v2.1.0

- **Clean direct vs auto-sizing workflow**: use `k6ctl run` / `k6ctl render` for direct execution with fixed parallelism, or `k6ctl auto` (`calibrate` → `plan` → `run` → `history`) to automatically calculate `preAllocatedVUs`, `maxVUs`, `parallelism`, and optional pod resource requests/limits using Little's Law, full timeline overlap across all k6 executors, local calibration/run history, and cluster capacity checks.
- **Full run lifecycle**: `run -w` / `-f`, `wait`, `status -w` (with Warning events and live VUs via `pods/proxy`), dynamic `logs -f` (attaching to newly created pods), graceful `stop` (via k6 REST API + `--force` fallback), and `rm` (`ownerReferences`-backed cleanup).
- **Cluster as source of truth**: no `.k6ctl-last-run.json` file; resources are tagged with `app.kubernetes.io/managed-by=k6ctl`, `k6ctl.io/run`, `k6ctl.io/user`, `k6ctl.io/script`, and `k6ctl.io/script-hash`.
- **YAML configuration with JSON Schema & composable profiles**: `k6ctl.yaml` discovered upward like `.git`, `${VAR:-default}` interpolation, `K6CTL_*` env overrides, bundled/TypeScript script discovery & build (`script.dir`, `script.include`, `script.buildCommand`), and left-to-right composable profiles (`-P preprod,smoke`).
- **Environment-agnostic with graceful degradation**: requires only local `k6` and namespace permissions; optional capabilities (`pods/proxy`, `nodes` + `pods -A`, `ResourceQuota`, `metrics-server`) are auto-detected and fall back cleanly.
- **CI-friendly output contract**: `-o json` and `-o yaml` keep `stdout` 100% structured and route all logs, warnings, and spinners to `stderr`.

## Requirements

- **Node.js >= 20.0.0**
- Local **`k6`** binary on `PATH` (or configured via `k6.binary` / `K6CTL_BINARY`)
- Valid kubeconfig with access to a cluster running **k6-operator** (`testruns.k6.io`)

## Installation

```bash
npm install -g k6ctl
```

Or run directly with `npx`:

```bash
npx k6ctl --help
```

## Quick Start

```bash
# 1. Create k6ctl.yaml and update .gitignore
k6ctl init

# 2. Verify local k6 version parity, config, k6-operator CRD, and RBAC capabilities
k6ctl doctor

# 3. Direct execution (uses script options + configured or --parallelism N pods)
k6ctl run checkout.js -P staging --parallelism 2 -w

# 4. Auto-sizing workflow (calibrate -> plan -> run)
k6ctl auto calibrate checkout.js -P preprod
k6ctl auto plan checkout.js -P preprod
k6ctl auto run checkout.js -P preprod -w
k6ctl auto history ls

# 5. Day-to-day lifecycle commands (omit [run] to target your latest run)
k6ctl ls
k6ctl status -w
k6ctl logs -f --type runner
k6ctl stop
k6ctl rm --finished
```

## Commands

### Execution

| Command | Description |
|---|---|
| `k6ctl run [script]` | Deploy a `TestRun` directly without auto-sizing (`-w`, `-f`, `--parallelism <n>`, `--scale`, `--max-duration`, `--dry-run`, `--skip-build`, `-- <k6 args>`) |
| `k6ctl render [script]` | Render `TestRun` (and optional `Secret`) manifests to YAML/JSON without cluster access (`--redact`, `--skip-build`) |

### Auto-sizing

| Command | Description |
|---|---|
| `k6ctl auto run [script]` | Deploy a `TestRun` with automatic VU, pod, and resource sizing (`--tolerance`, `--iteration-duration`, `--parallelism <n>`, `--dry-run`, `-w`, `-f`, `--skip-build`, `-- <k6 args>`) |
| `k6ctl auto plan [script]` | Compute and print the auto-sizing execution plan & cluster capacity check without deploying (`--offline`, `--skip-build`) |
| `k6ctl auto calibrate [script]` | Run a low-rate single-pod calibration (default `60s`) and persist measured latencies to local history |
| `k6ctl auto history [ls\|show\|rm\|export\|import]` | Inspect, clean, export, and share local calibration and run history (`~/.k6ctl/history/`) |

### Cluster Lifecycle

| Command | Alias | Description |
|---|---|---|
| `k6ctl ls` | `list` | List k6ctl-managed `TestRuns` in the namespace (highlighting your own; `--mine`, `--all-namespaces`, `--stage`, `--label`) |
| `k6ctl status [run]` | — | Show `TestRun` stage, pods, Warning events, and live VUs (`-w/--watch`, `--wide`) |
| `k6ctl logs [run]` | — | Fetch or stream pod logs (`-f`, `--tail`, `--since`, `--pod`, `--type`, `--runner`, `--container`, `--grep`, `--timestamps`) |
| `k6ctl wait [run]` | — | Attach to an existing `TestRun`, run `postRun` hooks, apply `cleanupPolicy`, and return its exit code |
| `k6ctl stop [run]` | — | Stop a running `TestRun` gracefully via k6 REST API (`pods/proxy`) or forcefully with `--force` |
| `k6ctl rm [run...]` | `delete` | Delete `TestRuns` and owned resources (`--finished`, `--older-than`, `--all`, `--keep-script`) |

### Setup & Diagnostics

| Command | Description |
|---|---|
| `k6ctl init` | Create initial `k6ctl.yaml` and add `.env`, `archive-*.tar`, `.k6ctl-last-run.json` to `.gitignore` |
| `k6ctl doctor` | Check local `k6`, `runner.image` parity, config, cluster connectivity, CRD, and RBAC capabilities |
| `k6ctl migrate-config [path]` | Convert v1 `k6ctl.config.json` into v2 `k6ctl.yaml` |
| `k6ctl completion <bash\|zsh\|fish>` | Generate shell autocompletion script |

### Global Flags

Consistent across every command:

| Flag | Env Variable | Description |
|---|---|---|
| `--context <ctx>` | `K6CTL_CONTEXT` | Kubernetes kubeconfig context |
| `-n, --namespace <ns>` | `K6CTL_NAMESPACE` | Kubernetes namespace |
| `--config <path>` | `K6CTL_CONFIG` | Path to `k6ctl.yaml` / `.yml` / `.json` |
| `-P, --profile <name>` | `K6CTL_PROFILE` | Composable profile(s) (`-P preprod,smoke` or repeated) |
| `-o, --output <fmt>` | `K6CTL_OUTPUT` | `table` (default), `json`, `yaml` |
| `-v, --verbose` | — | Verbose debug logging (on `stderr`) |
| `-q, --quiet` | — | Errors and primary result only |
| `--no-color` | `NO_COLOR`, `K6CTL_NO_COLOR` | Disable ANSI colors |
| `-y, --yes` | `K6CTL_YES` | Skip interactive confirmations (required in non-TTY/CI) |

Precedence order: **CLI flags > `K6CTL_*` env vars > active profiles (left → right) > base config > defaults**.

## Configuration (`k6ctl.yaml`)

`k6ctl` walks upward from your working directory to find `k6ctl.yaml` (or `.yml` / `.json`). Paths inside `k6ctl.yaml` (such as `script.dir`, `script.buildWorkingDir`, and `hooks.*.workingDir`) resolve relative to the config file directory; CLI paths (`<script>`, `--dir`, `--env-file`) resolve relative to your current working directory.

```yaml
$schema: https://raw.githubusercontent.com/gera-cl/k6ctl/main/schemas/k6ctl.schema.json
namespace: perf
parallelism: 2               # default runner pods for direct `k6ctl run` / `k6ctl render`
cleanupPolicy: on-success    # on-success | always | never
envAsSecret: false           # true: mount literal env vars via an ephemeral Secret

runner:
  image: grafana/k6:1.7.0
  imagePullPolicy: IfNotPresent
  resources:
    requests: { cpu: 1, memory: 1Gi }
    limits:   { cpu: 1, memory: 2Gi }
  nodeSelector: {}
  tolerations: []

operator:
  argsMode: auto             # auto | args | arguments
  disableInitializer: false

k6:
  binary: k6                 # local binary (or custom xk6 build)
  summaryMode: full          # full | compact | disabled
  args: []
  quiet: true
  separate: false

env:
  BASE_URL: https://staging.example.com
  API_TOKEN: { secretRef: { name: api-creds, key: token } }
  REGION:    { configMapRef: { name: test-params, key: region } }

script:
  storage: auto              # auto (<=700KB ConfigMap, else PVC) | configmap | pvc | existing-pvc | local
  dir: ./dist                # default directory for interactive script selection (overridden by --dir)
  include: ["**/*.test.js"]  # optional glob allowlist when scanning scripts
  exclude: ["**/helpers/**"] # optional glob denylist when scanning scripts
  buildCommand: npm run build # runs before discovery/inspection (bypass with --skip-build)
  buildWorkingDir: .
  buildTimeout: 120s

auto:
  iterationDuration: 30s
  safetyFactor: 1.2
  tolerance: 3
  memoryPerVU: 5Mi
  podBaseMemory: 128Mi
  maxVUsPerPod: 500
  cpuTarget: 0.8
  sizeResources: false
  qos: burstable             # burstable | guaranteed
  capacityCheck: auto        # auto | strict | warn | off
  ignoreWarnings: []
  confirm: true

cluster:
  autoscaling: false

hooks:
  preRun:
    - { name: seed, command: ./seed.sh, workingDir: ., timeout: 120s }
  postRun:
    - { name: notify, command: ./notify.sh, workingDir: ./scripts, continueOnError: true }

output:
  prometheus:
    serverUrl: http://prometheus/api/v1/write
    trendStats: [avg, "p(95)", "p(99)", min, max]
  dashboardUrlTemplate: "https://grafana.example.com/d/k6?var-testid={{name}}&from={{startMs}}&to={{endMs}}"

profiles:
  smoke:
    auto: { tolerance: 2 }
    runner: { resources: { requests: { cpu: 250m, memory: 256Mi } } }
  staging:
    env: { BASE_URL: https://staging.example.com }
  preprod:
    namespace: perf-preprod
    env: { BASE_URL: https://preprod.example.com }
```

### Composable Profiles

Combine environment and load profiles left-to-right:

```bash
k6ctl auto plan checkout.js -P preprod,smoke
k6ctl auto run checkout.js -P preprod -P smoke -w
```

Merge rules:
- **Objects**: deep-merged by key.
- **Arrays**: replaced by the later profile.
- **`null`**: deletes an inherited key.

## Auto-sizing (`k6ctl auto`)

`k6ctl auto` calculates open-model concurrency using Little's Law (`VUs = TPS × iterationDuration`):

- **Steady state**: `preAllocatedVUs = ceil(TPS_peak × max(D_avg, D_p50) × safetyFactor)`
- **Degradation ceiling**: `maxVUs = max(preAllocatedVUs, ceil(TPS_peak × D_p95 × tolerance))`
- **Duration source priority**: `--iteration-duration` (explicit) > `k6ctl auto calibrate` (calibrated) > past runs (learned) > `auto.iterationDuration` (estimated).
- **Automatic vs fixed parallelism**: `k6ctl auto run` / `k6ctl auto plan` automatically computes pod count from `auto.maxVUsPerPod` (even if top-level `parallelism` is configured for direct `k6ctl run`), unless you explicitly pass `--parallelism <n>` on the CLI to pin the pod count while still calculating VUs automatically.
- **Load transformations**: `--scale 0.05` scales rates/targets/VUs safely without zeroing active scenarios; `--max-duration 2m` caps total scenario durations for smoke runs.
- **Scripts requiring auto-sizing**: setting `preAllocatedVUs: 0` in an arrival-rate scenario acts as an explicit marker requiring `k6ctl auto run` / `k6ctl auto plan`.

## Migrating from v1

Convert your existing `k6ctl.config.json` to `k6ctl.yaml`:

```bash
k6ctl migrate-config                     # reads ./k6ctl.config.json → writes ./k6ctl.yaml
k6ctl migrate-config --dry-run           # preview YAML without writing
k6ctl migrate-config old.json --out new.yaml
```

## Exit Codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | `k6ctl` / cluster / configuration / infrastructure error |
| `2` | `--wait` or `startupTimeout` timeout |
| `3` | Plan exceeds available cluster capacity (and no alternative accepted) |
| `99` | k6 thresholds failed |
| `103` | Test stopped via REST API / `k6ctl stop` |
| `107` | Script exception in k6 |
| `108` | Script aborted via `test.abort()` |
| `130` | Interrupted by `SIGINT` (`Ctrl+C`) or user prompt cancellation |
| `137` / other | Runner `OOMKilled` (`137`) or non-zero runner exit code |

With multiple runners, exit codes are aggregated by priority: `infra/OOM (1/137) > script error (107) > aborted (108) > stopped (103) > thresholds (99) > 0`.

## Shell Completion

```bash
# Bash
source <(k6ctl completion bash)

# Zsh
source <(k6ctl completion zsh)

# Fish
k6ctl completion fish | source
```

## License

MIT
