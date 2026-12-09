import type { Command } from 'commander';
import { ValidationError } from '../../core/errors';
import {
  extractGlobalFlags,
  initRuntimeContext,
  type ProgramDependencies,
} from '../context';

export type CompletionShell = 'bash' | 'zsh' | 'fish';

const SUPPORTED_SHELLS: readonly CompletionShell[] = ['bash', 'zsh', 'fish'];

const TOP_COMMANDS = [
  'init',
  'doctor',
  'migrate-config',
  'completion',
  'run',
  'plan',
  'render',
  'calibrate',
  'ls',
  'list',
  'status',
  'logs',
  'wait',
  'stop',
  'rm',
  'delete',
  'history',
];

const HISTORY_SUBCOMMANDS = ['ls', 'show', 'rm', 'export', 'import'];

const GLOBAL_FLAGS = [
  '--context',
  '-n',
  '--namespace',
  '--config',
  '-P',
  '--profile',
  '-o',
  '--output',
  '-v',
  '--verbose',
  '-q',
  '--quiet',
  '--no-color',
  '-y',
  '--yes',
  '--help',
  '--version',
];

const RUN_FLAGS = [
  '-w',
  '--wait',
  '-f',
  '--follow',
  '-e',
  '--env',
  '--env-file',
  '--env-secret',
  '--env-at-build',
  '--parallelism',
  '--smart',
  '--no-smart',
  '--scale',
  '--max-duration',
  '--tolerance',
  '--iteration-duration',
  '--image',
  '--name',
  '--label',
  '--tag',
  '--timeout',
  '--cleanup',
  '--keep',
  '--stop-on-interrupt',
  '--dry-run',
  '--skip-hooks',
  '--dir',
];

const PLAN_FLAGS = [
  '-e',
  '--env',
  '--env-file',
  '--env-at-build',
  '--parallelism',
  '--smart',
  '--no-smart',
  '--scale',
  '--max-duration',
  '--tolerance',
  '--iteration-duration',
  '--image',
  '--name',
  '--label',
  '--tag',
  '--dir',
  '--offline',
];

const RENDER_FLAGS = [
  '-e',
  '--env',
  '--env-file',
  '--env-secret',
  '--env-at-build',
  '--parallelism',
  '--smart',
  '--no-smart',
  '--scale',
  '--max-duration',
  '--tolerance',
  '--iteration-duration',
  '--image',
  '--name',
  '--label',
  '--tag',
  '--cleanup',
  '--keep',
  '--dir',
  '--redact',
];

const CALIBRATE_FLAGS = [
  '--rate',
  '--fraction',
  '--duration',
  '-e',
  '--env',
  '--env-file',
  '--env-secret',
  '--env-at-build',
  '--image',
  '--name',
  '--label',
  '--tag',
  '--timeout',
  '--stop-on-interrupt',
  '--dir',
];

