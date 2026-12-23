import { applyMapping, type ColumnMapping, type TargetUnitsResolver } from '../../import-mapping';
import {
  MAPPING_PRESETS,
  type NativeCsvResult,
  presetToMapping,
} from '../../import-mapping-presets';

export function devPresetNativeCsv(
  text: string,
  mapping: ColumnMapping,
  targetUnitsFor: TargetUnitsResolver,
  timeZone?: string
): NativeCsvResult {
  const preset = MAPPING_PRESETS.find((p) => p.id === mapping.source);
  if (!preset) throw new Error(`no preset ${mapping.source}`);
  return applyMapping(
    text,
    {
      ...presetToMapping(preset, mapping.targetVehicle),
      categoryMap: { ...preset.categoryMap, ...mapping.categoryMap },
    },
    targetUnitsFor,
    timeZone
  );
}
