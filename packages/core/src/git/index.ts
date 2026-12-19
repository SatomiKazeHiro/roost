export type {
  UpdateStatus,
  GitError,
  GitErrorKind,
  GitCommitRef,
  RepoStatus,
  GitLogEntry,
  UpdateReport,
  UpdateReportEntry,
  PullOutcome,
  PullResult,
  PullRewrite,
  UpstreamScope,
  UpstreamBaseline,
  UpstreamTracking,
  UpstreamAlertLike,
  ScannedRepo,
  ScanResult,
} from './types.ts'
/* 运行期权威数组（不是类型）：让「集合相等」类的用例能枚举取值，也让它们成为
   server / web 唯一的那一份。类型仍从它们推出来，见 `types.ts` / `fetch.ts`。 */
export { UPDATE_STATUSES, GIT_ERROR_KINDS } from './types.ts'
export { Scheduler, defaultScheduler, type SchedulerOptions } from './scheduler.ts'
export {
  runGit,
  probe,
  toGitError,
  gitSpawnCount,
  resetGitSpawnCount,
  recentCommands,
  clearCommandLog,
  setCommandObserver,
  DEFAULT_TIMEOUT_MS,
  type CommandLogEntry,
  type CommandObserver,
  type GitResult,
  type RunOptions,
} from './runner.ts'
export { classifyError } from './errors.ts'
export {
  resolveBaseline,
  trackingFromFacts,
  sameScope,
  type BaselineSources,
} from './upstream.ts'
export {
  deriveAlternativeRemote,
  fetchRemote,
  fetchWithFallback,
  fallbackTimeoutMs,
  withOtherRouteHint,
  composeFetchFailure,
  fetchRefspec,
  FETCH_REFSPEC,
  REMOTE_TRANSPORTS,
  type FetchAttempt,
  type FetchExecutor,
  type FetchRemoteOptions,
  type FetchRemoteResult,
  type FetchWithFallbackOptions,
  type FetchWithFallbackResult,
  type RemoteTransport,
} from './fetch.ts'
export {
  getRepoStatus,
  getRepoStatuses,
  getRemoteUrl,
  readRemoteUrl,
  deriveStatus,
  parseDirtyCount,
  type StatusOptions,
  type StatusProfile,
  type DeriveInput,
} from './status.ts'
export {
  readRepoStatus,
  readRepoStatuses,
  type ReadStatusOptions,
  type RepoFacts,
  type WorktreeFacts,
  type DivergenceFacts,
  type CommitFacts,
} from './inspect/index.ts'
export { readRepoFacts } from './inspect/via-lib.ts'
export { readWorktree, readDivergence, readUpstreamTipCommit } from './inspect/via-cli.ts'
export {
  getLog,
  parseGitLog,
  analyzeUpdates,
  type LogOptions,
} from './log.ts'
export { scanDirectory, type ScanOptions } from './scan.ts'
export { readReadme, readmeStamp, README_NAMES, type ReadmeResult } from './readme.ts'
export {
  findLogo,
  chooseLogo,
  scoreLogo,
  explicitLogo,
  isPreviewish,
  isImagePath,
  readmeImages,
  normalizeLogoRef,
  LOGO_MAX_BYTES,
  type LogoPick,
  type LogoCandidate,
} from './logo.ts'
export { detectProjectType, TYPE_RULES, type TypeRule } from './project-type.ts'
export { pullRepo, type PullOptions } from './pull.ts'
