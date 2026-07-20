/**
 * Normalises free-text user messages into a canonical Validation Type
 * without invoking the LLM.
 *
 * Rules are tested in order; the first match wins.
 * Different wording with identical intent must always resolve to the same type.
 */

const RULES = [
  {
    type: "DDL Check",
    patterns: [
      /\bddl\s+(?:check|validat|test|verify)/i,
      /validat(?:e|ing)\s+ddl/i,
      /\bddl\b/i,
      /schema\s+(?:check|validat|verify)/i,
      /table\s+structure\s+(?:check|validat)/i,
      /column\s+structure\s+(?:check|validat)/i,
      /structure\s+validat/i,
    ],
  },
  {
    type: "Duplicate Check",
    patterns: [
      /duplic(?:ate|ated|ation)?/i,
      /repeated?\s+(?:record|row|value|entry)/i,
      /find\s+repeat/i,
      /check\s+for\s+repeat/i,
    ],
  },
  {
    type: "Null Check",
    patterns: [
      /\bnull\s+(?:check|value|field|column)/i,
      /check\s+(?:for\s+)?null/i,
      /missing\s+(?:value|record|data|field)/i,
      /\bempty\s+(?:field|column|value)/i,
      /\bblank\s+(?:field|column|value)/i,
      /find\s+(?:null|missing|empty)/i,
    ],
  },
  {
    type: "Record Count Validation",
    patterns: [
      /record\s*count/i,
      /row\s*count/i,
      /compare\s+(?:count|record|row)/i,
      /count\s+validat/i,
      /source\s+(?:and|&|vs\.?)\s+target\s+count/i,
      /\bcount\s+(?:match|mismatch)/i,
    ],
  },
  {
    type: "PK Validation",
    patterns: [
      /primary\s*key/i,
      /\bpk\s+(?:check|validat|test)/i,
      /unique.*(?:key|constraint)/i,
      /pk\s+duplicat/i,
    ],
  },
  {
    type: "FK Validation",
    patterns: [
      /foreign\s*key/i,
      /\bfk\s+(?:check|validat|test)/i,
      /referential\s+integrit/i,
      /orphan(?:ed)?\s+(?:record|row)/i,
    ],
  },
  {
    type: "CDC Validation",
    patterns: [
      /\bcdc\b/i,
      /change\s*data\s*capture/i,
      /incremental\s+(?:load|check|validat|verif)/i,
      /changed?\s+(?:record|row|data)\s+(?:check|validat|verif)/i,
      /\bdelta\s+(?:check|validat|verif|load)/i,
      /verify\s+(?:cdc|incremental|delta)\s+(?:load|record|data)/i,
      /incremental\s+(?:record|row|data)\s+(?:loaded|verified?|checked?)/i,
      /check\s+(?:incremental|cdc|delta)\s+(?:load|record|data)/i,
      /\bwatermark\s+(?:check|validat)/i,
      /\blsn\s+(?:check|validat|sequen)/i,
      /new\s+(?:and\s+)?changed?\s+(?:record|row)\s+(?:load|verif|check)/i,
      /(?:daily|hourly|nightly)\s+(?:load|batch)\s+(?:verif|check|validat)/i,
      /incremental\s+load\s+(?:is|was|has\s+been)\s+(?:correct|complete|verified?)/i,
      /changes?\s+(?:captured|replicated|synced?)\s+(?:correctly|to\s+target)/i,
    ],
  },
  {
    type: "Transformation Validation",
    patterns: [
      /transform(?:ation)?\s+validat/i,
      /\bderived\s+(?:column|field|value)/i,
      /calculated\s+(?:column|field|value)/i,
      /computed\s+(?:column|field)/i,
      /aggregat(?:e|ion)\s+validat/i,
      /business\s+(?:rule|logic)\s+validat/i,
    ],
  },
  {
    type: "Range Check",
    patterns: [
      /\brange\s+(?:check|validat)/i,
      /(?:value|data)\s+(?:out\s+of\s+range|within\s+range)/i,
      /\boutlier/i,
      /min(?:imum)?\s+(?:and|&)\s+max(?:imum)?/i,
      /between\s+\d+\s+and\s+\d+/i,
      /exceeds?\s+(?:threshold|limit)/i,
    ],
  },
  {
    type: "Uniqueness Check",
    patterns: [
      /uniqueness?\s+(?:check|validat)/i,
      /check\s+(?:for\s+)?unique/i,
      /\bdistinct\s+(?:value|record)/i,
    ],
  },
  {
    type: "Data Type Check",
    patterns: [
      /data\s*type\s+(?:check|validat)/i,
      /invalid\s+(?:format|data\s+type)/i,
      /format\s+validat/i,
      /\bregex\s+(?:check|validat|match)/i,
      /pattern\s+(?:check|match|validat)/i,
    ],
  },
  {
    type: "Completeness Check",
    patterns: [
      /completeness\s+(?:check|validat)/i,
      /data\s+completeness/i,
      /\bcoverage\s+(?:check|validat)/i,
      /fully?\s+populated/i,
    ],
  },
  {
    type: "Consistency Check",
    patterns: [
      /consistency\s+(?:check|validat)/i,
      /data\s+inconsisten/i,
      /\bmismatch\s+(?:check|validat)/i,
      /values?\s+(?:don.?t|do\s+not)\s+match/i,
      /cross.?(?:table|dataset)\s+(?:check|validat)/i,
    ],
  },
  {
    type: "Freshness Check",
    patterns: [
      /freshness?\s+(?:check|validat)/i,
      /\bstale\s+(?:data|record)/i,
      /data\s+(?:is\s+)?outdated/i,
      /last\s+(?:updated|loaded|refresh)/i,
      /how\s+fresh/i,
    ],
  },
  {
    type: "Referential Integrity Check",
    patterns: [
      /referential\s+integrity/i,
      /integrity\s+(?:check|validat)/i,
    ],
  },
  {
    // Source Minus Target — detect any prompt asking to compare actual data rows
    // between source and target (find records in source not present in target)
    type: "Source Minus Target",
    patterns: [
      /source\s+minus\s+target/i,
      /source\s*[-–]\s*target/i,
      /records?\s+(?:in|from)\s+source\s+(?:not|missing)\s+(?:in|from)\s+target/i,
      /verify\s+(?:the\s+)?(?:records?|data|table)/i,
      /verify\s+(?:data|records?)\s+(?:in|against|vs\.?)\s+(?:source|target)/i,
      /target\s+(?:records?|data)\s+(?:verified?|compared?|validated?|checked?)\s+against\s+source/i,
      /compare\s+(?:source\s+and\s+target|target\s+(?:vs|against)\s+source)/i,
      /missing\s+(?:records?|rows?)\s+(?:in|from)\s+target/i,
      /records?\s+not\s+(?:loaded|migrated|transferred)\s+to\s+target/i,
      /data\s+(?:not\s+)?(?:present|exist(?:ing)?)\s+in\s+target/i,
      /source\s+(?:vs\.?|versus|against)\s+target\s+(?:record|data|row)/i,
      /verify\s+(?:the\s+)?table\s+against\s+source/i,
      /(?:check|validate|verify)\s+(?:target\s+)?data\s+against\s+source/i,
      /find\s+(?:unmatched|missing|extra)\s+(?:records?|rows?)/i,
    ],
  },
];

/**
 * Returns the canonical Validation Type string, or null if no pattern matches.
 */
export function resolveValidationType(message) {
  if (!message) return null;
  for (const rule of RULES) {
    if (rule.patterns.some((p) => p.test(message))) return rule.type;
  }
  return null;
}

/** All supported canonical type names. */
export function listValidationTypes() {
  return RULES.map((r) => r.type);
}
