import {
  applyMapping,
  type ColumnMapping,
  type ImportDateFormat,
  type TargetUnitsResolver,
} from '../../import-mapping';
import {
  MAPPING_PRESETS,
  type NativeCsvResult,
  presetToMapping,
} from '../../import-mapping-presets';

export const DEV_REFERENCE_COMMIT = 'ebae26d1eff3';

const DATE_ORDERS: ImportDateFormat[] = ['mdy', 'dmy'];

export function devPresetNativeCsv(
  text: string,
  mapping: ColumnMapping,
  targetUnitsFor: TargetUnitsResolver,
  timeZone?: string
): NativeCsvResult {
  const preset = MAPPING_PRESETS.find((p) => p.id === mapping.source);
  if (!preset) throw new Error(`no preset ${mapping.source}`);
  const base = presetToMapping(preset, mapping.targetVehicle);
  const datePicked = !preset.dateParts && DATE_ORDERS.includes(mapping.dateFormat);
  return applyMapping(
    text,
    {
      ...base,
      dateFormat: datePicked ? mapping.dateFormat : base.dateFormat,
      distanceUnit: (preset.distanceUnit && mapping.distanceUnit) || base.distanceUnit,
      volumeUnit: (preset.volumeUnit && mapping.volumeUnit) || base.volumeUnit,
      categoryMap: { ...preset.categoryMap, ...mapping.categoryMap },
    },
    targetUnitsFor,
    timeZone
  );
}