function generateBashCompletion(): string {
  return `# bash completion for k6ctl
_k6ctl_completions() {
  local cur prev cmd subcmd
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  local commands="${TOP_COMMANDS.join(' ')}"
  local global_flags="${GLOBAL_FLAGS.join(' ')}"

  case "\$prev" in
    -o|--output)
      COMPREPLY=( \$(compgen -W "table json yaml" -- "\$cur") )
      return 0
      ;;
    --cleanup)
      COMPREPLY=( \$(compgen -W "on-success always never" -- "\$cur") )
      return 0
      ;;
    --type)
      COMPREPLY=( \$(compgen -W "runner initializer starter stopper" -- "\$cur") )
      return 0
      ;;
  esac

  cmd=""
  local i
  for ((i=1; i < COMP_CWORD; i++)); do
    case "\${COMP_WORDS[i]}" in
      init|doctor|migrate-config|completion|run|plan|render|calibrate|ls|list|status|logs|wait|stop|rm|delete|history)
        cmd="\${COMP_WORDS[i]}"
        break
        ;;
    esac
  done

  if [[ -z "\$cmd" ]]; then
    if [[ "\$cur" == -* ]]; then
      COMPREPLY=( \$(compgen -W "\$global_flags" -- "\$cur") )
    else
      COMPREPLY=( \$(compgen -W "\$commands" -- "\$cur") )
    fi
    return 0
  fi

  case "\$cmd" in
    completion)
      COMPREPLY=( \$(compgen -W "bash zsh fish" -- "\$cur") )
      ;;
    init)
      COMPREPLY=( \$(compgen -W "--force \$global_flags" -- "\$cur") )
      ;;
    migrate-config)
      COMPREPLY=( \$(compgen -W "--out --dry-run --force \$global_flags" -- "\$cur") )
      ;;
    run)
      COMPREPLY=( \$(compgen -W "${RUN_FLAGS.join(' ')} \$global_flags" -- "\$cur") )
      ;;
    plan)
      COMPREPLY=( \$(compgen -W "${PLAN_FLAGS.join(' ')} \$global_flags" -- "\$cur") )
      ;;
    render)
      COMPREPLY=( \$(compgen -W "${RENDER_FLAGS.join(' ')} \$global_flags" -- "\$cur") )
      ;;
    calibrate)
      COMPREPLY=( \$(compgen -W "${CALIBRATE_FLAGS.join(' ')} \$global_flags" -- "\$cur") )
      ;;
    ls|list)
      COMPREPLY=( \$(compgen -W "--mine --all-namespaces --stage --label \$global_flags" -- "\$cur") )
      ;;
    status)
      COMPREPLY=( \$(compgen -W "-w --watch --wide \$global_flags" -- "\$cur") )
      ;;
    logs)
      COMPREPLY=( \$(compgen -W "-f --follow --tail --since --pod --type --runner --container --grep --timestamps \$global_flags" -- "\$cur") )
      ;;
    wait)
      COMPREPLY=( \$(compgen -W "-f --follow --timeout --cleanup --keep --stop-on-interrupt --skip-hooks \$global_flags" -- "\$cur") )
      ;;
    stop)
      COMPREPLY=( \$(compgen -W "--force \$global_flags" -- "\$cur") )
      ;;
    rm|delete)
      COMPREPLY=( \$(compgen -W "--finished --older-than --all --keep-script \$global_flags" -- "\$cur") )
      ;;
    history)
      subcmd="\${COMP_WORDS[i+1]}"
      if [[ \$COMP_CWORD -eq \$((i+1)) ]]; then
        COMPREPLY=( \$(compgen -W "${HISTORY_SUBCOMMANDS.join(' ')} \$global_flags" -- "\$cur") )
      else
        case "\$subcmd" in
          rm)
            COMPREPLY=( \$(compgen -W "--all \$global_flags" -- "\$cur") )
            ;;
          import)
            COMPREPLY=( \$(compgen -W "--overwrite \$global_flags" -- "\$cur") )
            ;;
          *)
            COMPREPLY=( \$(compgen -W "\$global_flags" -- "\$cur") )
            ;;
        esac
      fi
      ;;
    *)
      COMPREPLY=( \$(compgen -W "\$global_flags" -- "\$cur") )
      ;;
  esac
}

complete -o default -F _k6ctl_completions k6ctl
`;
}

