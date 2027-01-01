import { workspaceForRepo } from './workspace-config.mjs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { die, findGitRoot, toRepoPath, warn } from './util.mjs';
import { CONFIG_FILENAMES } from './naming.mjs';
import { validateStageDefinitions } from './stages.mjs';
import { validateFilingConfig } from './filing.mjs';
import { validateYardstickConfig } from './yardstick.mjs';

// Keys where user config replaces defaults entirely (not deep-merged).
// These are flat maps or config sections where the user's version is authoritative —
// default keys that the user omitted should NOT survive the merge.
const REPLACE_KEYS = new Set([
  'statuses.staleDays',
  'statuses.rootStatuses',
  'lifecycle.filedStatuses',
  'presets',
  'context',
]);

const DEFAULTS = {
  dependencyField: 'depends_on',
  // 'plans' (the full plan/doc/prompt system) or 'handoffs': session handoffs
  // only, written by the first `runlist baton` in a repository with no config.
  // Handoffs mode pairs with a `root` that is the prompt folder itself, so the
  // scan never reaches the project's own docs; this flag only changes wording
  // and refuses plan verbs. `runlist setup` flips it to 'plans'.
  mode: 'plans',
  // How many saved prompts can wait at once, with or without plans; null keeps
  // them all. With 1 a save archives the last one; past a higher number it says
  // so and archives nothing (src/prompt-limit.mjs).
  maxPrompts: null,
  // The earlier way to say it, in handoffs mode only: 'single' reads as
  // `maxPrompts: 1`, 'list' as no limit. `maxPrompts` wins where both are set.
  handoffs: 'list',
  root: '.',
  promptTracking: 'untracked',
  archiveDir: 'archived',
  excludeDirs: [],
  externalBodyLinkRoots: [],
  records: null,
  filing: null,
  limits: {},
  yardstick: null,
  // Floor under the scan surface; null = off. See `applyScanFloor` in validate.mjs.
  minDocs: null,

  // Reference repair outside the doc roots (`runlist refs`). An empty
  // `codeRoots` is off, which is the behaviour before this key existed: the
  // doc-root repair archive and rename already run is unchanged either way.
  // Paths are repo-relative. `null` on the two lists means "the built-in
  // list", which lives in code-refs.mjs so config.mjs stays a leaf.
  codeRoots: [],
  codeExtensions: null,
  codeExcludes: null,
  // Files whose content is data keyed on document paths — a guard baseline
  // whose keys are plan paths, for instance. Reported, never written.
  codeRefsUntouched: [],

  types: {
    plan: {
      statuses: ['in-session', 'active', 'planned', 'blocked', 'partial', 'paused', 'awaiting', 'queued-after', 'archived'],
      context: {
        expanded: ['in-session', 'active', 'partial'],
        listed: ['planned', 'blocked', 'paused', 'awaiting'],
        counted: ['queued-after', 'archived'],
      },
      staleDays: { 'in-session': 1, active: 14, planned: 30, blocked: 30, paused: 3, awaiting: 14 },
    },
    doc: {
      statuses: ['draft', 'active', 'review', 'reference', 'deprecated', 'archived'],
      context: { expanded: ['active'], listed: ['draft', 'review'], counted: ['reference', 'deprecated', 'archived'] },
      staleDays: { draft: 30, active: 14, review: 14 },
    },
    // A prompt has two states and no third. It is pending — the next session
    // should consume it — or it is archived, consumed, body kept under the
    // archive directory. `held`, `shelved` and `claimed` were removed 2026-08-30:
    // a prompt directs work, so parking one instead of archiving it leaves work
    // state sitting outside the plan that owns it, where it fights with the
    // plan's own status and neither one is the truth. If a prompt should not be
    // consumed, its content belongs in the plan and the prompt should be
    // archived. See lifecycle.filedStatuses — prompts file nowhere.
    prompt: {
      statuses: ['pending', 'archived'],
      context: { expanded: ['pending'], counted: ['archived'] },
      staleDays: { pending: 30 },
    },
  },

  statuses: {
    order: ['active', 'ready', 'planned', 'scoping', 'blocked', 'reference', 'archived'],
    staleDays: {
      active: 14,
      ready: 14,
      planned: 30,
      blocked: 30,
      scoping: 30,
    },
  },

  lifecycle: {
    startableStatuses: ['active', 'planned'],
    archiveStatuses: ['archived'],
    skipStaleFor: ['archived', 'reference', 'partial', 'queued-after'],
    skipWarningsFor: ['archived', 'partial', 'queued-after'],
    terminalStatuses: ['archived', 'deprecated', 'reference'],
    // Optional status → directory filing. Ordinary status changes keep the
    // current path by default; archive remains a separate move. Repositories
    // can opt in here or with per-status `filed: true` / `filed: 'held'`.
    filedStatuses: {},
    // Types whose archive nests under their own type dir (<typeDir>/<archiveDir>,
    // e.g. docs/prompts/archived/) instead of the shared <root>/<archiveDir>.
    // Prompts are session-local churn — keeping their archive out of the shared
    // docs/archived/ stops them from burying plans/docs there. Set to [] to send
    // every type to the shared archive.
    archiveNestedTypes: ['prompt'],
  },

  taxonomy: {
    surfaces: null,
    // Ordered delivery stages; null leaves the repository vocabulary unrestricted.
    milestones: null,
    // modules: when null (default), the project doesn't enumerate product
    // modules — the modules-required validator silently skips. When set to
    // an array, modules are taxonomy-enforced AND moduleRequiredFor activates.
    // Mirrors the long-standing semantics of `taxonomy.surfaces`.
    modules: null,
    moduleRequiredFor: ['partial', 'paused', 'awaiting', 'queued-after'],
  },

  index: null,

  context: {
    expanded: ['active'],
    listed: ['ready', 'planned'],
    counted: ['blocked', 'scoping', 'reference', 'archived'],
    recentDays: 3,
    recentStatuses: ['active', 'ready', 'planned'],
    recentLimit: 10,
    truncateNextStep: 80,
  },

  display: {
    lineWidth: 0,
    truncateTitle: 30,
    truncateNextStep: 80,
  },

  referenceFields: {
    // Defaults match the fields the built-in `plan`, `doc`, and `prompt`
    // templates scaffold, so graph / deps / unblocks / pickup's Related:
    // resolver work without config. Override by setting `referenceFields`
    // in your config — your value fully replaces (no per-field merge).
    bidirectional: ['related_plans', 'related_docs'],
    unidirectional: ['parent_plan', 'hub', 'runlist'],
  },

  templates: {},

  glossary: null,
  // `runlist decisions`: how existing decision records are read, register: { file, statusLine } included (src/decisions.mjs). `runlist new decision` writes a question and reads none of it.
  decisions: null,
  // `runlist questions` / `runlist question`: { types, paths, heading, fallbackHeading, answered, codeField } (src/questions.mjs).
  questions: null,

  // Opt-in JSONL command journal at .runlist/journal.jsonl. Default off — agents
  // and users who want usage observability flip this on (or set RUNLIST_JOURNAL=1).
  journal: false,

  // PreToolUse guard behavior. `deny: false` drops status edits to warnings;
  // `promptReads: 'deny'` blocks direct reads of existing pending prompts.
  // `sessions: false` stops telling a session about other sessions' files.
  guard: { deny: true, promptReads: 'warn', sessions: true },

  // A plan over warnKB is a warning in `check`, over problemKB an error; each
  // names its largest `sections`. A tier set to null is off; false turns both off.
  planSize: { warnKB: 50, problemKB: 100, sections: 5 },

  // `check` reads each `<doc>.md:N` line citation against git; its citations
  // in these citing files are neither read nor rewritten. false turns it off.
  citations: { skip: [], skipArchived: true, skipDated: true },

  // `split` refuses to move a block that holds one of these, unless --allow
  // names the kind: a ruling or a hold stays in the plan that holds it.
  // Patterns are RegExps or strings (read case-sensitive). `inherit` names the
  // frontmatter a new child copies from its parent; `recordNote` is text the
  // record's header puts in brackets after the date.
  split: {
    rulings: ['\\bRUL(?:ED|ING)\\b', '\\bRATIFIED\\b', '\\bDECIDED\\b'],
    holds: ['\\bHELD\\b', '\\bON HOLD\\b', '\\b(?:owner|user)-paused\\b', '\\bwait(?:s|ing)? for (?:an )?(?:explicit )?resume\\b'],
    inherit: ['surfaces', 'modules', 'domain', 'audience'],
    recordNote: '',
  },

  // `runlist boxes --label <word>` takes any word. Words that count as 1 label
  // are listed here, for example { bug: ['bug', 'defect'] } (src/boxes.mjs).
  boxLabels: null,

  presets: {
    stale: ['--status', 'active,ready,planned,blocked,scoping', '--stale', '--sort', 'updated', '--all'],
    actionable: ['--status', 'active,ready', '--has-next-step', '--sort', 'updated', '--all'],
  },
};

