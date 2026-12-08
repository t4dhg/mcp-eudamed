import { gzipSync } from 'node:zlib';

// Every column the EUDAMED UDI bulk extract publishes, in file order (observed 2026-12-08).
export const bulkColumns = [
  'ID',
  'UDI_DI_DATA_ULID',
  'UUID',
  'TRADE_NAME',
  'REFERENCE',
  'PLACED_ON_THE_MARKET_ID',
  'LATEST_VERSION',
  'CMR_SUBSTANCE',
  'ENDOCRINE_DISRUPTOR',
  'LATEX',
  'REPROCESSED',
  'STERILE',
  'STERILIZATION',
  'NEW_DEVICE',
  'VERSION_NUMBER',
  'PRIMARY_DI',
  'BASIC_UDI',
  'BASIC_UDI_DATA_UUID',
  'BASIC_UDI_DATA_ULID',
  'ACTIVE',
  'ADMINISTERING_MEDICINE',
  'ANIMAL_TISSUES',
  'COMPANION_DIAGNOSTICS',
  'HUMAN_TISSUES',
  'IMPLANTABLE',
  'KIT',
  'MEASURING_FUNCTION',
  'MICROBIAL_SUBSTANCES',
  'NEAR_PATIENT_TESTING',
  'REUSABLE',
  'SELF_TESTING',
  'SPECIAL_DEVICE_TYPE_ID',
  'REAGENT',
  'MULTI_COMPONENT_ID',
  'INSTRUMENT',
  'PROFESSIONAL_TESTING',
  'SUTURES',
  'HUMAN_PRODUCT',
  'MEDICINAL_PRODUCT',
  'DEVICE_NAME',
  'DEVICE_MODEL',
  'RISK_CLASS_ID',
  'APPLICABLE_LEGISLATION_ID',
  'DEVICE_CRITERION',
  'MEDICAL_PURPOSE',
  'NOMENCLATURE_CODE',
  'MF_SRN',
  'MF_NAME',
  'DEVICE_STATUS_TYPE_ID',
  'MF_ACTOR_NAMES',
  'ACTOR_ABBREVIATED_NAMES',
  'STATUS_ID',
  'AR_NAME',
  'AR_SRN',
  'AR_ACTOR_NAMES',
  'UNIT_OF_USE_DI',
  'DIRECT_MARKETING_DI',
  'SECONDARY_DI',
  'CONTAINER_PACKAGE_DIS',
  'SUBSTATUSES',
] as const;

export type FixtureDevice = Record<string, string | number | null>;

/** A complete synthetic record: every published column present, null unless overridden. */
export function device(id: number, overrides: FixtureDevice = {}): FixtureDevice {
  const row: FixtureDevice = Object.fromEntries(bulkColumns.map((c) => [c, null]));
  return {
    ...row,
    ID: id,
    UUID: `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`,
    PRIMARY_DI: String(id).padStart(14, '0'),
    BASIC_UDI: `BASIC-${id}`,
    REFERENCE: `REF-${id}`,
    LATEST_VERSION: 1,
    VERSION_NUMBER: 1,
    STERILE: 0,
    RISK_CLASS_ID: -1,
    APPLICABLE_LEGISLATION_ID: -2,
    NOMENCLATURE_CODE: 'Y999999',
    MF_SRN: 'US-MF-000000001',
    MF_NAME: 'Example Medical Ltd',
    MF_ACTOR_NAMES: '{\n  "texts" : [ ]\n}',
    STATUS_ID: -3,
    DEVICE_STATUS_TYPE_ID: -4,
    ...overrides,
  };
}

/** Records chosen so that word, prefix, substring, folding and EMDN matching all disagree. */
export const searchFixture: FixtureDevice[] = [
  device(1, {
    TRADE_NAME: 'Lumen Imager Pro',
    DEVICE_NAME: 'Skin lesion imaging software',
    NOMENCLATURE_CODE: 'Z12040192',
    RISK_CLASS_ID: -10,
    SPECIAL_DEVICE_TYPE_ID: 7,
  }),
  device(2, { TRADE_NAME: 'Skinny Fit', DEVICE_NAME: 'Compression garment' }),
  device(3, {
    TRADE_NAME: 'Generic Patch',
    MEDICAL_PURPOSE: 'Intended to protect the skin of patients',
    MF_SRN: 'PL-MF-000000002',
    MF_NAME: 'Łódź Médical Sp. z o.o.',
  }),
  device(4, { TRADE_NAME: 'Maskintech', DEVICE_NAME: 'Ventilator' }),
  device(5, { TRADE_NAME: 'Wound Kit', NOMENCLATURE_CODE: ' Z120402', RISK_CLASS_ID: -11 }),
  device(6, { TRADE_NAME: 'ΔΕΡΜΑ Σύστημα', MF_SRN: 'GR-MF-000000003', MF_NAME: 'Ελληνική' }),
];

/** JSON Lines, gzip-compressed, exactly like the upstream file. */
export function gzipLines(lines: string[]): Buffer {
  return gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'));
}

export function gzipDevices(rows: FixtureDevice[], extraLines: string[] = []): Buffer {
  return gzipLines([...rows.map((row) => JSON.stringify(row)), ...extraLines]);
}
