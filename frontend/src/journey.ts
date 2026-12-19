import type { CreateJourneyInput } from '../../backend/services/journeyService';
import type { DataLabel, ProfilePreset } from '../../shared/types';

export interface FormValues {
  trainANumber: string;
  trainADate: string;
  trainBNumber: string;
  trainBDate: string;
  interchangeStation: string;
  destinationStation: string;
  profilePreset: ProfilePreset;
  customMinutes: string;
}

export const blank: FormValues = {
  trainANumber: '', trainADate: '', trainBNumber: '', trainBDate: '',
  interchangeStation: '', destinationStation: '', profilePreset: 'luggage', customMinutes: '',
};

export const demo: FormValues = {
  ...blank, trainANumber: '99201', trainBNumber: '99202',
  trainADate: '2026-12-17', trainBDate: '2026-12-17', interchangeStation: 'PNBE',
};

export type Errors = Partial<Record<keyof FormValues, string>>;

export function continuousDemo(now = new Date(), alternatives = false): FormValues {
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  return { ...demo, trainADate: today, trainBDate: today, destinationStation: alternatives ? 'NDLS' : '' };
}

export const stationName = (code: string) => code === 'PNBE' ? 'Patna Junction (PNBE)' :
  code === 'NDLS' ? 'New Delhi (NDLS)' : code;

function validDate(value: string) {
  const date = new Date(value + 'T00:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000') &&
    Number.isFinite(date.valueOf()) && date.toISOString().startsWith(value);
}

export function prepare(values: FormValues, dataMode: DataLabel):
  { errors: Errors } | { input: CreateJourneyInput } {
  const errors: Errors = {};
  const trainANumber = values.trainANumber.trim();
  const trainBNumber = values.trainBNumber.trim();
  const interchangeStation = values.interchangeStation.trim().toUpperCase();
  const destinationStation = values.destinationStation.trim().toUpperCase();
  const { trainADate, trainBDate, profilePreset, customMinutes } = values;
  const trainHint = 'Enter 3–10 digits (0–9) without spaces or symbols.';
  const trainNumber = /^[0-9]{3,10}$/;
  if (!trainNumber.test(trainANumber)) errors.trainANumber = trainHint;
  if (!trainNumber.test(trainBNumber)) errors.trainBNumber = trainHint;
  if (!validDate(trainADate)) errors.trainADate = 'Choose a valid start date.';
  if (!validDate(trainBDate)) errors.trainBDate = 'Choose a valid start date.';
  if (!errors.trainANumber && trainANumber === trainBNumber && trainADate === trainBDate && !errors.trainBDate)
    errors.trainBNumber = 'Choose a different service for the connection.';
  if (!/^[A-Z0-9]{2,10}$/.test(interchangeStation)) {
    errors.interchangeStation = 'Enter the station code (2–10 letters or digits).';
  }
  if (destinationStation && !/^[A-Z0-9]{2,10}$/.test(destinationStation))
    errors.destinationStation = 'Enter a destination code (2–10 letters or digits).';
  else if (destinationStation && destinationStation === interchangeStation)
    errors.destinationStation = 'Choose a destination beyond the interchange station.';
  if (profilePreset === 'custom' &&
      (!/^\d+$/.test(customMinutes) || Number(customMinutes) < 1 || Number(customMinutes) > 240)) {
    errors.customMinutes = 'Enter a whole number from 1 to 240.';
  }
  if (Object.keys(errors).length) return { errors };
  return { input: {
    trainANumber, trainADate, trainBNumber, trainBDate, interchangeStation,
    ...(destinationStation && { destinationStation }),
    profilePreset, dataMode, language: 'en',
    ...(profilePreset === 'custom' && { requiredTransferMinutes: Number(customMinutes) }),
  } };
}