const VALID_CONTEXT_VALUES = new Set(['expanded', 'listed', 'counted']);

/**
 * Normalize rich status definitions (object form) into array form + derived config.
 * When types.<type>.statuses is an object like:
 *   { 'active': { context: 'expanded', staleDays: 14, requiresModule: true }, ... }
 * this extracts all behavioral properties, converts statuses to an array for
 * downstream processing, and returns derived values for lifecycle/taxonomy/context.
 *
 * Returns null if no types use object-form statuses.
 */
function normalizeRichStatuses(config, userConfig) {
  const derived = {
    startableStatuses: [],
    archiveStatuses: [],
    archiveStatusesByType: {},
    skipStaleFor: [],
    skipWarningsFor: [],
    // Same membership as `skipWarningsFor`, but kept per declaring type. The flat
    // list is a union of status NAMES, so a name any type marks quiet suppresses
    // warnings for every other type that happens to share it — `journey.active`
    // silencing every `active` plan in the repo. Statuses are type-scoped
    // everywhere else (`typeStatuses`, `isValidStatus`), so the suppression that
    // reads them has to be too.
    skipWarningsForByType: {},
    terminalStatuses: [],
    terminalStatusesByType: {},
    moduleRequiredFor: [],
    // F15: status-name → directory-name (defaults to the status name verbatim).
    // Filed statuses move docs into <root>/<dirName>/ on transition INTO the
    // status, and back to flat <root>/ on transition OUT. Separate from
    // archive: true to avoid touching that long-standing primitive's
    // semantics.
    filedStatuses: {},
    staleDays: {},
    statusOrder: [],
    context: { expanded: [], listed: [], counted: [] },
    // type → status → the line a refusal prints (null for the default line).
    // A status with `requiresClosedBoxes` refuses `set` while the document has
    // an open checklist box.
    closedBoxesByType: {},
  };

  let hasRich = false;

  for (const [typeName, typeDef] of Object.entries(config.types ?? {})) {
    if (!typeDef.statuses || Array.isArray(typeDef.statuses)) continue;
    if (typeof typeDef.statuses !== 'object') continue;

    hasRich = true;
    // Claim the key even when no status is quiet: an empty list means "this type
    // declared its statuses and suppresses nothing", which must not fall back to
    // the global union. Absent entirely means "type never declared rich statuses".
    derived.skipWarningsForByType[typeName] ??= [];
    derived.archiveStatusesByType[typeName] ??= [];
    derived.terminalStatusesByType[typeName] ??= [];
    const statusNames = [];
    const typeContext = { expanded: [], listed: [], counted: [] };
    const typeStaleDays = {};

    for (const [name, props] of Object.entries(typeDef.statuses)) {
      const p = props ?? {};
      statusNames.push(name);

      const ctx = p.context ?? 'counted';
      if (typeContext[ctx]) typeContext[ctx].push(name);
      // Global context: only add if not already in any bucket (first type wins)
      const inGlobal = derived.context.expanded.includes(name) ||
        derived.context.listed.includes(name) || derived.context.counted.includes(name);
      if (!inGlobal && derived.context[ctx]) derived.context[ctx].push(name);

      if (p.staleDays != null) {
        typeStaleDays[name] = p.staleDays;
        derived.staleDays[name] = p.staleDays;
      }

      // `quiet: true` is sugar for skipStale + skipWarnings unless those are explicitly false.
      const quietImpliesSkipStale = p.quiet && p.skipStale !== false;
      const quietImpliesSkipWarnings = p.quiet && p.skipWarnings !== false;

      // Contradiction diagnostics — emit at load so dead config doesn't fail silently.
      const skipStaleEffective = p.skipStale === true || quietImpliesSkipStale;
      const skipWarningsEffective = p.skipWarnings === true || quietImpliesSkipWarnings;
      if (skipStaleEffective && p.staleDays != null) {
        warn(`runlist config: status "${typeName}.${name}" has skipStale: true and staleDays: ${p.staleDays} — staleDays is ignored. Drop one to silence this warning.`);
      }
      if (skipWarningsEffective && p.requiresModule) {
        warn(`runlist config: status "${typeName}.${name}" has skipWarnings: true and requiresModule: true — the module requirement can never fire. Drop one to silence this warning.`);
      }

      if (p.archive) {
        if (!derived.archiveStatuses.includes(name)) derived.archiveStatuses.push(name);
        derived.archiveStatusesByType[typeName].push(name);
      }
      if (p.startable && !derived.startableStatuses.includes(name)) derived.startableStatuses.push(name);
      if ((p.skipStale || quietImpliesSkipStale) && !derived.skipStaleFor.includes(name)) derived.skipStaleFor.push(name);
      if (p.skipWarnings || quietImpliesSkipWarnings) {
        if (!derived.skipWarningsFor.includes(name)) derived.skipWarningsFor.push(name);
        (derived.skipWarningsForByType[typeName] ??= []).push(name);
      }
      if (p.terminal) {
        if (!derived.terminalStatuses.includes(name)) derived.terminalStatuses.push(name);
        derived.terminalStatusesByType[typeName].push(name);
      }
      if (p.requiresModule && !derived.moduleRequiredFor.includes(name)) derived.moduleRequiredFor.push(name);
      if (p.requiresClosedBoxes === true || (typeof p.requiresClosedBoxes === 'string' && p.requiresClosedBoxes.trim())) {
        (derived.closedBoxesByType[typeName] ??= {})[name] = p.requiresClosedBoxes === true ? null : p.requiresClosedBoxes.trim();
      } else if (p.requiresClosedBoxes != null && p.requiresClosedBoxes !== false) {
        warn(`runlist config: status "${typeName}.${name}" has requiresClosedBoxes: ${JSON.stringify(p.requiresClosedBoxes)}; use true, false, or the line a refusal prints.`);
      }
      if (p.filed && !derived.filedStatuses[name]) {
        // dirName defaults to the status name; users can override with
        // `filed: 'custom-dir'` (string form) instead of `filed: true`.
        derived.filedStatuses[name] = typeof p.filed === 'string' ? p.filed : name;
      }

      if (!derived.statusOrder.includes(name)) derived.statusOrder.push(name);
    }

    // Convert to array form for downstream pipeline
    typeDef.statuses = statusNames;

    // Derive type-level context/staleDays unless user explicitly provided them
    const userTypeDef = userConfig.types?.[typeName];
    if (!userTypeDef?.context) typeDef.context = typeContext;
    if (!userTypeDef?.staleDays) typeDef.staleDays = typeStaleDays;
  }

  if (!hasRich) return null;
  return derived;
}

