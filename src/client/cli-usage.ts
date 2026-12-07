export const environmentUsage = `Usage: putered environments create [--template <preset-id|general>] [--network internet|disabled] [--persistence full|workspace|workspace-and-dependencies|none|custom] [--include <guest-path>] [--exclude <guest-path>] [--json]
       putered environments exec <id> [--json] -- <quoted shell command>
       putered environments describe <id>
Defaults: persistence and network come from putered.config.json. Custom paths are repeatable.`;

export const presetUsage = `Usage:
  putered presets upload <image.oci.tar> --name <name> [--json]
  putered presets capture <environment-id> --name <name> [--json]
  putered presets list [--json]
  putered presets inspect <preset-id> [--json]
  putered presets download <preset-id> --output <archive.tar> [--json]

Persistence is chosen at environment creation with the top-level persistence option.
Captures contain resumable selected state; persistence: none does not retain snapshots.
Output shows actual stored bytes. Legacy --mode state
accepts repeatable --workspace/--home selections. Downloads never overwrite files.
Configure PUTERED_API_KEY from the Putered console.`;