function generateZshCompletion(): string {
  return `#compdef k6ctl
# zsh completion for k6ctl

_k6ctl() {
  local -a commands global_opts
  global_opts=(
    '--context[Kubeconfig context]:context:'
    '-n[Kubernetes namespace]:namespace:'
    '--namespace[Kubernetes namespace]:namespace:'
    '--config[Path to k6ctl config file]:file:_files'
    '*-P[Config profile(s)]:profile:'
    '*--profile[Config profile(s)]:profile:'
    '-o[Output format]:format:(table json yaml)'
    '--output[Output format]:format:(table json yaml)'
    '-v[Verbose debug logs]'
    '--verbose[Verbose debug logs]'
    '-q[Quiet output]'
    '--quiet[Quiet output]'
    '--no-color[Disable ANSI colors]'
    '-y[Skip interactive confirmations]'
    '--yes[Skip interactive confirmations]'
  )

  commands=(
    'init:Create initial k6ctl.yaml and update .gitignore'
    'doctor:Check local k6 binary, config, operator CRD and RBAC'
    'migrate-config:Convert v1 k6ctl.config.json to v2 k6ctl.yaml'
    'completion:Generate shell completion script'
    'run:Deploy a k6 TestRun to Kubernetes'
    'plan:Preview Smart v2 plan and cluster capacity without deploying'
    'render:Render Kubernetes manifests without applying'
    'calibrate:Run short single-pod measurement to feed Smart v2'
    'ls:List k6ctl-managed TestRuns'
    'list:Alias for ls'
    'status:Show detailed status for a TestRun'
    'logs:Fetch or stream logs from TestRun pods'
    'wait:Wait for an existing TestRun to finish'
    'stop:Stop a running TestRun'
    'rm:Delete TestRuns and associated resources'
    'delete:Alias for rm'
    'history:Manage local calibration and run history'
  )

  _arguments -C \\
    \$global_opts \\
    '1: :->command' \\
    '*::arg:->args'

  case "\$state" in
    command)
      _describe -t commands 'k6ctl command' commands
      ;;
    args)
      case "\$words[1]" in
        completion)
          _values 'shell' bash zsh fish
          ;;
        init)
          _arguments \$global_opts '--force[Overwrite existing k6ctl.yaml]'
          ;;
        migrate-config)
          _arguments \$global_opts '--out[Output file]:file:_files' '--dry-run[Print without writing]' '--force[Overwrite existing file]' '1:source:_files'
          ;;
        run)
          _arguments \$global_opts \\
            '-w[Wait for completion]' '--wait[Wait for completion]' \\
            '-f[Follow logs]' '--follow[Follow logs]' \\
            '*-e[Environment variable KEY=VAL]:env:' '*--env[Environment variable KEY=VAL]:env:' \\
            '--env-file[Env file]:file:_files' '--env-secret[Mount literals via Secret]' '--env-at-build[Pass non-secret env to k6 archive]' \\
            '--parallelism[Pod count or auto]:parallelism:' '--smart[Enable Smart v2]' '--no-smart[Disable Smart v2]' \\
            '--scale[Load scale factor]:factor:' '--max-duration[Cap scenario duration]:duration:' \\
            '--tolerance[SUT degradation tolerance]:tolerance:' '--iteration-duration[Explicit iteration duration]:spec:' \\
            '--image[Runner image]:image:' '--name[Run name]:name:' \\
            '*--label[Extra label k=v]:label:' '*--tag[Global k6 tag k=v]:tag:' \\
            '--timeout[Wait timeout]:duration:' '--cleanup[Cleanup policy]:policy:(on-success always never)' \\
            '--keep[Keep resources after wait]' '--stop-on-interrupt[Stop run on Ctrl+C]' \\
            '--dry-run[Render manifests without applying]' '--skip-hooks[Skip hooks]' '--dir[Scripts dir]:dir:_directories' \\
            '1:script:_files'
          ;;
        plan)
          _arguments \$global_opts \\
            '*-e[Environment variable KEY=VAL]:env:' '*--env[Environment variable KEY=VAL]:env:' \\
            '--env-file[Env file]:file:_files' '--env-at-build[Pass non-secret env to k6 inspect]' \\
            '--parallelism[Pod count or auto]:parallelism:' '--smart[Enable Smart v2]' '--no-smart[Disable Smart v2]' \\
            '--scale[Load scale factor]:factor:' '--max-duration[Cap scenario duration]:duration:' \\
            '--tolerance[SUT degradation tolerance]:tolerance:' '--iteration-duration[Explicit iteration duration]:spec:' \\
            '--image[Runner image]:image:' '--name[Run name]:name:' \\
            '*--label[Extra label k=v]:label:' '*--tag[Global k6 tag k=v]:tag:' \\
            '--dir[Scripts dir]:dir:_directories' '--offline[Skip cluster capacity check]' \\
            '1:script:_files'
          ;;
        render)
          _arguments \$global_opts \\
            '*-e[Environment variable KEY=VAL]:env:' '*--env[Environment variable KEY=VAL]:env:' \\
            '--env-file[Env file]:file:_files' '--env-secret[Mount literals via Secret]' '--env-at-build[Pass non-secret env to k6 inspect]' \\
            '--parallelism[Pod count or auto]:parallelism:' '--smart[Enable Smart v2]' '--no-smart[Disable Smart v2]' \\
            '--scale[Load scale factor]:factor:' '--max-duration[Cap scenario duration]:duration:' \\
            '--tolerance[SUT degradation tolerance]:tolerance:' '--iteration-duration[Explicit iteration duration]:spec:' \\
            '--image[Runner image]:image:' '--name[Run name]:name:' \\
            '*--label[Extra label k=v]:label:' '*--tag[Global k6 tag k=v]:tag:' \\
            '--cleanup[Cleanup policy]:policy:(on-success always never)' '--keep[Keep resources]' \\
            '--dir[Scripts dir]:dir:_directories' '--redact[Redact sensitive values]' \\
            '1:script:_files'
          ;;
        calibrate)
          _arguments \$global_opts \\
            '--rate[Target calibration rate]:rate:' '--fraction[Fraction of target rate]:fraction:' '--duration[Calibration duration]:duration:' \\
            '*-e[Environment variable KEY=VAL]:env:' '*--env[Environment variable KEY=VAL]:env:' \\
            '--env-file[Env file]:file:_files' '--env-secret[Mount literals via Secret]' '--env-at-build[Pass non-secret env to k6 inspect]' \\
            '--image[Runner image]:image:' '--timeout[Wait timeout]:duration:' '--dir[Scripts dir]:dir:_directories' \\
            '1:script:_files'
          ;;
        ls|list)
          _arguments \$global_opts '--mine[Only own runs]' '--all-namespaces[All namespaces]' '--stage[Filter by stage]:stage:' '*--label[Filter by label k=v]:label:'
          ;;
        status)
          _arguments \$global_opts '-w[Watch status]' '--watch[Watch status]' '--wide[Extra pod columns]'
          ;;
        logs)
          _arguments \$global_opts '-f[Follow logs]' '--follow[Follow logs]' '--tail[Tail lines]:lines:' '--since[Since duration]:duration:' '--pod[Pod name]:pod:' '--type[Pod role]:type:(runner initializer starter stopper)' '--runner[Runner index]:index:' '--container[Container name]:container:' '--grep[Filter regex]:regex:' '--timestamps[Show timestamps]'
          ;;
        wait)
          _arguments \$global_opts '-f[Follow logs]' '--follow[Follow logs]' '--timeout[Wait timeout]:duration:' '--cleanup[Cleanup policy]:policy:(on-success always never)' '--keep[Keep resources]' '--stop-on-interrupt[Stop on Ctrl+C]' '--skip-hooks[Skip postRun hooks]'
          ;;
        stop)
          _arguments \$global_opts '--force[Force delete runner Jobs]'
          ;;
        rm|delete)
          _arguments \$global_opts '--finished[Delete finished runs]' '--older-than[Delete runs older than duration]:duration:' '--all[Delete all k6ctl resources]' '--keep-script[Preserve script ConfigMap/PVC]'
          ;;
        history)
          local -a hist_cmds
          hist_cmds=(
            'ls:List history records'
            'show:Show details of a history record'
            'rm:Remove history record(s)'
            'export:Export history as JSON'
            'import:Import history from JSON'
          )
          if (( CURRENT == 2 )); then
            _describe -t hist_cmds 'history subcommand' hist_cmds
          else
            case "\$words[2]" in
              rm) _arguments \$global_opts '--all[Remove all history records]' ;;
              import) _arguments \$global_opts '--overwrite[Overwrite existing records]' '1:file:_files' ;;
              export) _arguments \$global_opts '1:file:_files' ;;
              *) _arguments \$global_opts ;;
            esac
          fi
          ;;
      esac
      ;;
  esac
}

compdef _k6ctl k6ctl
`;
}