/**
 * Apply derived values from rich status definitions into the merged config.
 * Explicit user config always wins over derived values.
 */
function applyDerivedConfig(config, userConfig, derived) {
  // statuses.order — derive from types if user didn't explicitly set
  if (!userConfig.statuses?.order && derived.statusOrder.length) {
    config.statuses.order = derived.statusOrder;
  }

  // statuses.staleDays — merge derived as base, user overrides
  if (!userConfig.statuses?.staleDays && Object.keys(derived.staleDays).length) {
    config.statuses.staleDays = derived.staleDays;
  }

  // lifecycle — each sub-key independently
  if (!userConfig.lifecycle?.startableStatuses && derived.startableStatuses.length) {
    config.lifecycle.startableStatuses = derived.startableStatuses;
  }
  if (!userConfig.lifecycle?.archiveStatuses && derived.archiveStatuses.length) {
    config.lifecycle.archiveStatuses = derived.archiveStatuses;
  }
  if (!userConfig.lifecycle?.skipStaleFor && derived.skipStaleFor.length) {
    config.lifecycle.skipStaleFor = derived.skipStaleFor;
  }
  if (!userConfig.lifecycle?.skipWarningsFor && derived.skipWarningsFor.length) {
    config.lifecycle.skipWarningsFor = derived.skipWarningsFor;
    config.lifecycle.skipWarningsForByType = derived.skipWarningsForByType;
  } else {
    // An explicit `lifecycle.skipWarningsFor` is a deliberate repo-wide statement
    // and stays type-blind.
    config.lifecycle.skipWarningsForByType = {};
  }
  if (!userConfig.lifecycle?.terminalStatuses && derived.terminalStatuses.length) {
    config.lifecycle.terminalStatuses = derived.terminalStatuses;
    config.lifecycle.terminalStatusesByType = derived.terminalStatusesByType;
  } else {
    // An explicit lifecycle list is intentionally repo-wide.
    config.lifecycle.terminalStatusesByType = {};
  }
  if (!userConfig.lifecycle?.filedStatuses && Object.keys(derived.filedStatuses).length) {
    config.lifecycle.filedStatuses = derived.filedStatuses;
  }

  // taxonomy.moduleRequiredFor
  if (!userConfig.taxonomy?.moduleRequiredFor && derived.moduleRequiredFor.length) {
    config.taxonomy.moduleRequiredFor = derived.moduleRequiredFor;
  }

  // context — only the status-related arrays, not recentDays/recentLimit/etc
  if (!userConfig.context?.expanded) config.context.expanded = derived.context.expanded;
  if (!userConfig.context?.listed) config.context.listed = derived.context.listed;
  if (!userConfig.context?.counted) config.context.counted = derived.context.counted;
}

