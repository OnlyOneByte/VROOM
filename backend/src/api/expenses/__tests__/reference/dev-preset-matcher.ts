import { applyMapping, type ColumnMapping, type TargetUnitsResolver } from '../../import-mapping';
import {
  MAPPING_PRESETS,
  type NativeCsvResult,
  presetToMapping,
} from '../../import-mapping-presets';

const DEV_HONOURED_DATE_FORMATS: readonly ColumnMapping['dateFormat'][] = ['mdy', 'dmy'];

export function devPresetNativeCsv(
  text: string,
  mapping: ColumnMapping,
  targetUnitsFor: TargetUnitsResolver,
  timeZone?: string
): NativeCsvResult {
  const preset = MAPPING_PRESETS.find((p) => p.id === mapping.source);
  if (!preset) throw new Error(`no preset ${mapping.source}`);
  const honoured = !preset.dateParts && DEV_HONOURED_DATE_FORMATS.includes(mapping.dateFormat);
  return applyMapping(
    text,
    {
      ...presetToMapping(preset, mapping.targetVehicle),
      dateFormat: honoured ? mapping.dateFormat : preset.dateFormat,
      categoryMap: { ...preset.categoryMap, ...mapping.categoryMap },
    },
    targetUnitsFor,
    timeZone
  );
}