function generateFishCompletion(): string {
  return `# fish completion for k6ctl

set -l __k6ctl_commands ${TOP_COMMANDS.join(' ')}

# Global flags
complete -c k6ctl -l context -r -d 'Kubeconfig context'
complete -c k6ctl -s n -l namespace -r -d 'Kubernetes namespace'
complete -c k6ctl -l config -r -F -d 'Path to k6ctl config file'
complete -c k6ctl -s P -l profile -r -d 'Configuration profile(s)'
complete -c k6ctl -s o -l output -r -a 'table json yaml' -d 'Output format'
complete -c k6ctl -s v -l verbose -d 'Enable debug logs'
complete -c k6ctl -s q -l quiet -d 'Quiet output'
complete -c k6ctl -l no-color -d 'Disable colors'
complete -c k6ctl -s y -l yes -d 'Skip interactive confirmations'

# Subcommands
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a init -d 'Create initial k6ctl.yaml and update .gitignore'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a doctor -d 'Check local k6, config, CRD and RBAC'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a migrate-config -d 'Convert v1 JSON config to v2 YAML'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a completion -d 'Generate shell completion script'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a run -d 'Deploy a k6 TestRun'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a plan -d 'Show Smart v2 plan without deploying'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a render -d 'Render Kubernetes manifests'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a calibrate -d 'Run short measurement to feed Smart v2'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a ls -d 'List TestRuns'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a list -d 'Alias for ls'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a status -d 'Show TestRun status'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a logs -d 'Show or follow TestRun logs'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a wait -d 'Wait for TestRun completion'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a stop -d 'Stop a running TestRun'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a rm -d 'Delete TestRuns and resources'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a delete -d 'Alias for rm'
complete -c k6ctl -n "not __fish_seen_subcommand_from \$__k6ctl_commands" -a history -d 'Manage local calibration and run history'

# completion shells
complete -c k6ctl -n "__fish_seen_subcommand_from completion" -a "bash zsh fish" -d 'Target shell'

# init & migrate-config
complete -c k6ctl -n "__fish_seen_subcommand_from init" -l force -d 'Overwrite existing k6ctl.yaml'
complete -c k6ctl -n "__fish_seen_subcommand_from migrate-config" -l out -r -F -d 'Destination YAML path'
complete -c k6ctl -n "__fish_seen_subcommand_from migrate-config" -l dry-run -d 'Print without writing'
complete -c k6ctl -n "__fish_seen_subcommand_from migrate-config" -l force -d 'Overwrite existing output file'

# run / plan / render / calibrate
complete -c k6ctl -n "__fish_seen_subcommand_from run" -s w -l wait -d 'Wait for completion'
complete -c k6ctl -n "__fish_seen_subcommand_from run" -s f -l follow -d 'Follow logs (implies --wait)'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -s e -l env -r -d 'Environment variable KEY=VAL'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -l env-file -r -F -d 'Path to .env file'
complete -c k6ctl -n "__fish_seen_subcommand_from run render calibrate" -l env-secret -d 'Mount literal env via ephemeral Secret'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -l env-at-build -d 'Pass non-secret env to k6 inspect/archive'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render" -l parallelism -r -d 'Number of pods or auto'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render" -l smart -d 'Enable Smart v2 calculation'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render" -l no-smart -d 'Disable Smart v2 calculation'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render" -l scale -r -d 'Scale factor for load'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render" -l max-duration -r -d 'Cap scenario duration'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render" -l tolerance -r -d 'SUT degradation tolerance'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render" -l iteration-duration -r -d 'Explicit iteration duration'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -l image -r -d 'Runner image'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -l name -r -d 'Run name'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -l label -r -d 'Extra label k=v'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -l tag -r -d 'Global k6 tag k=v'
complete -c k6ctl -n "__fish_seen_subcommand_from run calibrate wait" -l timeout -r -d 'Wait timeout duration'
complete -c k6ctl -n "__fish_seen_subcommand_from run render wait" -l cleanup -r -a 'on-success always never' -d 'Cleanup policy'
complete -c k6ctl -n "__fish_seen_subcommand_from run render wait" -l keep -d 'Keep resources after completion'
complete -c k6ctl -n "__fish_seen_subcommand_from run calibrate wait" -l stop-on-interrupt -d 'Stop run on SIGINT'
complete -c k6ctl -n "__fish_seen_subcommand_from run" -l dry-run -d 'Render without applying'
complete -c k6ctl -n "__fish_seen_subcommand_from run wait" -l skip-hooks -d 'Skip hooks'
complete -c k6ctl -n "__fish_seen_subcommand_from run plan render calibrate" -l dir -r -d 'Directory for interactive script search'
complete -c k6ctl -n "__fish_seen_subcommand_from plan" -l offline -d 'Skip cluster connectivity'
complete -c k6ctl -n "__fish_seen_subcommand_from render" -l redact -d 'Redact sensitive values'
complete -c k6ctl -n "__fish_seen_subcommand_from calibrate" -l rate -r -d 'Target calibration rate'
complete -c k6ctl -n "__fish_seen_subcommand_from calibrate" -l fraction -r -d 'Fraction of target rate'
complete -c k6ctl -n "__fish_seen_subcommand_from calibrate" -l duration -r -d 'Calibration duration'

# lifecycle commands
complete -c k6ctl -n "__fish_seen_subcommand_from ls list" -l mine -d 'Show only own runs'
complete -c k6ctl -n "__fish_seen_subcommand_from ls list" -l all-namespaces -d 'List across all namespaces'
complete -c k6ctl -n "__fish_seen_subcommand_from ls list" -l stage -r -d 'Filter by stage'
complete -c k6ctl -n "__fish_seen_subcommand_from ls list" -l label -r -d 'Filter by label k=v'
complete -c k6ctl -n "__fish_seen_subcommand_from status" -s w -l watch -d 'Watch status updates'
complete -c k6ctl -n "__fish_seen_subcommand_from status" -l wide -d 'Show node and resource columns'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -s f -l follow -d 'Follow log streams'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l tail -r -d 'Number of tail lines'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l since -r -d 'Only logs newer than duration'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l pod -r -d 'Filter by pod name'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l type -r -a 'runner initializer starter stopper' -d 'Filter by pod role'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l runner -r -d 'Filter by runner index'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l container -r -d 'Container name'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l grep -r -d 'Filter lines matching regex'
complete -c k6ctl -n "__fish_seen_subcommand_from logs" -l timestamps -d 'Include timestamps'
complete -c k6ctl -n "__fish_seen_subcommand_from wait" -s f -l follow -d 'Follow logs while waiting'
complete -c k6ctl -n "__fish_seen_subcommand_from stop" -l force -d 'Force delete runner Jobs'
complete -c k6ctl -n "__fish_seen_subcommand_from rm delete" -l finished -d 'Remove finished runs'
complete -c k6ctl -n "__fish_seen_subcommand_from rm delete" -l older-than -r -d 'Remove runs older than duration'
complete -c k6ctl -n "__fish_seen_subcommand_from rm delete" -l all -d 'Delete all k6ctl resources in namespace'
complete -c k6ctl -n "__fish_seen_subcommand_from rm delete" -l keep-script -d 'Preserve script ConfigMap/PVC'

# history subcommands
complete -c k6ctl -n "__fish_seen_subcommand_from history; and not __fish_seen_subcommand_from ${HISTORY_SUBCOMMANDS.join(' ')}" -a ls -d 'List history records'
complete -c k6ctl -n "__fish_seen_subcommand_from history; and not __fish_seen_subcommand_from ${HISTORY_SUBCOMMANDS.join(' ')}" -a show -d 'Show details of a history record'
complete -c k6ctl -n "__fish_seen_subcommand_from history; and not __fish_seen_subcommand_from ${HISTORY_SUBCOMMANDS.join(' ')}" -a rm -d 'Remove history record(s)'
complete -c k6ctl -n "__fish_seen_subcommand_from history; and not __fish_seen_subcommand_from ${HISTORY_SUBCOMMANDS.join(' ')}" -a export -d 'Export history as JSON'
complete -c k6ctl -n "__fish_seen_subcommand_from history; and not __fish_seen_subcommand_from ${HISTORY_SUBCOMMANDS.join(' ')}" -a import -d 'Import history from JSON'
complete -c k6ctl -n "__fish_seen_subcommand_from history; and __fish_seen_subcommand_from rm" -l all -d 'Remove all history records'
complete -c k6ctl -n "__fish_seen_subcommand_from history; and __fish_seen_subcommand_from import" -l overwrite -d 'Overwrite existing records'
`;
}

export function generateCompletionScript(shell: string): string {
  const normalized = shell.trim().toLowerCase() as CompletionShell;
  if (!SUPPORTED_SHELLS.includes(normalized)) {
    throw new ValidationError(
      `Unsupported shell "${shell}". Expected one of: ${SUPPORTED_SHELLS.join(', ')}.`,
      { hint: 'Run `k6ctl completion bash`, `k6ctl completion zsh`, or `k6ctl completion fish`.' },
    );
  }

  if (normalized === 'bash') return generateBashCompletion();
  if (normalized === 'zsh') return generateZshCompletion();
  return generateFishCompletion();
}

export function registerCompletionCommand(program: Command, deps: ProgramDependencies = {}): void {
  program
    .command('completion <shell>')
    .description('Generate shell completion script (bash, zsh, fish)')
    .action((shell: string, _opts: Record<string, unknown>, cmd: Command) => {
      const globals = extractGlobalFlags(cmd);
      const ctx = initRuntimeContext(globals, { ...deps, skipConfigLoad: true });
      const script = generateCompletionScript(shell);
      ctx.stdout.write(script);
    });
}