function findConfigFile(startDir) {
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;

  while (dir !== root) {
    for (const filename of CONFIG_FILENAMES) {
      const candidate = path.join(dir, filename);
      if (existsSync(candidate)) return candidate;
    }
    dir = path.dirname(dir);
  }

  return null;
}

const VALID_CONFIG_KEYS = new Set(Object.keys(DEFAULTS));

function resolvePlanCaps(limits, repoRoot) {
  const exclude = limits?.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some(pattern => typeof pattern !== 'string' || !pattern.trim()
    || path.win32.isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..'))) {
    throw new Error('limits.exclude must be a list of relative path globs.');
  }
  const caps = [];
  for (const [key, unit] of [['planLines', 'lines'], ['planKB', 'bytes']]) {
    const value = limits?.[key];
    if (value == null) continue;
    if (unit === 'lines' && (!Number.isSafeInteger(value) || value < 1)) {
      throw new Error('limits.planLines must be a positive integer.');
    }
    if (unit === 'bytes' && (!Number.isFinite(value) || value <= 0 || !Number.isFinite(value * 1024))) {
      throw new Error('limits.planKB must be a positive number.');
    }
    const name = limits[key + 'Baseline'];
    let baseline = null;
    if (name != null) {
      if (typeof name !== 'string' || !name.trim() || path.isAbsolute(name) || path.win32.isAbsolute(name)) {
        throw new Error(`limits.${key}Baseline must be a repository-relative path.`);
      }
      baseline = toRepoPath(path.resolve(repoRoot, name), repoRoot);
      if (!baseline || baseline === '..' || baseline.startsWith('../') || !baseline.endsWith('.json')) {
        throw new Error(`limits.${key}Baseline must name a JSON file inside the repository.`);
      }
      if (caps.some(cap => cap.baseline === baseline)) {
        throw new Error('Use separate baseline files for lines and KB.');
      }
    }
    caps.push({ unit, limit: unit === 'bytes' ? value * 1024 : value, baseline });
  }
  const planCapExcludes = exclude.map(pattern => path.posix.normalize(pattern.replaceAll('\\', '/')));
  return { planCaps: caps, planCapExcludes };
}

