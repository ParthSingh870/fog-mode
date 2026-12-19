/**
 * Tunable Phase 4A alert-policy heuristics (project heuristics, not official railway standards).
 */
export const POLICY_CONFIG = {
  /** Number of consecutive fresh evaluations required to confirm WATCH, AT_RISK, or recovery. */
  watchConfirmationsRequired: 2,
  atRiskConfirmationsRequired: 2,
  recoveryConfirmationsRequired: 2,

  /** Ordinary cooldown (minutes) per journey and severity level (higher severity bypasses cooldown). */
  cooldownMinutes: 15,

  /** CRITICAL reminder offsets measured from the original successful channel delivery in episode. */
  firstCriticalReminderMinutes: 5,
  secondCriticalReminderMinutes: 10,
  maxCriticalRemindersPerEpisode: 2,

  /** Interchange horizon (minutes) below which an UNKNOWN notice may still be emitted once. */
  unknownNoticeInterchangeWindowMinutes: 90,

  /** Dedicated cooldown (minutes) before emitting another UNKNOWN_NOTICE after a prior outage notice. */
  unknownCooldownMinutes: 30,

  /** Monitoring window extension after latest trustworthy connecting departure (minutes). */
  maxMonitoringWindowAfterDepartureMinutes: 180,
  /** Maximum amount by which an unconfirmed prediction may extend scheduled departure (minutes). */
  maxPredictionExtensionMinutes: 720,
  /** Absolute maximum lifetime from journey creation when departure times are missing (hours). */
  absoluteFallbackMonitoringHours: 48,
} as const;

export type PolicyConfig = {
  watchConfirmationsRequired: number;
  atRiskConfirmationsRequired: number;
  recoveryConfirmationsRequired: number;
  cooldownMinutes: number;
  firstCriticalReminderMinutes: number;
  secondCriticalReminderMinutes: number;
  maxCriticalRemindersPerEpisode: number;
  unknownNoticeInterchangeWindowMinutes: number;
  unknownCooldownMinutes: number;
  maxMonitoringWindowAfterDepartureMinutes: number;
  maxPredictionExtensionMinutes: number;
  absoluteFallbackMonitoringHours: number;
};
