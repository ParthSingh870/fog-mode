import type { AlertKind, RiskEvaluation, RiskLevel } from '../types';

export interface ExplanationContext {
  trainANumber: string;
  trainBNumber: string;
  interchangeStation: string;
  requiredTransferMinutes: number;
  evaluation: RiskEvaluation;
}

// Guidance only. The passenger may already have completed part or all of the transfer.
function postArrivalCautionMinutes(requiredTransferMinutes: number): number {
  return Math.max(30, requiredTransferMinutes);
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

function actionLine(
  level: RiskLevel,
  aAlreadyArrived: boolean,
  missedCertainty?: RiskEvaluation['missedCertainty']
): TemplatedExplanation {
  switch (level) {
    case 'SAFE':
      return aAlreadyArrived
        ? {
            en: 'Transfer progress is unconfirmed; check platform announcements until departure.',
            hinglish: 'Transfer progress confirm nahi hua hai; departure tak platform announcements par dhyaan rakhein.',
          }
        : {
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
      if (missedCertainty === 'ESTIMATED') {
        return {
          en: 'Your connection may have been missed. Arrival is not yet observed while connecting train appears to have departed; verify at the station and check alternatives.',
          hinglish: 'Aapki connecting train shayad chhoot gayi hai. Arrival abhi confirm nahi hua hai jabki agli train nikal chuki dikhti hai; station par check karein aur alternatives dekhein.',
        };
      }
      return {
        en: 'Your connecting train had already departed before your incoming train arrived. Check alternative trains.',
        hinglish: 'Aapki incoming train pahunchne se pehle connecting train nikal chuki thi. Alternative trains check karein.',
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

function formatDepartureOutcomeText(ctx: ExplanationContext): TemplatedExplanation {
  const { evaluation: ev, trainANumber, trainBNumber, interchangeStation } = ctx;
  const arrHm = formatIstHm(ev.etaA?.at);
  const depHm = formatIstHm(ev.etdB?.at);
  const aObserved = ev.etaA?.provenance === 'observed';
  const bObserved = ev.etdB?.provenance === 'observed';
  const etaMs = ev.etaA ? Date.parse(ev.etaA.at) : Number.NaN;
  const etdMs = ev.etdB ? Date.parse(ev.etdB.at) : Number.NaN;
  const timestampsEqual = !Number.isNaN(etaMs) && !Number.isNaN(etdMs) && etaMs === etdMs;

  if (aObserved && bObserved && timestampsEqual) {
    return {
      en: `[${ev.dataLabel}] Both trains (${trainANumber} and ${trainBNumber}) recorded their respective arrival and departure at ${interchangeStation} at ${depHm} IST. Train timings alone cannot confirm whether you boarded. If you did not board ${trainBNumber}, check alternative trains.`,
      hinglish: `[${ev.dataLabel}] Dono trains (${trainANumber} aur ${trainBNumber}) ka arrival aur departure ${interchangeStation} par ek hi samay ${depHm} IST par record hua hai. Sirf train timings se yeh confirm nahi ho sakta ki aap board kar paaye ya nahi. Agar aap ${trainBNumber} mein board nahi kar paaye hain, toh alternative trains check karein.`,
    };
  }

  const aEstimatedProv =
    ev.etaA?.provenance === 'predicted' || ev.etaA?.provenance === 'derived'
      ? ev.etaA.provenance
      : undefined;

  const arrivalClauseEn = aObserved
    ? ` after ${trainANumber} arrived at ${arrHm} IST`
    : aEstimatedProv
      ? ` while ${trainANumber} arrival (${arrHm} IST, ${aEstimatedProv}) is not yet observed`
      : '';
  const arrivalClauseHi = aObserved
    ? ` (${trainANumber} ${arrHm} IST par pahunchi thi)`
    : aEstimatedProv
      ? ` (jabki ${trainANumber} ka ${aEstimatedProv} arrival ${arrHm} IST abhi observe nahi hua hai)`
      : '';

  return {
    en: `[${ev.dataLabel}] Connecting train ${trainBNumber} departed ${interchangeStation} at ${depHm} IST${arrivalClauseEn}. Whether you boarded cannot be verified from train timing data alone. If you did not board ${trainBNumber}, check alternative trains.`,
    hinglish: `[${ev.dataLabel}] Connecting train ${trainBNumber} ${interchangeStation} se ${depHm} IST par nikal chuki hai${arrivalClauseHi}. Train timing data se yeh verify nahi ho sakta ki aap board kar paaye ya nahi. Agar aap ${trainBNumber} mein board nahi kar paaye hain, toh alternative trains check karein.`,
  };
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
    if (ev.reasons.includes('B_DEPARTED_OUTCOME_UNKNOWN')) {
      return formatDepartureOutcomeText(ctx);
    }

    if (ev.reasons.includes('DEPARTURE_DUE_UNCONFIRMED')) {
      return {
        en: `[${ev.dataLabel}] The expected departure time for ${trainBNumber} at ${interchangeStation} has passed. Departure is unconfirmed. Check the station board or ask station staff for the latest update.`,
        hinglish: `[${ev.dataLabel}] ${interchangeStation} par ${trainBNumber} ka expected departure time beet gaya hai. Departure abhi confirm nahi hua hai. Station board dekhein ya station staff se poochhein.`,
      };
    }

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

    if (remMins === 0) {
      return {
        en: `[${ev.dataLabel}] Your incoming train ${trainANumber} arrived at ${arrHm}. ${trainBNumber} departure is due now (${depHm}) and remains unconfirmed. Go now — check your platform immediately and look for alternatives.`,
        hinglish: `[${ev.dataLabel}] Aapki train ${trainANumber} ${arrHm} par pahunch chuki hai. ${trainBNumber} ka departure abhi (${depHm}) due hai aur abhi confirm nahi hua hai. Turant niklein — platform check karein aur alternatives dekhein.`,
      };
    }

    if (remMins < 0) {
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

    if (remMins < postArrivalCautionMinutes(ctx.requiredTransferMinutes) || ev.level !== 'SAFE') {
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

  // Confirmed MISSED: exact positive missed-by chronology (B departed BEFORE A arrived)
  if (ev.level === 'MISSED' && ev.missedCertainty !== 'ESTIMATED') {
    const etaMs = ev.etaA ? Date.parse(ev.etaA.at) : Number.NaN;
    const etdMs = ev.etdB ? Date.parse(ev.etdB.at) : Number.NaN;
    const arrHm = formatIstHm(ev.etaA?.at);
    const depHm = formatIstHm(ev.etdB?.at);
    if (!Number.isNaN(etaMs) && !Number.isNaN(etdMs) && etaMs > etdMs) {
      const missedByText = formatMinutesAndSeconds((etaMs - etdMs) / 60_000);
      return {
        en: `[${ev.dataLabel}] Your connecting train ${trainBNumber} departed ${interchangeStation} at ${depHm}, ${missedByText} before your incoming train ${trainANumber} arrived at ${arrHm}. Check alternative trains.`,
        hinglish: `[${ev.dataLabel}] Aapki connecting train ${trainBNumber} ${interchangeStation} se ${depHm} par nikal chuki thi. Aapki incoming train ${trainANumber} uske ${missedByText} baad ${arrHm} par pahunchi. Ab alternative trains check karein.`,
      };
    }
    const tailMissed = actionLine('MISSED', false, 'CONFIRMED');
    return {
      en: `[${ev.dataLabel}] ${tailMissed.en}`,
      hinglish: `[${ev.dataLabel}] ${tailMissed.hinglish}`,
    };
  }

  // Estimated MISSED: cautious wording without claiming negative "You have -X min"
  if (ev.level === 'MISSED' && ev.missedCertainty === 'ESTIMATED') {
    const etaMs = ev.etaA ? Date.parse(ev.etaA.at) : Number.NaN;
    const etdMs = ev.etdB ? Date.parse(ev.etdB.at) : Number.NaN;
    const arrHm = formatIstHm(ev.etaA?.at);
    const depHm = formatIstHm(ev.etdB?.at);
    const gapLateText =
      !Number.isNaN(etaMs) && !Number.isNaN(etdMs) && etaMs > etdMs
        ? ` (${formatMinutesAndSeconds((etaMs - etdMs) / 60_000)} later)`
        : '';
    const tailEst = actionLine('MISSED', false, 'ESTIMATED');
    return {
      en: `[${ev.dataLabel}] ${trainBNumber} departed ${interchangeStation} at ${depHm}; ${trainANumber} is expected around ${arrHm}${gapLateText}. ${tailEst.en}`,
      hinglish: `[${ev.dataLabel}] ${trainBNumber} ${interchangeStation} se ${depHm} par nikal chuki hai; ${trainANumber} lagbhag ${arrHm}${gapLateText} par pahunchne ki ummeed hai. ${tailEst.hinglish}`,
    };
  }

  // Pre-arrival or CRITICAL with negative raw gap: never claim "You have -4 min"
  if (ev.availableMinutes !== undefined && ev.availableMinutes < 0) {
    const shortBy = formatMinutesAndSeconds(Math.abs(ev.availableMinutes));
    const arrHm = formatIstHm(ev.etaA?.at);
    const depHm = formatIstHm(ev.etdB?.at);
    const tailNeg = actionLine(ev.level, ev.etaA?.provenance === 'observed', ev.missedCertainty);
    return {
      en: `[${ev.dataLabel}] ${trainBNumber} is expected to depart ${interchangeStation} at ${depHm}, ${shortBy} before ${trainANumber} arrives at ${arrHm} (you need ${requiredTransferMinutes} min). ${tailNeg.en}`,
      hinglish: `[${ev.dataLabel}] ${trainBNumber} ${interchangeStation} se ${depHm} par nikalne ki ummeed hai, jo ${trainANumber} ke ${arrHm} arrival se ${shortBy} pehle hai (aapko ${requiredTransferMinutes} min chahiye). ${tailNeg.hinglish}`,
    };
  }

  const aArrived = ev.etaA?.provenance === 'observed' && ev.etdB?.provenance !== 'observed';
  const tail = actionLine(ev.level, aArrived, ev.missedCertainty);

  return {
    en: `[${ev.dataLabel}] ${legAEn} ${legBEn} You have ${availText}; you need ${requiredTransferMinutes} min. ${tail.en}`,
    hinglish: `[${ev.dataLabel}] ${legAHi} ${legBHi} Aapke paas ${availText} hain; aapko ${requiredTransferMinutes} min chahiye. ${tail.hinglish}`,
  };
}

/**
 * Deterministic policy-aware notification copy generator (English & Hinglish).
 * Never presents MISSED_ESTIMATED as confirmed and never claims the passenger boarded on recovery.
 */
export function buildPolicyNotificationText(
  ctx: ExplanationContext & {
    alertKind: AlertKind;
    notifyLevel?: RiskLevel;
    reminderNumber?: number;
  }
): TemplatedExplanation {
  const { evaluation: ev, trainANumber, trainBNumber, interchangeStation, alertKind } = ctx;

  if (alertKind === 'RECOVERY') {
    if (ctx.notifyLevel === 'WATCH' || ev.level === 'WATCH') {
      if (ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN') {
        const depHm = formatIstHm(ev.etdB?.at);
        if (ev.timeUntilDepartureMinutes !== undefined) {
          const remMins = ev.timeUntilDepartureMinutes;
          const remText = formatMinutesAndSeconds(remMins);
          if (remMins === 0) {
            return {
              en: `[${ev.dataLabel}] Update at ${interchangeStation}: ${trainBNumber} departure is due now (${depHm} IST) and remains unconfirmed. Transfer progress is not confirmed — check your platform immediately and look for alternatives.`,
              hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: ${trainBNumber} ka departure abhi (${depHm} IST) due hai aur abhi confirm nahi hua hai. Transfer progress confirm nahi hai — turant platform check karein aur alternatives dekhein.`,
            };
          }
          if (remMins < 0) {
            return {
              en: `[${ev.dataLabel}] Update at ${interchangeStation}: ${trainBNumber} expected departure (${depHm} IST) has passed without observed departure confirmation. Transfer progress is not confirmed — check your platform immediately and look for alternatives.`,
              hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: ${trainBNumber} ka expected departure (${depHm} IST) bina departure confirmation ke beet chuka hai. Transfer progress confirm nahi hai — turant platform check karein aur alternatives dekhein.`,
            };
          }
          if (remMins < postArrivalCautionMinutes(ctx.requiredTransferMinutes)) {
            return {
              en: `[${ev.dataLabel}] Update at ${interchangeStation}: your connection between ${trainANumber} and ${trainBNumber} has improved since the earlier warning, while only ${remText} remain before expected ${depHm} IST departure and transfer progress is unconfirmed. Check your platform immediately and proceed promptly.`,
              hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: pichle warning ke baad ${trainANumber} aur ${trainBNumber} ka connection pehle se behtar hua hai, lekin ${depHm} IST expected departure mein sirf ${remText} bache hain aur transfer progress confirm nahi hai. Turant platform check karein aur jaldi niklein.`,
            };
          }
          return {
            en: `[${ev.dataLabel}] Update at ${interchangeStation}: your connection between ${trainANumber} and ${trainBNumber} has improved since the earlier warning (${remText} remaining until expected ${depHm} IST departure). The transfer is still tight and progress is not confirmed — continue monitoring both trains and check platform updates.`,
            hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: pichle warning ke baad ${trainANumber} aur ${trainBNumber} ka connection pehle se behtar hua hai (${depHm} IST expected departure mein ${remText} bache hain). Transfer abhi bhi tight hai aur progress confirm nahi hai — dono trains aur platform updates par nazar rakhein.`,
          };
        }
        return {
          en: `[${ev.dataLabel}] Update at ${interchangeStation}: your connection between ${trainANumber} and ${trainBNumber} has improved since the earlier warning, while physical transfer progress remains unconfirmed. The transfer is still tight — continue monitoring both trains and check platform updates.`,
          hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: pichle warning ke baad ${trainANumber} aur ${trainBNumber} ka connection pehle se behtar hua hai, lekin transfer progress confirm nahi hai. Transfer abhi bhi tight hai — dono trains aur platform updates par nazar rakhein.`,
        };
      }

      return {
        en: `[${ev.dataLabel}] Your connection between ${trainANumber} and ${trainBNumber} at ${interchangeStation} has improved since the earlier warning. The transfer is still tight. Continue monitoring both trains and check platform updates.`,
        hinglish: `[${ev.dataLabel}] ${interchangeStation} par ${trainANumber} aur ${trainBNumber} ka connection pichle warning ke baad pehle se behtar hua hai. Transfer abhi bhi tight hai. Dono trains aur platform updates par nazar rakhein.`,
      };
    }

    if (ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN') {
      const depHm = formatIstHm(ev.etdB?.at);
      if (ev.timeUntilDepartureMinutes !== undefined) {
        const remMins = ev.timeUntilDepartureMinutes;
        const remText = formatMinutesAndSeconds(remMins);
        if (remMins === 0) {
          return {
            en: `[${ev.dataLabel}] Update at ${interchangeStation}: ${trainBNumber} departure is due now (${depHm} IST) and remains unconfirmed. Transfer progress is not confirmed — check your platform immediately and look for alternatives.`,
            hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: ${trainBNumber} ka departure abhi (${depHm} IST) due hai aur abhi confirm nahi hua hai. Transfer progress confirm nahi hai — turant platform check karein aur alternatives dekhein.`,
          };
        }
        if (remMins < 0) {
          return {
            en: `[${ev.dataLabel}] Update at ${interchangeStation}: ${trainBNumber} expected departure (${depHm} IST) has passed without observed departure confirmation. Transfer progress is not confirmed — check your platform immediately and look for alternatives.`,
            hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: ${trainBNumber} ka expected departure (${depHm} IST) bina departure confirmation ke beet chuka hai. Transfer progress confirm nahi hai — turant platform check karein aur alternatives dekhein.`,
          };
        }
        if (remMins < postArrivalCautionMinutes(ctx.requiredTransferMinutes)) {
          return {
            en: `[${ev.dataLabel}] Update at ${interchangeStation}: ${trainBNumber} departure is expected at ${depHm} IST, easing the original transfer gap, but only ${remText} remain before departure and transfer progress is unconfirmed. Check your platform immediately and proceed promptly.`,
            hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: ${trainBNumber} ab ${depHm} IST par nikalne ki ummeed hai jisse original transfer gap behtar hua hai, lekin departure mein ab sirf ${remText} bache hain aur transfer progress confirm nahi hai. Turant platform check karein aur jaldi pahunchein.`,
          };
        }
        return {
          en: `[${ev.dataLabel}] Update at ${interchangeStation}: the transfer gap between ${trainANumber} and ${trainBNumber} has eased (${remText} remaining until expected ${depHm} IST departure; transfer progress is not confirmed). Continue monitoring platform announcements.`,
          hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: ${trainANumber} aur ${trainBNumber} ke beech original transfer gap behtar hua hai (${depHm} IST expected departure mein abhi ${remText} bache hain; transfer progress confirm nahi hai). Platform announcements par dhyaan rakhein.`,
        };
      }
      return {
        en: `[${ev.dataLabel}] Update at ${interchangeStation}: the original transfer gap between ${trainANumber} and ${trainBNumber} has eased, while physical transfer progress remains unconfirmed. Check platform announcements until departure.`,
        hinglish: `[${ev.dataLabel}] ${interchangeStation} par update: ${trainANumber} aur ${trainBNumber} ke beech original transfer gap behtar hua hai, lekin transfer progress abhi confirm nahi hai. Departure tak platform announcements dekhte rahein.`,
      };
    }

    return {
      en: `[${ev.dataLabel}] Confirmed connection update at ${interchangeStation}: risk between ${trainANumber} and ${trainBNumber} has recovered to SAFE. Continue monitoring platform announcements until departure.`,
      hinglish: `[${ev.dataLabel}] ${interchangeStation} par confirmed update: ${trainANumber} aur ${trainBNumber} ka connection ab SAFE zone mein aa gaya hai. Departure tak platform announcements par dhyaan rakhein.`,
    };
  }

  if (alertKind === 'ESTIMATED_MISSED_CLEARED') {
    return {
      en: `[${ev.dataLabel}] Earlier estimated missed status for ${trainANumber} -> ${trainBNumber} at ${interchangeStation} has been cleared by newer updates (transfer outcome not assumed). Check your current station timing.`,
      hinglish: `[${ev.dataLabel}] ${interchangeStation} par ${trainANumber} -> ${trainBNumber} ke liye pehle wala estimated missed alert naye updates se clear ho gaya hai. Station par apna current timing aur platform check karein.`,
    };
  }

  if (alertKind === 'UNKNOWN_NOTICE') {
    if (ev.reasons.includes('B_DEPARTED_OUTCOME_UNKNOWN') ||
        ev.reasons.includes('DEPARTURE_DUE_UNCONFIRMED')) {
      return buildExplanation(ctx);
    }

    return {
      en: `[${ev.dataLabel}] Connection status between ${trainANumber} and ${trainBNumber} at ${interchangeStation} is temporarily UNKNOWN due to incomplete or stale railway data. Do not assume it is safe.`,
      hinglish: `[${ev.dataLabel}] ${interchangeStation} par ${trainANumber} aur ${trainBNumber} ke connection ki sthiti abhi UNKNOWN hai kyunki live railway data adhura ya purana hai. Isse safe na maanein.`,
    };
  }

  if (alertKind === 'REMINDER') {
    const base = buildExplanation(ctx);
    const nLabel = ctx.reminderNumber ? ` #${ctx.reminderNumber}` : '';
    return {
      en: `[REMINDER${nLabel}] ${base.en}`,
      hinglish: `[REMINDER${nLabel}] ${base.hinglish}`,
    };
  }

  return buildExplanation(ctx);
}

function formatProvenanceEventLine(
  kind: 'arrival' | 'departure',
  trainNumber: string,
  point: RiskEvaluation['etaA'],
  scheduledIso: string | undefined,
  lang: 'en' | 'hinglish'
): string {
  const nounEn = kind === 'arrival' ? 'Arrival' : 'Departure';
  const nounHi = kind === 'arrival' ? 'Arrival' : 'Departure';

  if (!point) {
    if (scheduledIso) {
      const hm = formatIstHm(scheduledIso);
      return lang === 'hinglish'
        ? `Scheduled ${nounHi} (${trainNumber}): ${hm} IST (no live tracking)`
        : `Scheduled ${nounEn} (${trainNumber}): ${hm} IST (no live tracking)`;
    }
    return lang === 'hinglish'
      ? `${nounHi} (${trainNumber}): unavailable`
      : `${nounEn} (${trainNumber}): unavailable`;
  }

  const hm = formatIstHm(point.at);
  switch (point.provenance) {
    case 'observed':
      return `Actual ${lang === 'hinglish' ? nounHi : nounEn} (${trainNumber}): ${hm} IST (observed)`;
    case 'predicted':
      return `Expected ${lang === 'hinglish' ? nounHi : nounEn} (${trainNumber}): ${hm} IST (predicted)`;
    case 'derived':
      return `Estimated ${lang === 'hinglish' ? nounHi : nounEn} (${trainNumber}): ${hm} IST (derived)`;
    case 'scheduled':
      return `Scheduled ${lang === 'hinglish' ? nounHi : nounEn} (${trainNumber}): ${hm} IST (no live tracking)`;
  }
}

function formatFreshnessSummary(ev: RiskEvaluation, lang: 'en' | 'hinglish'): string {
  const updatedA = ev.sourceUpdatedAtA ? formatIstHm(ev.sourceUpdatedAtA) : 'unknown';
  const updatedB = ev.sourceUpdatedAtB ? formatIstHm(ev.sourceUpdatedAtB) : 'unknown';
  const ages = [ev.ageMinutesA, ev.ageMinutesB]
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .map((v) => `${Math.max(0, Math.round(v))} min`);
  if (lang === 'hinglish') {
    const ageText = ages.length > 0 ? ` (${ages.join('/')} pehle)` : '';
    return `Freshness: A ${updatedA}, B ${updatedB} IST${ageText}`;
  }
  const ageText = ages.length > 0 ? ` (${ages.join('/')} ago)` : '';
  return `Freshness: A ${updatedA}, B ${updatedB} IST${ageText}`;
}

/**
 * Rich, bounded, deterministic Telegram notification formatter (English & Hinglish).
 * Uses provenance-accurate event labels, never shows negative available time for missed
 * connections, includes both train numbers, station, transfer times, risk level, freshness,
 * and LIVE/RECORDED/SIMULATED label. Never includes secrets or chat IDs.
 */
export function formatTelegramAlertText(
  ctx: ExplanationContext & {
    alertKind: AlertKind;
    notifyLevel?: RiskLevel;
    language?: 'en' | 'hinglish';
    reminderNumber?: number;
  }
): string {
  const lang = ctx.language ?? 'en';
  const ev = ctx.evaluation;
  const policyCopy = buildPolicyNotificationText(ctx);
  const bodyAction = lang === 'hinglish' ? policyCopy.hinglish : policyCopy.en;

  const lineA = formatProvenanceEventLine(
    'arrival',
    ctx.trainANumber,
    ev.etaA,
    ev.scheduledArrivalA,
    lang
  );
  const lineB = formatProvenanceEventLine(
    'departure',
    ctx.trainBNumber,
    ev.etdB,
    ev.scheduledDepartureB,
    lang
  );

  let transferLine: string;
  const etaMs = ev.etaA ? Date.parse(ev.etaA.at) : Number.NaN;
  const etdMs = ev.etdB ? Date.parse(ev.etdB.at) : Number.NaN;

  if (ev.level === 'MISSED' && !Number.isNaN(etaMs) && !Number.isNaN(etdMs) && etaMs > etdMs) {
    const missedText = formatMinutesAndSeconds((etaMs - etdMs) / 60_000);
    if (ev.missedCertainty === 'ESTIMATED') {
      transferLine =
        lang === 'hinglish'
          ? `Estimated missed by: ${missedText} | Required: ${ctx.requiredTransferMinutes} min`
          : `Estimated Missed by: ${missedText} | Required: ${ctx.requiredTransferMinutes} min`;
    } else {
      transferLine = `Missed by: ${missedText} | Required: ${ctx.requiredTransferMinutes} min`;
    }
  } else if (
    ev.transferState === 'ARRIVED_PROGRESS_UNKNOWN' &&
    ev.timeUntilDepartureMinutes !== undefined
  ) {
    const remStr =
      ev.timeUntilDepartureMinutes > 0
        ? `${formatMinutesAndSeconds(ev.timeUntilDepartureMinutes)} left before departure`
        : ev.timeUntilDepartureMinutes === 0
          ? lang === 'hinglish'
            ? 'Departure abhi due hai (unconfirmed)'
            : 'Departure due now (unconfirmed)'
          : `Departure overdue by ${formatMinutesAndSeconds(Math.abs(ev.timeUntilDepartureMinutes))}`;
    const gapStr =
      ev.availableMinutes !== undefined && ev.availableMinutes >= 0
        ? ` (original gap ${formatMinutesAndSeconds(ev.availableMinutes)})`
        : '';
    transferLine =
      lang === 'hinglish'
        ? `Remaining: ${remStr}${gapStr} | Required: ${ctx.requiredTransferMinutes} min`
        : `Remaining Time: ${remStr}${gapStr} | Required: ${ctx.requiredTransferMinutes} min`;
  } else if (ev.availableMinutes !== undefined && ev.availableMinutes < 0) {
    const shortStr = formatMinutesAndSeconds(Math.abs(ev.availableMinutes));
    transferLine =
      lang === 'hinglish'
        ? `Transfer gap: 0 min (${shortStr} late) | Required: ${ctx.requiredTransferMinutes} min`
        : `Transfer Gap: 0 min (arrives ${shortStr} after departure) | Required: ${ctx.requiredTransferMinutes} min`;
  } else {
    const availStr =
      ev.availableMinutes !== undefined ? formatMinutesAndSeconds(ev.availableMinutes) : 'unknown';
    transferLine =
      lang === 'hinglish'
        ? `Available: ${availStr} | Required: ${ctx.requiredTransferMinutes} min`
        : `Available Transfer: ${availStr} | Required: ${ctx.requiredTransferMinutes} min`;
  }

  const riskBadge =
    ev.level === 'MISSED' && ev.missedCertainty
      ? `${ev.level} (${ev.missedCertainty})`
      : ev.level;

  const header =
    ctx.alertKind === 'RECOVERY' && (ctx.notifyLevel === 'WATCH' || ev.level === 'WATCH')
      ? `FOG MODE CONNECTION IMPROVED [${ev.dataLabel}]`
      : ctx.alertKind === 'RECOVERY'
        ? `FOG MODE RECOVERY [${ev.dataLabel}]`
        : ctx.alertKind === 'REMINDER'
          ? `FOG MODE REMINDER #${ctx.reminderNumber ?? 1} [${ev.dataLabel}]`
          : `FOG MODE ALERT: ${riskBadge} [${ev.dataLabel}]`;

  const freshness = formatFreshnessSummary(ev, lang);

  if (lang === 'hinglish') {
    return [
      header,
      `Trains: ${ctx.trainANumber} -> ${ctx.trainBNumber} @ ${ctx.interchangeStation}`,
      lineA,
      lineB,
      transferLine,
      `Risk: ${riskBadge}`,
      freshness,
      '',
      bodyAction,
    ].join('\n');
  }

  return [
    header,
    `Trains: ${ctx.trainANumber} -> ${ctx.trainBNumber} @ ${ctx.interchangeStation}`,
    lineA,
    lineB,
    transferLine,
    `Risk Level: ${riskBadge}`,
    freshness,
    '',
    bodyAction,
  ].join('\n');
}