function validatePlanSizeConfig(value) {
  if (value === false || value == null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return ['Config: planSize must be an object { warnKB, problemKB, sections } or false.'];
  const warnings = [];
  for (const key of ['warnKB', 'problemKB']) {
    const limit = value[key];
    if (limit != null && !(typeof limit === 'number' && limit > 0)) warnings.push(`Config: planSize.${key} must be a positive number of KB, or null to turn it off.`);
  }
  if (typeof value.warnKB === 'number' && typeof value.problemKB === 'number' && value.warnKB > value.problemKB) {
    warnings.push('Config: planSize.warnKB is above planSize.problemKB, so no plan is ever only a warning.');
  }
  if (value.sections != null && !(Number.isInteger(value.sections) && value.sections > 0)) warnings.push('Config: planSize.sections must be a positive whole number.');
  return warnings;
}

function validateCitationConfig(value) {
  if (value === false || value == null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return ['Config: citations must be an object { skip, skipArchived, skipDated } or false.'];
  const warnings = [];
  if (value.skip != null && !(Array.isArray(value.skip) && value.skip.every(p => typeof p === 'string'))) warnings.push('Config: citations.skip must be a list of path globs.');
  for (const key of ['skipArchived', 'skipDated']) {
    if (value[key] != null && typeof value[key] !== 'boolean') warnings.push(`Config: citations.${key} must be true or false.`);
  }
  return warnings;
}

function validateSplitConfig(value) {
  if (value == null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return ['Config: split must be an object { rulings, holds, inherit, recordNote }.'];
  const warnings = [];
  for (const key of ['rulings', 'holds']) {
    const list = value[key];
    if (list == null) continue;
    if (!Array.isArray(list) || !list.every(p => p instanceof RegExp || typeof p === 'string')) { warnings.push(`Config: split.${key} must be a list of RegExps or pattern strings.`); continue; }
    for (const p of list) {
      if (typeof p !== 'string') continue;
      try { new RegExp(p); } catch { warnings.push(`Config: split.${key} holds a pattern that does not compile: ${p}`); }
    }
  }
  if (value.inherit != null && !(Array.isArray(value.inherit) && value.inherit.every(k => typeof k === 'string'))) warnings.push('Config: split.inherit must be a list of frontmatter keys.');
  if (value.recordNote != null && typeof value.recordNote !== 'string') warnings.push('Config: split.recordNote must be a string.');
  return warnings;
}

function validateBoxLabelsConfig(value) {
  if (value == null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return ["Config: boxLabels must be an object of word lists, such as { bug: ['bug', 'defect'] }."];
  const warnings = [];
  const owner = new Map();
  for (const [label, words] of Object.entries(value)) {
    if (!Array.isArray(words) || !words.every(word => typeof word === 'string' && word.trim())) {
      warnings.push(`Config: boxLabels.${label} must be a list of words.`);
      continue;
    }
    for (const word of new Set([label, ...words].map(w => w.trim().toLowerCase()))) {
      if (owner.has(word)) warnings.push(`Config: boxLabels names '${word}' under both ${owner.get(word)} and ${label}.`);
      else owner.set(word, label);
    }
  }
  return warnings;
}

function validateConfig(userConfig, config, validStatuses, indexPath) {
  const warnings = validateStageDefinitions(config);
  warnings.push(...validateFilingConfig(config.filing));
  warnings.push(...validateYardstickConfig(config.yardstick));
  warnings.push(...validatePlanSizeConfig(config.planSize));
  warnings.push(...validateCitationConfig(config.citations));
  warnings.push(...validateSplitConfig(config.split));
  warnings.push(...validateBoxLabelsConfig(config.boxLabels));

  // statuses.order must be array
  if (config.statuses && config.statuses.order !== undefined && !Array.isArray(config.statuses.order)) {
    warnings.push('Config: statuses.order must be an array.');
  }

  // archiveDir must be string
  if (config.archiveDir !== undefined && typeof config.archiveDir !== 'string') {
    warnings.push('Config: archiveDir must be a string.');
  }

  // Lifecycle status lists must reference configured statuses.
  if (config.lifecycle?.startableStatuses) {
    for (const s of config.lifecycle.startableStatuses) {
      if (!validStatuses.has(s)) {
        warnings.push(`Config: lifecycle.startableStatuses contains unknown status '${s}'.`);
      }
    }
  }

  // lifecycle.archiveStatuses values must exist in validStatuses
  if (config.lifecycle?.archiveStatuses) {
    for (const s of config.lifecycle.archiveStatuses) {
      if (!validStatuses.has(s)) {
        warnings.push(`Config: lifecycle.archiveStatuses contains unknown status '${s}'.`);
      }
    }
  }

  // staleDays keys must exist in validStatuses — but only validate the map when
  // the user actually wrote `statuses.staleDays`. When it's inherited from
  // defaults (user overrode `statuses.order` but left staleDays unset), the
  // default map is keyed by default statuses (`ready`, `scoping`, …) that the
  // user's order may not include — warning there blames the user for keys they
  // never authored and makes brownfield repos noisy on every command, hook
  // included. Real typos in a user-provided map are still caught.
  if (userConfig.statuses?.staleDays && config.statuses?.staleDays) {
    for (const key of Object.keys(config.statuses.staleDays)) {
      if (!validStatuses.has(key)) {
        warnings.push(`Config: statuses.staleDays contains unknown status '${key}'.`);
      }
    }
  }

  // taxonomy.surfaces must be null or array
  if (config.taxonomy?.surfaces !== undefined && config.taxonomy.surfaces !== null && !Array.isArray(config.taxonomy.surfaces)) {
    warnings.push('Config: taxonomy.surfaces must be null or an array.');
  }

  // index path file exists (if configured)
  if (indexPath && !existsSync(indexPath)) {
    warnings.push(`Config: index path does not exist: ${indexPath}`);
  }

  if (config.index?.snapshot !== undefined && !['status', 'state'].includes(config.index.snapshot)) {
    warnings.push("Config: index.snapshot must be 'status' or 'state'.");
  }

  for (const key of ['codeRoots', 'codeRefsUntouched']) {
    if (config[key] !== undefined && !Array.isArray(config[key])) {
      warnings.push(`Config: ${key} must be an array.`);
    }
  }
  for (const key of ['codeExtensions', 'codeExcludes']) {
    if (config[key] != null && !Array.isArray(config[key])) {
      warnings.push(`Config: ${key} must be an array.`);
    }
  }

  if (userConfig.decisions != null) {
    const d = userConfig.decisions;
    if (typeof d !== 'object' || Array.isArray(d)) warnings.push('Config: decisions must be an object.');
    else if (d.register != null && (typeof d.register?.file !== 'string' || typeof d.register?.statusLine !== 'string')) {
      warnings.push('Config: decisions.register needs a file and a statusLine.');
    }
  }

  if (userConfig.questions != null) {
    const q = userConfig.questions;
    if (typeof q !== 'object' || Array.isArray(q)) warnings.push('Config: questions must be an object.');
    else {
      for (const key of ['heading', 'fallbackHeading']) {
        if (q[key] == null) continue;
        try { new RegExp(q[key] instanceof RegExp ? q[key].source : String(q[key])); }
        catch (error) { warnings.push(`Config: questions.${key} is not a regular expression: ${error.message}`); }
      }
      if (q.answered != null) {
        try { new RegExp([].concat(q.answered).map(v => (v instanceof RegExp ? v.source : String(v))).join('|')); }
        catch (error) { warnings.push(`Config: questions.answered is not a list of regular expressions: ${error.message}`); }
      }
    }
  }

  // Unknown top-level user config keys
  for (const key of Object.keys(userConfig)) {
    if (!VALID_CONFIG_KEYS.has(key)) {
      warnings.push(`Config: unknown key '${key}'.`);
    }
  }

  return warnings;
}

function deepMerge(defaults, overrides, parentPath = '') {
  const result = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    const keyPath = parentPath ? `${parentPath}.${key}` : key;
    if (value != null && typeof value === 'object' && !Array.isArray(value) &&
        result[key] != null && typeof result[key] === 'object' && !Array.isArray(result[key]) &&
        !REPLACE_KEYS.has(keyPath)) {
      result[key] = deepMerge(result[key], value, keyPath);
    } else {
      result[key] = value;
    }
  }
  return result;
}

// Locate repository data without importing or executing its JavaScript config.
export function locateConfig(cwd, explicitConfigPath) {
  const configPath = explicitConfigPath
    ? path.resolve(cwd, explicitConfigPath)
    : findConfigFile(cwd);
  const configDir = configPath && existsSync(configPath) ? path.dirname(configPath) : cwd;
  return {configPath,configDir,repoRoot:findGitRoot(configDir) ?? configDir};
}

// `options.exports` stands in for a config file that does not exist yet (a
// dry-run of the handoffs config baton would create); `options.overrides`
// replaces exports of the file that does (setup previewing a planning upgrade).
// Both are internal: neither writes anything. `options.anchor` roots the
// project at another folder than the config's own (a linked worktree's config,
// applied to its main checkout: src/worktree-handoffs.mjs).
export async function resolveConfig(cwd, explicitConfigPath, options = {}) {
  const located = locateConfig(cwd, explicitConfigPath);
  const virtual = Boolean(options.exports && explicitConfigPath);
  const {configPath} = located;
  let {configDir, repoRoot} = located;
  if (virtual) {
    configDir = path.dirname(configPath);
    repoRoot = locateConfig(configDir).repoRoot;
  }
  if (options.anchor) configDir = repoRoot = path.resolve(options.anchor);

  let userConfig = {};
  let hooks = {};
  const fileExists = Boolean(configPath && existsSync(configPath));
  let promptTrackingSource = fileExists || virtual ? 'legacy-default' : 'default';

  if (fileExists || virtual) {
    let mod = options.exports;
    if (!virtual) {
      const configUrl = pathToFileURL(configPath).href;
      try {
        mod = await import(configUrl);
      } catch (err) {
        die('Failed to load config: ' + configPath + '\n' + err.message + '\nCheck for syntax errors in your config file.');
      }
    }
    if (options.overrides) mod = { ...mod, ...options.overrides };

    for (const [key, value] of Object.entries(mod)) {
      if (key === 'default') continue;
      if (key === 'promptTracking') {
        if (!['untracked', 'tracked', 'local'].includes(value)) {
          throw new Error(`Config: promptTracking must be 'untracked', 'tracked', or 'local' (${configPath}).`);
        }
        userConfig[key] = value;
        promptTrackingSource = 'config';
      } else if (key === 'owedDeploys' && typeof value !== 'function') {
        throw new Error('Config: owedDeploys must be a synchronous function.');
      } else if (typeof value === 'function') {
        hooks[key] = value;
      } else {
        userConfig[key] = value;
      }
    }
  }

  // Backwards compat: `readme` config key maps to `index`
  const legacyIndex = Boolean(userConfig.readme && !userConfig.index);
  if (legacyIndex) {
    userConfig.index = userConfig.readme;
    delete userConfig.readme;
  }

  const config = deepMerge(DEFAULTS, userConfig);
  // Derived status sets belong to this project, even when lifecycle was omitted.
  config.lifecycle = { ...config.lifecycle };
  const { planCaps, planCapExcludes } = resolvePlanCaps(config.limits, repoRoot);
  if (promptTrackingSource === 'legacy-default') config.promptTracking = 'local';
  // Replacement links remain repairable even with custom reference-field lists
  // or after the repository turns off goal display.
  config.referenceFields.unidirectional = [...new Set([
    ...(config.referenceFields.unidirectional ?? []), 'yardstick_into',
  ])];
  // Existing configurations may explicitly list only the old ordered key.
  // Keep both spellings visible to validation and the reference rewriter.
  const referenceFields = [
    ...(config.referenceFields.bidirectional ?? []),
    ...config.referenceFields.unidirectional,
  ];
  if (referenceFields.includes('runlist') && !referenceFields.includes('hub')) {
    config.referenceFields.unidirectional.push('hub');
  } else if (referenceFields.includes('hub') && !referenceFields.includes('runlist')) {
    config.referenceFields.unidirectional.push('runlist');
  }

  const dependencyField = config.dependencyField;
  if (typeof dependencyField !== 'string' || !/^[A-Za-z_][\w-]*$/.test(dependencyField)) throw new Error('dependencyField must be a frontmatter key.');
  const gateReferenceConflict = Object.values(config.referenceFields).some(fields => Array.isArray(fields) && fields.includes(dependencyField));
  config.referenceFields = Object.fromEntries(Object.entries(config.referenceFields).map(([key,fields]) => [key, Array.isArray(fields) ? fields.filter(f=>f!==dependencyField) : fields]));

  // Normalize rich status definitions (object form → array + derived config)
  const derived = normalizeRichStatuses(config, userConfig);
  if (derived) applyDerivedConfig(config, userConfig, derived);
  const closedBoxesByType = derived?.closedBoxesByType ?? {};

  const rootPaths = Array.isArray(config.root) ? config.root : [config.root];
  const docsRoots = rootPaths.map(r => path.resolve(configDir, r));
  const docsRoot = docsRoots[0]; // primary root for backwards compat

  const earlyWarnings = gateReferenceConflict ? ['Config: dependencyField is also a reference field; gate semantics take precedence without reciprocity.'] : [];
  for (const dr of docsRoots) {
    // A handoffs-only project makes its prompt folder on the first save.
    if (config.mode !== 'handoffs' && !existsSync(dr)) {
      earlyWarnings.push('Config: docs root does not exist: ' + dr);
    }
  }

  // Resolve document types
  const typesConfig = config.types ?? {};
  const validTypes = new Set(Object.keys(typesConfig));
  const typeStatuses = new Map();
  const typeContextConfig = new Map();
  for (const [typeName, typeDef] of Object.entries(typesConfig)) {
    typeStatuses.set(typeName, new Set(typeDef.statuses ?? []));
    if (typeDef.context) typeContextConfig.set(typeName, typeDef.context);
  }

  const statusOrder = config.statuses.order;
  const validStatuses = new Set(statusOrder);
  // Merge all type-specific statuses into the global valid set
  for (const typeSet of typeStatuses.values()) {
    for (const s of typeSet) validStatuses.add(s);
  }
  const staleDaysByStatus = {};
  for (const status of statusOrder) {
    staleDaysByStatus[status] = config.statuses.staleDays?.[status] ?? null;
  }
  // Merge type-specific staleDays
  for (const typeDef of Object.values(typesConfig)) {
    if (typeDef.staleDays) {
      for (const [status, days] of Object.entries(typeDef.staleDays)) {
        if (!(status in staleDaysByStatus)) staleDaysByStatus[status] = days;
      }
    }
  }

  // Per-root additional statuses (merged with global validStatuses)
  const rootStatusesRaw = config.statuses.rootStatuses ?? {};
  const rootLabels = new Set(rootPaths.map(r => path.relative(configDir, path.resolve(configDir, r)).split(path.sep).join('/')));
  const rootValidStatuses = new Map();
  for (const [rootKey, extraStatuses] of Object.entries(rootStatusesRaw)) {
    const merged = new Set(validStatuses);
    for (const s of extraStatuses) merged.add(s);
    rootValidStatuses.set(rootKey, merged);
  }

  const validSurfaces = config.taxonomy.surfaces
    ? new Set(config.taxonomy.surfaces)
    : null;
  const validModules = config.taxonomy.modules
    ? new Set(config.taxonomy.modules)
    : null;
  const moduleRequiredStatuses = new Set(config.taxonomy.moduleRequiredFor);

  const indexPath = config.index?.path
    ? path.resolve(repoRoot, config.index.path)
    : null;

  // Compute docs root relative path for index link stripping
  const docsRootRelative = path.relative(repoRoot, docsRoot).split(path.sep).join('/');
  const docsRootPrefix = docsRootRelative ? docsRootRelative + '/' : '';

  // Lifecycle config
  const lifecycle = config.lifecycle;
  const archiveStatuses = new Set(lifecycle.archiveStatuses);
  const isArchive = (status, type) => {
    const own = !userConfig.lifecycle?.archiveStatuses && derived?.archiveStatusesByType[type];
    return own ? own.includes(status) : archiveStatuses.has(status);
  };
  const startableStatuses = new Set(lifecycle.startableStatuses ?? ['active', 'planned']);
  const skipStaleFor = new Set(lifecycle.skipStaleFor);
  const skipWarningsFor = new Set(lifecycle.skipWarningsFor);
  const skipWarningsForByType = new Map(
    Object.entries(lifecycle.skipWarningsForByType ?? {}).map(([type, names]) => [type, new Set(names)]),
  );
  // Does `status` suppress warning-only checks for a doc of this type? A type that
  // declared rich statuses answers for itself — including answering "no" for a
  // name some other type marked quiet. Everything else (no rich statuses, an
  // explicit global `skipWarningsFor`, a doc with no type) reads the flat set.
  const skipsWarnings = (status, type) => {
    const own = type != null ? skipWarningsForByType.get(type) : undefined;
    return own ? own.has(status) : skipWarningsFor.has(status);
  };
  const terminalStatuses = new Set(lifecycle.terminalStatuses);
  const terminalStatusesByType = new Map(
    Object.entries(lifecycle.terminalStatusesByType ?? {}).map(([type, names]) => [type, new Set(names)]),
  );
  const isTerminal = (status, type) => {
    const own = type != null ? terminalStatusesByType.get(type) : undefined;
    return own ? own.has(status) : terminalStatuses.has(status);
  };
  // Does moving a doc of this type to `status` need every checklist box closed?
  // Returns { hint } (hint null for the default line) or null. A type that
  // declared rich statuses answers for itself; a doc with no type reads any
  // type's rule for that status name.
  const closedBoxesRule = (status, type) => {
    const own = type != null ? closedBoxesByType[type] : undefined;
    if (own) return Object.hasOwn(own, status) ? { hint: own[status] } : null;
    if (type != null && config.types?.[type]) return null;
    for (const rules of Object.values(closedBoxesByType)) if (Object.hasOwn(rules, status)) return { hint: rules[status] };
    return null;
  };
  // F15: filedStatuses keyed by status name, value = directory name. Empty
  // object when no status opts in via `filed: true` (or `filed: '<dirname>'`).
  const filedStatuses = new Map(Object.entries(lifecycle.filedStatuses ?? {}));
  // Types that archive into their own <typeDir>/<archiveDir> rather than the
  // shared <root>/<archiveDir> (default: prompt).
  const archiveNestedTypes = new Set(lifecycle.archiveNestedTypes ?? []);

  // Warn if rootStatuses keys don't match any configured root
  for (const rootKey of Object.keys(rootStatusesRaw)) {
    if (!rootLabels.has(rootKey)) {
      earlyWarnings.push(`Config: statuses.rootStatuses key '${rootKey}' does not match any configured root.`);
    }
  }

  // A floor under the scan surface. Unset (the default) is off, so no existing
  // repo changes behavior. See `applyScanFloor` in src/validate.mjs for why a
  // silent zero-doc pass is the failure mode worth spending a config key on.
  let minDocs = null;
  if (config.minDocs !== undefined && config.minDocs !== null) {
    if (!Number.isInteger(config.minDocs) || config.minDocs < 1) {
      earlyWarnings.push(`Config: minDocs must be a positive integer; ignoring \`${config.minDocs}\`.`);
    } else {
      minDocs = config.minDocs;
    }
  }

  let mode = 'plans';
  if (config.mode === 'handoffs' || config.mode === 'plans') mode = config.mode;
  else earlyWarnings.push(`Config: mode must be 'plans' or 'handoffs'; ignoring \`${config.mode}\`.`);

  let handoffs = 'list';
  if (config.handoffs !== 'single' && config.handoffs !== 'list') {
    earlyWarnings.push(`Config: handoffs must be 'single' or 'list'; ignoring \`${config.handoffs}\`.`);
  } else if (config.handoffs === 'single' && mode !== 'handoffs') {
    earlyWarnings.push("Config: handoffs 'single' applies only with mode 'handoffs'; to limit the waiting prompts of a project that uses plans, set maxPrompts.");
  } else handoffs = config.handoffs;

  let maxPrompts = handoffs === 'single' ? 1 : null;
  if (Object.hasOwn(userConfig, 'maxPrompts')) {
    const limit = userConfig.maxPrompts;
    if (limit === null || (Number.isSafeInteger(limit) && limit >= 1)) maxPrompts = limit;
    else earlyWarnings.push(`Config: maxPrompts must be a whole number from 1 up, or null for no limit; ignoring \`${limit}\`.`);
  }

  const configWarnings = [...earlyWarnings, ...validateConfig(userConfig, config, validStatuses, indexPath)];

  return {
    raw: config,
    dependencyField: config.dependencyField,

    docsRoot,
    docsRoots,
    repoRoot,
    configDir,
    configPath: configPath ?? null,
    configFound: Boolean(configPath),
    // Sibling repositories under a workspace folder, for `<member>:<path>`
    // references (src/workspace-config.mjs).
    workspace: configPath ? await workspaceForRepo(repoRoot) : null,
    mode,
    planning: mode !== 'handoffs',
    maxPrompts,
    promptTracking: config.promptTracking,
    promptTrackingSource,
    settingSources: {
      maxPrompts: Object.hasOwn(userConfig, 'maxPrompts') || Object.hasOwn(userConfig, 'handoffs') ? 'config' : 'default',
      mode: Object.hasOwn(userConfig, 'mode') ? 'config' : 'default',
      root: Object.hasOwn(userConfig, 'root') ? 'config' : 'default',
      'index.path': Object.hasOwn(userConfig.index ?? {}, 'path') ? (legacyIndex ? 'legacy-readme' : 'config') : 'default',
      archiveDir: Object.hasOwn(userConfig, 'archiveDir') ? 'config' : 'default',
    },
    archiveDir: config.archiveDir,
    excludeDirs: new Set(config.excludeDirs),
    externalBodyLinkRoots: Array.isArray(config.externalBodyLinkRoots) ? config.externalBodyLinkRoots : [],
    docsRootPrefix,
    minDocs,

    codeRefs: {
      roots: Array.isArray(config.codeRoots) ? config.codeRoots : [],
      extensions: Array.isArray(config.codeExtensions) ? config.codeExtensions : null,
      excludes: Array.isArray(config.codeExcludes) ? config.codeExcludes : null,
      untouched: [
        ...(Array.isArray(config.codeRefsUntouched) ? config.codeRefsUntouched : []),
        ...planCaps.map(cap => cap.baseline).filter(Boolean),
      ],
    },

    statusOrder,
    validStatuses,
    validTypes,
    typeStatuses,
    typeContextConfig,
    rootValidStatuses,
    staleDaysByStatus,

    lifecycle: { archiveStatuses, isArchive, startableStatuses, skipStaleFor, skipWarningsFor, skipWarningsForByType, skipsWarnings, terminalStatuses, terminalStatusesByType, isTerminal, filedStatuses, archiveNestedTypes, closedBoxesRule },

    validSurfaces,
    validModules,
    moduleRequiredStatuses,

    indexPath,
    indexStartMarker: config.index?.startMarker ?? '<!-- GENERATED:runlist:start -->',
    indexEndMarker: config.index?.endMarker ?? '<!-- GENERATED:runlist:end -->',
    indexSnapshot: config.index?.snapshot ?? 'status',
    archivedHighlightLimit: config.index?.archivedLimit ?? 8,

    context: config.context,
    display: config.display,
    referenceFields: config.referenceFields,
    filing: config.filing,
    planCaps,
    planCapExcludes,
    yardstick: config.yardstick,
    planSize: config.planSize,
    citations: config.citations,
    split: config.split,
    boxLabels: config.boxLabels,
    presets: config.presets,
    configuredPresetNames: new Set(Object.keys(userConfig.presets ?? {})),
    journal: config.journal === true,
    guard: {
      deny: config.guard?.deny !== false,
      promptReads: config.guard?.promptReads === 'deny' ? 'deny' : 'warn',
      sessions: config.guard?.sessions !== false,
    },
    hooks,
    configWarnings,
  };
}
