import type { RiskEvaluation, RiskLevel } from '../types';

export interface ExplanationContext {
  trainANumber: string;
  trainBNumber: string;
  interchangeStation: string;
  requiredTransferMinutes: number;
  evaluation: RiskEvaluation;
}

export interface TemplatedExplanation {
  en: string;
  hinglish: string;
}

/**
 * Formats a minute duration cleanly into human-readable minutes and seconds (e.g. "40 min 55 s").
 * Used ONLY for display text, never for risk classification.
 */
export function formatMinutesAndSeconds(minutes: number): string {
  const totalSeconds = Math.round(Math.abs(minutes) * 60);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  const sign = minutes < 0 && totalSeconds > 0 ? '-' : '';
  if (secs === 0) return `${sign}${mins} min`;
  return `${sign}${mins} min ${secs} s`;
}

function computeDelayMinutes(scheduledIso?: string, actualIso?: string): number | undefined {
  if (!scheduledIso || !actualIso) return undefined;
  const s = Date.parse(scheduledIso);
  const a = Date.parse(actualIso);
  if (Number.isNaN(s) || Number.isNaN(a)) return undefined;
  return Math.round((a - s) / 60_000);
}

function actionLine(level: RiskLevel, aAlreadyArrived: boolean): TemplatedExplanation {
  switch (level) {
    case 'SAFE':
      return {
        en: 'Connection looks comfortable right now.',
        hinglish: 'Abhi connection aaram se milne ki umeed hai.',
      };
    case 'WATCH':
      return {
        en: 'Keep watching updates.',
        hinglish: 'Updates par nazar rakhein.',
      };
    case 'AT_RISK':
      return {
        en: 'Transfer buffer is tight. Prepare to move quickly and check alternatives.',
        hinglish: 'Transfer ka samay kam hai. Tezi se nikalne ke liye taiyar rahein aur alternatives dekhein.',
      };
    case 'CRITICAL':
      return aAlreadyArrived
        ? {
            en: 'Go now — rush to your connecting platform immediately and check backup trains.',
            hinglish: 'Turant niklein — seedha agli train ke platform par jaayein aur backup trains dekhein.',
          }
        : {
            en: 'Connection is unlikely with your transfer time. Check alternative trains now.',
            hinglish: 'Aapke transfer samay ke saath connection mushkil hai. Abhi alternative trains dekhein.',
          };
    case 'MISSED':
      return {
        en: 'Connecting train has already departed after your arrival. Check alternative trains.',
        hinglish: 'Aapke pahunchne se pehle connecting train nikal chuki hai. Alternative trains dekhein.',
      };
    case 'UNKNOWN':
      return {
        en: 'Cannot confirm connection safety right now. Do not assume it is safe.',
        hinglish: 'Abhi connection ki sthiti confirm nahi ho paa rahi hai. Isse safe na maanein.',
      };
  }
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function formatIstHm(iso: string | undefined): string {
  if (!iso) return 'unknown time';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'unknown time';
  const d = new Date(ms + IST_OFFSET_MS);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Deterministic English and Hinglish message templates (no LLM).
 * Explains what both trains are doing, exact available vs required time, and next action.
 * When Train A has already arrived in live mode, reports time remaining until departure
 * rather than presenting the original pre-arrival connection gap as currently available.
 */
export function buildExplanation(ctx: ExplanationContext): TemplatedExplanation {
  const { evaluation: ev, trainANumber, trainBNumber, interchangeStation, requiredTransferMinutes } = ctx;

  if (ev.level === 'UNKNOWN') {
    const reasonHintEn = ev.reasons.includes('STALE_DATA')
      ? 'Railway feed is stale.'
      : ev.reasons.includes('MISSING_SOURCE_FRESHNESS')
        ? 'Railway feed timestamp is missing; freshness cannot be verified.'
        : ev.reasons.includes('FUTURE_SOURCE_TIMESTAMP') ||
            ev.reasons.includes('INVALID_FUTURE_OBSERVED_EVENT')
          ? 'Railway timestamp appears inconsistent or in the future.'
          : ev.reasons.includes('MIXED_DATA_LABELS') || ev.reasons.includes('DATA_MODE_MISMATCH')
            ? 'Data sources do not match the journey mode.'
            : ev.reasons.includes('API_BUDGET_PROTECTED')
              ? 'Live railway updates are temporarily paused to protect API quota.'
              : ev.reasons.includes('NOT_TRACKED_YET')
                ? 'One or both trains only have scheduled times without live tracking yet.'
                : ev.reasons.includes('TRAIN_A_CANCELLED') || ev.reasons.includes('TRAIN_B_CANCELLED')
                  ? 'One or both trains are reported cancelled or terminated.'
                  : ev.reasons.includes('EXPIRED_PREDICTION')
                    ? `Predicted timing has expired without an observed update.`
                    : ev.reasons.includes('B_DEPARTED_OUTCOME_UNKNOWN')
                      ? `${trainBNumber} has already departed ${interchangeStation} after ${trainANumber} arrived; transfer outcome cannot be confirmed.`
                      : 'Live arrival or departure times are incomplete.';

    const reasonHintHi = ev.reasons.includes('STALE_DATA')
      ? 'Railway update purana (stale) hai.'
      : ev.reasons.includes('MISSING_SOURCE_FRESHNESS')
        ? 'Railway update ka timestamp missing hai; data ki taazgi verify nahi ho sakti.'
        : ev.reasons.includes('FUTURE_SOURCE_TIMESTAMP') ||
            ev.reasons.includes('INVALID_FUTURE_OBSERVED_EVENT')
          ? 'Railway timestamp aage ke samay ka ya inconsistent dikh raha hai.'
          : ev.reasons.includes('MIXED_DATA_LABELS') || ev.reasons.includes('DATA_MODE_MISMATCH')
            ? 'Data source journey mode se match nahi kar raha hai.'
            : ev.reasons.includes('API_BUDGET_PROTECTED')
              ? 'API quota bachane ke liye live updates abhi roke gaye hain.'
              : ev.reasons.includes('NOT_TRACKED_YET')
                ? 'Ek ya dono trains ke sirf scheduled times hain, live tracking abhi shuru nahi hui.'
                : ev.reasons.includes('TRAIN_A_CANCELLED') || ev.reasons.includes('TRAIN_B_CANCELLED')
                  ? 'Ek ya dono trains cancelled ya terminated batayi gayi hain.'
                  : ev.reasons.includes('EXPIRED_PREDICTION')
                    ? `Predicted samay beet chuka hai aur observed update nahi aaya.`
                    : ev.reasons.includes('B_DEPARTED_OUTCOME_UNKNOWN')
                      ? `${trainBNumber} ${interchangeStation} se nikal chuki hai aur ${trainANumber} pehle pahunchi thi; outcome confirm nahi hai.`
                      : 'Live arrival ya departure samay adhura hai.';

    const tail = actionLine('UNKNOWN', false);
    return {
      en: `[${ev.dataLabel}] ${reasonHintEn} ${tail.en}`,
      hinglish: `[${ev.dataLabel}] ${reasonHintHi} ${tail.hinglish}`,
    };
  }

  // Post-arrival live guidance: show time remaining before Train B departure, NEVER the historical gap as remaining time.
  if (
    ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN' &&
    ev.timeUntilDepartureMinutes !== undefined
  ) {
    const arrHm = formatIstHm(ev.etaA?.at);
    const depHm = formatIstHm(ev.etdB?.at);
    const remMins = ev.timeUntilDepartureMinutes;
    const remText = formatMinutesAndSeconds(remMins);
    const depLabelEn = ev.etdB?.provenance === 'observed' ? 'departed' : 'expected to depart';

    if (remMins <= 0) {
      return {
        en: `[${ev.dataLabel}] Your incoming train ${trainANumber} arrived at ${arrHm}. ${trainBNumber} expected departure (${depHm}) has passed without observed departure confirmation. Go now — check your platform immediately and look for alternatives.`,
        hinglish: `[${ev.dataLabel}] Aapki train ${trainANumber} ${arrHm} par pahunch chuki hai. ${trainBNumber} ka expected departure (${depHm}) beet chuka hai, par departure confirm nahi hua hai. Turant niklein — platform check karein aur alternatives dekhein.`,
      };
    }

    if (ev.level === 'CRITICAL') {
      return {
        en: `[${ev.dataLabel}] Your incoming train ${trainANumber} arrived at ${arrHm}. Your connecting train ${trainBNumber} is ${depLabelEn} at ${depHm}. Only ${remText} remain before expected departure. Go now — check your platform immediately and proceed promptly.`,
        hinglish: `[${ev.dataLabel}] Aapki train ${trainANumber} ${arrHm} par pahunch chuki hai. Agli train ${trainBNumber} ${depHm} par nikalne ki ummeed hai. Ab sirf ${remText} bache hain. Turant niklein — platform check karein aur jaldi pahunchein.`,
      };
    }

    if (remMins < 30 || ev.level !== 'SAFE') {
      return {
        en: `[${ev.dataLabel}] Your incoming train ${trainANumber} arrived at ${arrHm}. Your connecting train ${trainBNumber} is ${depLabelEn} at ${depHm}. Only ${remText} remain before expected departure. If you have not completed your transfer, check your platform and proceed promptly.`,
        hinglish: `[${ev.dataLabel}] Aapki train ${trainANumber} ${arrHm} par pahunch chuki hai. Agli train ${trainBNumber} ${depHm} par nikalne ki ummeed hai. Ab sirf ${remText} bache hain. Agar aapne transfer poora nahi kiya hai, toh turant platform check karein aur jaldi niklein.`,
      };
    }

    return {
      en: `[${ev.dataLabel}] Your incoming train ${trainANumber} arrived at ${arrHm}. Your connecting train ${trainBNumber} is ${depLabelEn} at ${depHm} (${remText} remaining; transfer progress not confirmed).`,
      hinglish: `[${ev.dataLabel}] Aapki train ${trainANumber} ${arrHm} par pahunch chuki hai. Agli train ${trainBNumber} ${depHm} par nikalne ki ummeed hai (abhi ${remText} bache hain; transfer progress confirm nahi hai).`,
    };
  }

  const delayA = computeDelayMinutes(ev.scheduledArrivalA, ev.etaA?.at);
  const delayB = computeDelayMinutes(ev.scheduledDepartureB, ev.etdB?.at);

  const legAEn =
    delayA !== undefined && delayA > 1
      ? `${trainANumber} reaches ${interchangeStation} about ${delayA} min late.`
      : delayA !== undefined && delayA < -1
        ? `${trainANumber} reaches ${interchangeStation} about ${Math.abs(delayA)} min early.`
        : `${trainANumber} is near schedule at ${interchangeStation}.`;

  const legBEn =
    delayB !== undefined && delayB > 1
      ? `${trainBNumber} also runs about ${delayB} min late.`
      : `${trainBNumber} is near scheduled departure.`;

  const legAHi =
    delayA !== undefined && delayA > 1
      ? `${trainANumber} ${interchangeStation} lagbhag ${delayA} min late pahunch rahi hai.`
      : delayA !== undefined && delayA < -1
        ? `${trainANumber} ${interchangeStation} lagbhag ${Math.abs(delayA)} min jaldi pahunch rahi hai.`
        : `${trainANumber} ${interchangeStation} par lagbhag samay par hai.`;

  const legBHi =
    delayB !== undefined && delayB > 1
      ? `${trainBNumber} bhi lagbhag ${delayB} min late hai.`
      : `${trainBNumber} apne scheduled samay ke aas-paas hai.`;

  const availText =
    ev.availableMinutes !== undefined ? formatMinutesAndSeconds(ev.availableMinutes) : 'unknown';
  const aArrived = ev.etaA?.provenance === 'observed' && ev.etdB?.provenance !== 'observed';
  const tail = actionLine(ev.level, aArrived);

  return {
    en: `[${ev.dataLabel}] ${legAEn} ${legBEn} You have ${availText}; you need ${requiredTransferMinutes} min. ${tail.en}`,
    hinglish: `[${ev.dataLabel}] ${legAHi} ${legBHi} Aapke paas ${availText} hain; aapko ${requiredTransferMinutes} min chahiye. ${tail.hinglish}`,
  };
}
