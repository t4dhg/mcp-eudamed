/** Bump when the snapshot table layout changes; older snapshots are then rebuilt. */
export const SNAPSHOT_SCHEMA_VERSION = 2;

/**
 * Published columns that are not stored locally. The three multilingual actor-name JSON blobs
 * cost about 250 bytes per record and duplicate MF_NAME and AR_NAME; the internal ULIDs and
 * Basic UDI UUID are not used for search or evidence.
 */
export const omittedColumns = [
  'MF_ACTOR_NAMES',
  'ACTOR_ABBREVIATED_NAMES',
  'AR_ACTOR_NAMES',
  'UDI_DI_DATA_ULID',
  'BASIC_UDI_DATA_UUID',
  'BASIC_UDI_DATA_ULID',
] as const;

/** Stored columns, untyped so SQLite keeps each value exactly as published. */
export const storedColumns = [
  'ID',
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
  'STATUS_ID',
  'AR_NAME',
  'AR_SRN',
  'UNIT_OF_USE_DI',
  'DIRECT_MARKETING_DI',
  'SECONDARY_DI',
  'CONTAINER_PACKAGE_DIS',
  'SUBSTATUSES',
] as const;

/** Free-text fields available to keyword search, mapped to full-text index columns. */
export const keywordColumns = {
  tradeName: 'trade_name',
  deviceName: 'device_name',
  model: 'device_model',
  reference: 'reference',
  manufacturerName: 'mf_name',
  medicalPurpose: 'medical_purpose',
} as const;
export type KeywordField = keyof typeof keywordColumns;
export const keywordFields = Object.keys(keywordColumns) as KeywordField[];
