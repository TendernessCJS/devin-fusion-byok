'use strict';
const { BACKEND_URL } = require('../runtime/port.cjs');
const { modelEfforts, modelSupportsImages } = require('../models/capabilities.cjs');
const { positive, slug, digest, ownUid, has, refKey, nativeUid, effortMetadata, stableOrders,
  NATIVE_ORDER_BASE, BYOK_ORDER_BASE, BYOK_PROVIDER_STRIDE, BYOK_MODEL_STRIDE, BYOK_PROVIDER_LIMIT, BYOK_MODEL_LIMIT, isFastLeadUid, fastLeadSets, leadFamilyTier, leadFamilyBaseFor, fastTargetsOf, fastPairsOf, fastClaimsOf } = require('./identity.cjs');
const { sortByOrder } = require('../models/order.cjs');
const { configFor } = require('./codec.cjs');
const { discoverOfficialRoles, discoverAdditionalNativeRoles, buildRoleLists } = require('./roles.cjs');

function buildCatalog(config = {}, nativeModels = [], allowedUids = null, analysis = null) {
  if (config.enabled === false) {
    return { models: [], routes: {}, fusions: {}, sidekicks: [], hiddenNativeModelUids: [], hiddenFusionUids: [], nativeUids: [], mirrorNativeAllowlist: false };
  }
  const models = [], routes = {}, fusions = {}, leads = [];
  // The fallback must never point at the hosted API: this value becomes the
  // inference address of every BYOK/combination entry, so pointing it at
  // Codeium means every BYOK request silently 404s. The local runtime is the
  // only correct default.
  const inferenceServerUrl = config.inferenceServerUrl || BACKEND_URL;
  const inferenceUrl = new URL(inferenceServerUrl);
  if (!['http:', 'https:'].includes(inferenceUrl.protocol) || inferenceUrl.username || inferenceUrl.password) {
    throw new Error('Invalid inference server URL');
  }
  const rawProviders = Array.isArray(config.providers) ? config.providers : [];
  for (const provider of rawProviders) {
    if (provider && provider.enabled !== false && (typeof provider.id !== 'string' || !provider.id)) {
      throw new Error('Provider id is required');
    }
  }
  const allProviders = rawProviders
    .filter(provider => provider && typeof provider.id === 'string' && provider.id);
  const providerIds = new Set();
  for (const provider of allProviders) {
    if (providerIds.has(provider.id)) throw new Error('Duplicate provider id');
    providerIds.add(provider.id);
  }
  const orderedProviders = sortByOrder(allProviders);
  const providerRanks = new Map(orderedProviders.map((provider, rank) => [provider.id, rank]));
  const modelRanks = new Map(), effortSlots = new Map();
  for (const provider of orderedProviders) {
    sortByOrder(Array.isArray(provider.models) ? provider.models : []).forEach((model, rank) => {
      const key = JSON.stringify([provider.id, model?.id]);
      modelRanks.set(key, rank);
      const efforts = modelEfforts(model).map(effort => ({ effort, order: effortMetadata(effort).order }))
        .sort((a, b) => a.order - b.order || (String(a.effort) < String(b.effort) ? -1 : String(a.effort) > String(b.effort) ? 1 : 0));
      efforts.forEach(({ effort }, slot) => {
        if (slot >= BYOK_MODEL_STRIDE) throw new Error('order_rank_overflow');
        effortSlots.set(key + '|' + (effort ?? ''), slot);
      });
    });
  }
  // The persisted order is authoritative for BOTH surfaces: this iteration
  // order becomes `catalog.models`, which is what the model list renders, while
  // the ranks above become the dimension orders. A config whose array order
  // disagrees with its orders therefore still shows one consistent sequence.
  const providers = orderedProviders.filter(provider => provider.enabled !== false);
  // Fast variants stay routable while disabled: the twin's lead segment needs
  // the variant's route uid, and a disabled variant must not silently drop the
  // Fast toggle off the Fusion card. It emits routes only — never a model row.
  const fastTargetKeys = new Set();
  for (const provider of providers) for (const target of fastTargetsOf(provider)) fastTargetKeys.add(provider.id + '\n' + target);
  // A linked pair whose tiers match exactly merges into ONE picker family: the
  // variant shares the base's family key, label and Effort values, and the two
  // members differ only in their Fast Mode entry — the card's toggle shape.
  const fastBaseOf = new Map(), fastVariantOf = new Map(), variantOwnLabels = new Map(), variantGeneratedFast = new Set();
  for (const provider of providers) {
    const byIdLocal = new Map((Array.isArray(provider.models) ? provider.models : []).map(model => [model?.id, model]));
    const pairs = fastPairsOf(provider);
    for (const [baseId, targetId] of pairs.baseToTarget) {
      fastBaseOf.set(provider.id + '\n' + targetId, byIdLocal.get(baseId));
      fastVariantOf.set(provider.id + '\n' + baseId, byIdLocal.get(targetId));
    }
  }
  const identities = new Set();
  for (const provider of providers) {
    for (const model of sortByOrder(Array.isArray(provider.models) ? provider.models : [])) {
      if (!model) continue;
      const routable = model.enabled !== false || fastTargetKeys.has(provider.id + '\n' + model.id);
      if (!routable) continue;
      if (typeof model.id !== 'string' || !model.id) throw new Error('Model id is required');
      const key = JSON.stringify([provider.id, model.id]);
      if (identities.has(key)) throw new Error('Duplicate provider/model identity');
      identities.add(key);
      const prefix = provider.name || provider.id;
      const familyOwner = fastBaseOf.get(provider.id + '\n' + model.id) || model;
      const sourceLabel = familyOwner.label || familyOwner.id;
      const familyLabel = sourceLabel.startsWith(prefix + ' · ') ? sourceLabel : `${prefix} · ${sourceLabel}`;
      const familyKey = JSON.stringify([provider.id, familyOwner.id]);
      const fastSide = fastVariantOf.has(provider.id + '\n' + model.id) ? { controlType: 2 }
        : fastBaseOf.has(provider.id + '\n' + model.id) ? { order: 1, controlType: 2 } : null;
      const efforts = modelEfforts(model);
      for (const effort of efforts) {
        if (effort !== null && (typeof effort !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(effort))) throw new Error('Invalid effort value');
        const uid = `dfbyok-${slug(provider.id)}-${slug(model.id)}-${digest([provider.id, model.id, effort]).slice(0, 16)}`;
        const contextWindow = positive(model.contextWindow, 272000);
        const maxOutputTokens = Math.min(positive(model.maxOutputTokens, 131072), contextWindow);
        const ownSource = model.label || model.id;
        const ownLabel = fastBaseOf.has(provider.id + '\n' + model.id)
          ? (ownSource.startsWith(prefix + ' · ') ? ownSource : `${prefix} · ${ownSource}`) : null;
        if (ownLabel) variantOwnLabels.set(provider.id + '\n' + model.id, ownLabel);
        const lead = { uid, key: familyKey, familyLabel, providerId: provider.id, model: model.id, effort, fastSide, ownLabel,
          contextWindow, maxOutputTokens, supportsImages: modelSupportsImages(model), inferenceServerUrl };
        if (model.enabled !== false) leads.push(lead);
        routes[uid] = { uid, providerId: provider.id, model: model.id, effort, maxOutputTokens };
      }
    }
  }
  // Fast Mode twins resolve uid-for-uid: a base model names its fast variant,
  // and the twin's lead segment is the variant's own route uid for the SAME
  // effort. The lookup is keyed by exact effort, so a variant lacking that
  // tier simply emits no twin — never a fallback that two tiers would share.
  const routeUidByKey = new Map();
  for (const route of Object.values(routes)) routeUidByKey.set(route.providerId + '\n' + route.model + '\n' + (route.effort ?? ''), route.uid);
  // Twins resolve per-effort and deliberately ignore tiers and enablement, but
  // they share the chain/duplicate defense of fastClaimsOf: a hand-edited chain
  // collapses to its final link and a twice-claimed target twins only for its
  // first claimant — two claimants would share one twin uid and the matrix
  // dedupe would silently swallow one.
  const fastTargetOf = new Map();
  for (const provider of providers) {
    for (const [baseId, targetId] of fastClaimsOf(provider)) fastTargetOf.set(provider.id + '\n' + baseId, targetId);
  }
  const isFastTarget = lead => fastTargetKeys.has(lead.providerId + '\n' + lead.model);
  const hiddenNativeModelUids = [];
  for (const uid of Array.isArray(config.hiddenNativeModelUids) ? config.hiddenNativeModelUids : []) {
    if (typeof uid !== 'string' || !uid || uid.length > 256 || ownUid(uid) || hiddenNativeModelUids.includes(uid)) continue;
    hiddenNativeModelUids.push(uid);
  }
  const hiddenSet = new Set(hiddenNativeModelUids);
  // Every observed native uid minus the ones the user hid. The mirror option
  // needs the unfiltered set: `models` below is exactly what the allowlist
  // already removed, so it cannot be used to widen the allowlist again.
  const nativeUids = [];
  for (const entry of Array.isArray(nativeModels) ? nativeModels : []) {
    const uid = typeof entry?.uid === 'string' ? entry.uid : '';
    if (!uid || ownUid(uid) || hiddenSet.has(uid) || nativeUids.includes(uid)) continue;
    nativeUids.push(uid);
  }
  const officialRoles = analysis ? analysis.catalog.officialRoles : discoverOfficialRoles(nativeModels, hiddenSet, config);
  const { eligibleNativeLeads: additionalNativeLeads, eligibleNativeSidekicks: additionalNativeSidekicks } = analysis
    ? analysis.catalog.additionalRoles : discoverAdditionalNativeRoles(nativeModels, hiddenSet, officialRoles);
  const { eligibleNativeLeads, eligibleNativeSidekicks, hiddenFusionUids } = officialRoles;

  // Labels also identify entries in native sort groups. Disambiguate providers
  // with equal display names without changing stable routing identities.
  const familyKeys = new Map();
  for (const lead of leads) {
    if (!familyKeys.has(lead.familyLabel)) familyKeys.set(lead.familyLabel, new Set());
    familyKeys.get(lead.familyLabel).add(lead.key);
  }
  for (const lead of leads) if (familyKeys.get(lead.familyLabel).size > 1) lead.familyLabel += ` (${lead.providerId}/${lead.model})`;
  // Labels also index native sort groups (Map<label, uid>), and the effort
  // suffix is appended after the family label, so families can still collide
  // on the final label ("Foo" + High vs "Foo High" + none) — or on the family
  // name itself, since a hand-written label may match the generated
  // `(providerId/model)` suffix. Renaming must be family-level: variants of a
  // family share one Lead-dimension value, so splitting a colliding family
  // would strand the other variants. Uids and routes stay untouched, and the
  // outcome only depends on `key`, never on config order.
  const finalLabel = lead => lead.familyLabel + (lead.effort ? ` ${effortMetadata(lead.effort).name}` : '');
  const familiesByKey = new Map();
  for (const lead of leads) {
    const list = familiesByKey.get(lead.key) || [];
    list.push(lead);
    familiesByKey.set(lead.key, list);
  }
  const families = [...familiesByKey.entries()].map(([key, members]) => ({ key, leads: members }));
  // A label claimed by two families — whether as a family name or a variant's
  // final label — marks both families for renaming.
  const owners = new Map();
  const claim = (label, family) => {
    let set = owners.get(label);
    if (!set) owners.set(label, set = new Set());
    set.add(family);
  };
  for (const family of families) {
    claim(family.leads[0].familyLabel, family);
    for (const lead of family.leads) claim(finalLabel(lead), family);
  }
  const affected = new Set();
  for (const set of owners.values()) if (set.size > 1) for (const family of set) affected.add(family);
  const reserved = new Set();
  for (const family of families) {
    if (affected.has(family)) continue;
    reserved.add(family.leads[0].familyLabel);
    for (const lead of family.leads) reserved.add(finalLabel(lead));
  }
  for (const family of [...affected].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    const identity = digest(family.key).slice(0, 8);
    let suffix = identity, candidate;
    for (let counter = 1; ; counter++) {
      candidate = `${family.leads[0].familyLabel} (${suffix})`;
      const free = !reserved.has(candidate) &&
        family.leads.every(lead => !reserved.has(candidate + (lead.effort ? ` ${effortMetadata(lead.effort).name}` : '')));
      if (free) break;
      suffix = `${identity}-${counter + 1}`;
    }
    for (const lead of family.leads) lead.familyLabel = candidate;
    reserved.add(candidate);
    for (const lead of family.leads) reserved.add(finalLabel(lead));
  }
  // Fast-variant own labels bypass the family-level renaming above (the
  // variant shares the base's family yet renders under its own name), so they
  // are resolved here against EVERY ordinary row label and against each other.
  // Ordinary rows reserve their final familyLabel+effort form first; variants
  // then resolve in stable identity order: an exact same-label collision with
  // the base family earns the visible ` · Fast` marker, and whatever still
  // collides — a third model literally carrying that generated name, or two
  // variants alike — takes a deterministic model-id disambiguator. The row
  // label, the Sidekick dimension value and the Fast twin label all read this
  // one resolution, so the three surfaces can never disagree.
  const effortSuffixOf = lead => lead.effort ? ` ${effortMetadata(lead.effort).name}` : '';
  const rowLabels = new Set(), variantLeads = [];
  for (const lead of leads) {
    if (lead.ownLabel) { variantLeads.push(lead); continue; }
    rowLabels.add(lead.familyLabel + effortSuffixOf(lead));
  }
  const variantGroups = new Map();
  for (const lead of variantLeads) {
    const key = lead.providerId + '\n' + lead.model;
    if (!variantGroups.has(key)) variantGroups.set(key, []);
    variantGroups.get(key).push(lead);
  }
  for (const key of [...variantGroups.keys()].sort()) {
    const group = variantGroups.get(key);
    const first = group[0];
    let candidate = first.ownLabel;
    if (candidate === first.familyLabel) {
      candidate += ' · Fast'; // i18n-data: part of a catalog model label sent to Devin (catalog data, not panel copy)
      variantGeneratedFast.add(key);
    }
    const collides = base => group.some(lead => rowLabels.has(base + effortSuffixOf(lead)));
    if (collides(candidate)) {
      let attempt = `${candidate} (${first.model})`, counter = 1;
      while (collides(attempt)) { counter += 1; attempt = `${candidate} (${first.model}-${counter})`; }
      candidate = attempt;
    }
    for (const lead of group) {
      lead.ownLabel = candidate;
      rowLabels.add(candidate + effortSuffixOf(lead));
    }
    variantOwnLabels.set(key, candidate);
  }
  for (const lead of leads) {
    const effort = effortMetadata(lead.effort);
    models.push(configFor({ ...lead, label: (lead.ownLabel || lead.familyLabel) + (lead.effort ? ` ${effort.name}` : ''),
      hiddenFromSorts: Boolean(lead.ownLabel),
      familyUid: 'dfbyok-family-' + digest(lead.key).slice(0, 16),
      family: { modelFamilyLabel: lead.familyLabel, entries: [{ key: 'Effort', value: effort },
        ...(lead.fastSide ? [{ key: 'Fast Mode', value: lead.fastSide }] : [])] } }));
  }

  const roleSelection = buildRoleLists(config, nativeModels, allowedUids, analysis);
  // Explicit role exclusions resolve into concrete uids: a BYOK ref maps to
  // every emitted effort route, a native ref marks its uid and then expands
  // through the role item's memberUids so excluding any family member retires
  // the whole family. Merely unselected uids are never treated as excluded —
  // legitimate uid-split fallbacks like swe-odd must keep resolving.
  const excludedRoleUids = { lead: new Set(), sidekick: new Set() };
  for (const role of ['lead', 'sidekick']) {
    for (const ref of Array.isArray(config.roleExclusions?.[role]) ? config.roleExclusions[role] : []) {
      if (typeof ref?.nativeUid === 'string') { excludedRoleUids[role].add(ref.nativeUid); continue; }
      for (const [uid, route] of Object.entries(routes)) {
        if (route.providerId === ref?.providerId && route.model === ref?.model) excludedRoleUids[role].add(uid);
      }
    }
    for (const item of roleSelection[role]) {
      const members = item.native ? (item.memberUids || [item.ref.nativeUid]) : [];
      if (members.some(uid => excludedRoleUids[role].has(uid))) for (const uid of members) excludedRoleUids[role].add(uid);
    }
  }
  const selectedLeadKeys = new Set(roleSelection.lead.filter(item => item.selected).map(item => refKey(item.ref)));
  const selectedSidekickKeys = new Set(roleSelection.sidekick.filter(item => item.selected).map(item => refKey(item.ref)));

  // A fast variant never emits on its own: it is reachable through the twin
  // entries of its base model, so emitting it as a plain Lead or Sidekick
  // would offer two roads to the same model.
  const selectedImportedLeads = leads.filter(lead => selectedLeadKeys.has(refKey({ providerId: lead.providerId, model: lead.model })) && !isFastTarget(lead));
  // Lead role items group official uids into effort families; expand every
  // selected family's member uids so the whole series emits combinations.
  // Fast leads are never emitted: our matrix entries cannot carry the Fast
  // Mode order the official Fast variants carry (declaring one would add a
  // third Fast Mode option), so an emitted fast lead would duplicate its
  // non-fast twin dimension for dimension. `staleFusionUids`/`resolveAssignment`
  // also treat a fast lead uid as illegitimate — not emitting keeps all three
  // in step. Which uids are fast is read from the observed Fast Mode dimension
  // rather than a uid suffix: the upstream catalog marks the same concept as
  // `-fast` on Claude models, `-priority` on the GPT ones and `-lightning`
  // behind a tier token on the SWE Ultrafast variants. Sidekicks are
  // untouched: the official Sidekick dimension has no sub-tiers, so a fast
  // sidekick uid is a legitimate value of its own.
  // Only an explicit observation counts as non-fast: a Fast Mode=0 record,
  // or another sub-tier dimension (Speed) proving the series exists without
  // Fast Mode. Missing metadata says nothing — the suffix fallback decides.
  const { fast: fastLeadUids, nonFast: nonFastLeadUids } = fastLeadSets(nativeModels);
  const selectedNativeLeadUids = new Set(), selectedNativeSidekickUids = new Set();
  for (const [role, items, set] of [['lead', roleSelection.lead, selectedNativeLeadUids], ['sidekick', roleSelection.sidekick, selectedNativeSidekickUids]]) {
    for (const item of items) {
      if (!item.selected || !item.native) continue;
      for (const uid of item.memberUids || [item.ref.nativeUid]) {
        if (role === 'lead' && isFastLeadUid(uid, fastLeadUids, nonFastLeadUids)) continue;
        set.add(uid);
      }
    }
  }
  const selectedNativeLeadPool = [...additionalNativeLeads.values()].filter(native => selectedNativeLeadUids.has(native.uid));
  // The picker dedupes combinations by (Lead, Effort): an alias row and its
  // tier-token sibling carrying the same Effort value would both emit, and one
  // would silently shadow the other. Keep a single member per (family base,
  // effort order+name), preferring the uid that carries its own tier token.
  const effortGroups = new Map();
  const effortKeyOf = native => {
    const eff = native.effortDimension;
    if (!eff || !Number.isSafeInteger(eff.order) || typeof eff.name !== 'string' || !eff.name) return null;
    return leadFamilyBaseFor(native.uid, native.fusionMetadata) + '|' + eff.order + '|' + eff.name;
  };
  for (const native of selectedNativeLeadPool) {
    const key = effortKeyOf(native);
    if (key === null) continue;
    if (!effortGroups.has(key)) effortGroups.set(key, []);
    effortGroups.get(key).push(native);
  }
  const effortWinners = new Set();
  for (const group of effortGroups.values()) {
    group.sort((a, b) => {
      const at = leadFamilyTier(a.uid) ? 0 : 1, bt = leadFamilyTier(b.uid) ? 0 : 1;
      return at - bt || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0);
    });
    effortWinners.add(group[0].uid);
  }
  const selectedAdditionalNativeLeads = selectedNativeLeadPool.filter(native => {
    const key = effortKeyOf(native);
    return key === null || effortWinners.has(native.uid);
  });
  const selectedAdditionalNativeSidekicks = [...additionalNativeSidekicks.values()].filter(native => selectedNativeSidekickUids.has(native.uid));

  const sidekicks = [], seenSidekicks = new Set();
  const leadFamilies = new Map();
  for (const lead of leads) {
    if (!leadFamilies.has(lead.key)) leadFamilies.set(lead.key, []);
    leadFamilies.get(lead.key).push(lead);
  }
  for (const [key, candidates] of leadFamilies) {
    // Official Sidekick values are variant-level (the effort is baked into the
    // value's name, e.g. "Claude Sonnet 5.5 Medium"), so a selected BYOK family
    // emits every variant — the sidekick's effort becomes a real choice instead
    // of silently resolving to the provider default.
    // A merged fast family holds two models under one key: test every member's
    // ref, or selecting the variant alone would silently emit nothing.
    if (!candidates.some(lead => selectedSidekickKeys.has(refKey({ providerId: lead.providerId, model: lead.model })))) continue;
    for (const lead of candidates) {
      // Member-level selection, matching the candidates.sidekick filter: a
      // merged fast family holds two models, and excluding one must not leave
      // its values in this list while the matrix correctly omits its combos.
      if (!selectedSidekickKeys.has(refKey({ providerId: lead.providerId, model: lead.model }))) continue;
      if (seenSidekicks.has(lead.uid)) continue;
      seenSidekicks.add(lead.uid);
      sidekicks.push({ uid: lead.uid, native: false, providerId: lead.providerId, model: lead.model,
        label: (lead.ownLabel || lead.familyLabel) + (lead.effort ? ` ${effortMetadata(lead.effort).name}` : '') });
    }
  }
  for (const native of [...eligibleNativeSidekicks.values()].sort((a, b) => a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0)) {
    const ref = { nativeUid: native.uid };
    if (!seenSidekicks.has(native.uid) && selectedSidekickKeys.has(refKey(ref))) {
      seenSidekicks.add(native.uid);
      sidekicks.push({ uid: native.uid, label: native.label, native: true, harnessUids: native.harnessUids, dimension: native.dimension });
    }
  }

  const importedCandidate = lead => ({ ...lead, native: false,
    ref: { providerId: lead.providerId, model: lead.model, effort: lead.effort },
    label: (lead.ownLabel || lead.familyLabel) + (lead.effort ? ` · ${effortMetadata(lead.effort).name}` : ' · 默认档位') }); // i18n-data: part of a catalog model label sent to Devin (catalog data, not panel copy)
  const candidates = {
    lead: [...selectedImportedLeads.map(importedCandidate), ...selectedAdditionalNativeLeads.map(native => ({
      ...native, native: true, ref: { nativeUid: native.uid },
      contextWindow: positive(native.maxTokens, 272000),
      maxOutputTokens: Math.min(positive(native.maxOutputTokens, 16384), positive(native.maxTokens, 272000)),
      inferenceServerUrl,
    }))],
    sidekick: [...leads.filter(lead => selectedSidekickKeys.has(refKey({ providerId: lead.providerId, model: lead.model }))).map(importedCandidate),
      ...selectedAdditionalNativeSidekicks.map(native => ({ ...native, native: true, ref: { nativeUid: native.uid } }))],
  };
  // A fast-target route is only a legitimate fusion lead while its base model
  // is itself a selected, enabled lead candidate at the exact same effort. The
  // picker remembers combination uids across rebuilds, so a twin uid survives
  // the base being disabled or deselected — and because a disabled variant
  // keeps its routes, the uid-split fallback would otherwise keep resolving a
  // fast lead nothing emits anymore. The map carries every linked fast-target
  // route uid (false by default) so resolution can tell "linked but inactive"
  // apart from "active right now" without re-deriving the role graph.
  const fastTargetLeadActive = new Map();
  const fastBaseByTarget = new Map();
  for (const [baseKey, targetId] of fastTargetOf) {
    const providerId = baseKey.slice(0, baseKey.indexOf('\n'));
    fastBaseByTarget.set(providerId + '\n' + targetId, baseKey.slice(baseKey.indexOf('\n') + 1));
  }
  const activeLeadKeys = new Set();
  for (const item of candidates.lead) {
    if (item.native) continue;
    activeLeadKeys.add(item.ref.providerId + '\n' + item.ref.model + '\n' + (item.ref.effort ?? ''));
  }
  for (const route of Object.values(routes)) {
    const baseId = fastBaseByTarget.get(route.providerId + '\n' + route.model);
    if (baseId === undefined) continue;
    fastTargetLeadActive.set(route.uid, activeLeadKeys.has(route.providerId + '\n' + baseId + '\n' + (route.effort ?? '')));
  }
  // Mirror our members into the official Fusion family card: official-shaped
  // `fusion-<lead>-sidekick-<side>` uids with self-declared dimension values
  // make BYOK models selectable in the native Lead/Effort/Sidekick dropdowns.
  // The picker derives each dimension's choices from entries sharing the Lead
  // value, so every lead needs the full cross product of sidekicks (and its own
  // effort variants) or the dropdown locks to a single value. Native members
  // reuse the official dimension identity (name+order) when observed, so our
  // values merge into the official options instead of duplicating them.
  // Entries colliding with an official fusion uid are skipped — the official
  // catalog already covers them and a duplicate would shadow the official entry.
  const matrixUids = new Set(), matrixModels = [];
  // Native uids can be eligible in both roles; keep role-specific harnesses
  // separate so a uid used as sidekick never inherits the fusion lead harness.
  const nativeHarnessUids = new Map(), nativeLeadHarnessUids = new Map();
  for (const native of [...eligibleNativeSidekicks.values(), ...additionalNativeSidekicks.values()]) {
    if (!nativeHarnessUids.has(native.uid)) nativeHarnessUids.set(native.uid, native.harnessUids);
  }
  for (const native of [...eligibleNativeLeads.values(), ...additionalNativeLeads.values()]) {
    if (!nativeLeadHarnessUids.has(native.uid)) nativeLeadHarnessUids.set(native.uid, native.leadHarnessUids || native.harnessUids);
  }
  const officialFusionUids = new Set();
  for (const entry of Array.isArray(nativeModels) ? nativeModels : []) {
    const observedUid = typeof entry?.uid === 'string' ? entry.uid : '';
    if (observedUid.startsWith('fusion-') && !observedUid.includes('dfbyok')) officialFusionUids.add(observedUid);
  }
  const sidekickPools = new Map();
  for (const item of candidates.sidekick) {
    const key = item.native ? `native${item.uid}` : item.key;
    if (!sidekickPools.has(key)) sidekickPools.set(key, []);
    sidekickPools.get(key).push(item);
  }
  // Native pools are single-member (one uid per key); BYOK pools hold every
  // effort variant of the family and all of them become selectable values.
  const sidekickReps = [...sidekickPools.values()].flatMap(variants =>
    variants[0].native ? [variants[0]] : variants);
  // One Lead's dropdown carries every selected sidekick at once and the picker
  // drops a duplicate order silently, so a shared official number has to be
  // settled here: the first claimant (by order, then uid) keeps it and the rest
  // fall into the native band with their official name intact — the value keeps
  // merging by name, only its position moves.
  const officialSideOrders = new Map();
  const takenSideOrders = new Set();
  for (const sidekick of sidekickReps
    .filter(item => item.native && item.dimension && Number.isSafeInteger(item.dimension.order))
    .sort((a, b) => a.dimension.order - b.dimension.order || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))) {
    if (takenSideOrders.has(sidekick.dimension.order)) continue;
    takenSideOrders.add(sidekick.dimension.order);
    officialSideOrders.set(sidekick.uid, sidekick.dimension.order);
  }
  const pairs = [], customLeadSlots = new Map(), customSideSlots = new Map();
  for (const lead of candidates.lead) {
    for (const sidekick of sidekickReps) {
      // Only emit pairs with at least one added member (a BYOK model or a
      // native model outside the official dimension list): official lead ×
      // official sidekick stays the native catalog's authority — emitting
      // combinations it does not offer would invent unsupported pairs.
      if (lead.native && lead.leadDimension && sidekick.native && sidekick.dimension) continue;
      // Official combinations never pair a model with itself: the observed
      // grid leaves every same-family tuple empty (Sonnet 5.5 leads lack a
      // Sonnet 5.5 sidekick; GPT-5.6 Sol lacks GPT-5.6 Sol High). Match at
      // family level — same provider/model key for BYOK, same uid family
      // base for natives — so cross-effort self-pairs are filtered too.
      if (lead.native === sidekick.native &&
          (lead.native ? leadFamilyBaseFor(lead.uid, lead.fusionMetadata) === leadFamilyBaseFor(sidekick.uid, sidekick.fusionMetadata)
                       : lead.key === sidekick.key)) continue;
      const uid = `fusion-${lead.uid}-sidekick-${sidekick.uid}`;
      if (matrixUids.has(uid) || officialFusionUids.has(uid)) continue;
      const leadDim = lead.native ? (lead.leadDimension ? lead.leadDimension.name : lead.leadBaseLabel || lead.label)
        : lead.familyLabel;
      const sideDim = sidekick.native && sidekick.dimension ? sidekick.dimension.name
        : sidekick.native ? sidekick.label
        : (sidekick.ownLabel || sidekick.familyLabel) + (sidekick.effort ? ` ${effortMetadata(sidekick.effort).name}` : '');
      if (!(lead.native && lead.leadDimension)) customLeadSlots.set(leadDim,
        { providerId: lead.native ? '' : lead.providerId, key: lead.native ? '' : lead.key });
      const officialSide = sidekick.native && sidekick.dimension && officialSideOrders.has(sidekick.uid);
      if (!officialSide) {
        customSideSlots.set(sideDim, {
          base: sidekick.native ? `native:${sidekick.uid}` : `byok:${sidekick.key}`,
          slot: sidekick.native ? (sidekick.dimension ? sidekick.dimension.order : 0) : effortMetadata(sidekick.effort).order,
          providerId: sidekick.native ? '' : sidekick.providerId,
          // The order key is the model's own identity, not the merged family
          // key: a fast variant has its own rank/slot stride, and keying by
          // family would collide its orders with the base's same-tier values.
          key: sidekick.native ? '' : JSON.stringify([sidekick.providerId, sidekick.model]),
          effort: sidekick.native ? null : (sidekick.effort ?? null),
          model: sidekick.native ? '' : sidekick.familyLabel,
        });
      }
      pairs.push({ lead, sidekick, leadDim, sideDim, uid });
    }
  }
  // Custom dimension values take orders well above the official range. Three
  // bands keep official < native < BYOK: native values keep hash orders in the
  // 0x10000000 band, and BYOK values start at 0x20000000 where provider rank
  // strides a whole 0x10000 and model rank strides 0x40 — so an inserted
  // provider or model can never slide an already-assigned order into another
  // value's slot. The ranks themselves come from each item's persisted order
  // (array order for legacy configs): orders only move when the user moves an
  // entry or appends one, so a catalog rebuild no longer reassigns numbers
  // that caches and the picker already saw — two different names on one order
  // make the picker drop one silently (it dedupes dimension values by order).
  // Native sidekick values additionally take consecutive slots inside a
  // FAMILY (sorted by effort tier), so a model's variants stay adjacent in
  // the dropdown instead of scattering.
  const byokOrder = (providerId, key, slot = 0) => {
    const providerRank = providerRanks.get(providerId), modelRank = modelRanks.get(key);
    if (providerRank === undefined || modelRank === undefined) throw new Error('order_rank_missing');
    if (providerRank >= BYOK_PROVIDER_LIMIT || modelRank >= BYOK_MODEL_LIMIT) throw new Error('order_rank_overflow');
    return BYOK_ORDER_BASE + providerRank * BYOK_PROVIDER_STRIDE + modelRank * BYOK_MODEL_STRIDE + slot;
  };
  // The three order bands must never intersect: the picker dedupes dimension
  // values by order, so two names sharing one number make one of them vanish
  // silently. Official Fusion values keep their own small integers, native
  // non-Fusion values live in the 0x10000000 band, BYOK values start at
  // 0x20000000. This guard turns a future span/base change that breaks the
  // separation into a loud failure instead of a missing dropdown entry.
  const officialCeiling = list => {
    let max = -1;
    for (const value of list || []) if (Number.isSafeInteger(value) && value > max) max = value;
    return max;
  };
  const assertNativeBand = (order, ceiling) => {
    if (!Number.isSafeInteger(order) || order < NATIVE_ORDER_BASE || order >= BYOK_ORDER_BASE || order <= ceiling) {
      throw new Error('order_band_conflict');
    }
  };
  const leadOrders = new Map(), customNativeLeads = [];
  for (const [name, v] of customLeadSlots) {
    if (!v.providerId) { customNativeLeads.push(name); continue; }
    leadOrders.set(name, byokOrder(v.providerId, v.key));
  }
  const leadCeiling = officialCeiling(roleSelection.reservedLeadOrders);
  for (const [name, order] of stableOrders(customNativeLeads,
    [...roleSelection.reservedLeadOrders, ...leadOrders.values()])) {
    assertNativeBand(order, leadCeiling);
    leadOrders.set(name, order);
  }
  const sideGroups = new Map(), sideOrders = new Map();
  const usedSideOrders = new Set(roleSelection.reservedSidekickOrders);
  for (const [name, v] of customSideSlots) {
    if (!v.providerId) {
      if (!sideGroups.has(v.base)) sideGroups.set(v.base, []);
      sideGroups.get(v.base).push({ name, slot: v.slot });
      continue;
    }
    const order = byokOrder(v.providerId, v.key, effortSlots.get(v.key + '|' + (v.effort ?? '')) ?? 0);
    usedSideOrders.add(order);
    sideOrders.set(name, order);
  }
  const sideBaseOrders = stableOrders([...sideGroups.keys()], usedSideOrders);
  const sideCeiling = officialCeiling(roleSelection.reservedSidekickOrders);
  for (const [base, group] of sideGroups) {
    group.sort((a, b) => a.slot - b.slot || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let order = sideBaseOrders.get(base);
    for (const { name } of group) {
      while (usedSideOrders.has(order)) order++;
      assertNativeBand(order, sideCeiling);
      usedSideOrders.add(order);
      sideOrders.set(name, order);
    }
  }
  for (const { lead, sidekick, leadDim, sideDim, uid } of pairs) {
    matrixUids.add(uid);
    const leadLabel = lead.native ? lead.label
      : lead.familyLabel + (lead.effort ? ` ${effortMetadata(lead.effort).name}` : '');
    const label = `Fusion (${leadLabel} + ${sideDim})`;
    const leadOrder = lead.native && lead.leadDimension ? lead.leadDimension.order : leadOrders.get(leadDim);
    const effort = lead.native ? lead.effortDimension || null
      : lead.effort ? effortMetadata(lead.effort) : null;
    const sideOrder = sidekick.native && sidekick.dimension && officialSideOrders.has(sidekick.uid)
      ? officialSideOrders.get(sidekick.uid) : sideOrders.get(sideDim);
    fusions[uid] = { uid, label, leadUid: lead.uid, sidekickUid: sidekick.uid,
      leadNative: lead.native, sidekickNative: sidekick.native,
      ...(lead.native ? { leadHarnessUids: lead.leadHarnessUids } : {}),
      ...(sidekick.native ? { sidekickHarnessUids: sidekick.harnessUids } : {}) };
    matrixModels.push(configFor({ ...lead, uid, label,
      inferenceServerUrl,
      // The combination runs the Lead on its own execution channel:
      // ['fusion', ...lead harnesses] for a native lead, the bare ['fusion']
      // router for a BYOK lead — the same rule resolveAssignment applies.
      // The sidekick is resolved by its own router, so no sidekick harness
      // ever lands on a combination entry.
      harnessUids: lead.native && Array.isArray(lead.leadHarnessUids) && lead.leadHarnessUids.length
        ? lead.leadHarnessUids : ['fusion'],
      family: { modelFamilyLabel: 'Fusion', entries: [
        { key: 'Lead', value: { order: leadOrder, name: leadDim, controlType: 3 } },
        ...(effort ? [{ key: 'Effort', value: { order: effort.order, name: effort.name, controlType: 1 } }] : []),
        { key: 'Sidekick', value: { order: sideOrder, name: sideDim, controlType: 3 } },
        // Official shape for the two informational dimensions: no order (they
        // are not selectable), a controlType only on Fast Mode, and a name only
        // on Recommended Sidekick. Our entries then merge into the official
        // values instead of inventing extra buckets.
        { key: 'Fast Mode', value: { controlType: 2 } },
        { key: 'Recommended Sidekick', value: { name: sideDim } },
      ] }, familyUid: 'fusion', fusion: true, kind: 'matrix' }));

    // The Fast Mode twin: byte-identical dimensions except Fast Mode carrying
    // the official "on" shape {order: 1, controlType: 2}. The picker's toggle
    // only renders when exactly two unnamed values exist, so the base entry
    // keeps its orderless shape — declaring order 0 there would split the
    // official bucket. The twin only exists when the fast variant has a route
    // for this exact effort; a disabled variant or provider emits nothing.
    if (!lead.native) {
      const target = fastTargetOf.get(lead.providerId + '\n' + lead.model);
      const fastUid = target ? routeUidByKey.get(lead.providerId + '\n' + target + '\n' + (lead.effort ?? '')) : null;
      if (fastUid) {
        const twinUid = `fusion-${fastUid}-sidekick-${sidekick.uid}`;
        if (!matrixUids.has(twinUid) && !officialFusionUids.has(twinUid)) {
          matrixUids.add(twinUid);
          // The twin leads on the variant, so its label names the variant —
          // the session tile then matches the resolved main model. Only the
          // label changes: the Lead dimension keeps the base name, or the
          // values would split into two buckets.
          const variantOwn = variantOwnLabels.get(lead.providerId + '\n' + target);
          const twinLeadLabel = variantOwn ? variantOwn + (lead.effort ? ` ${effortMetadata(lead.effort).name}` : '') : leadLabel;
          const twinLabel = variantOwn
            // The disambiguated variant label may already carry the generated
            // ` · Fast` marker; appending the outer one again would read as a
            // double suffix. The Fast Mode metadata still carries the toggle.
            ? `Fusion (${twinLeadLabel} + ${sideDim})` + (variantGeneratedFast.has(lead.providerId + '\n' + target) ? '' : ' · Fast')
            : label + ' · Fast'; // i18n-data: part of a catalog model label sent to Devin (catalog data, not panel copy)
          fusions[twinUid] = { uid: twinUid, label: twinLabel, leadUid: fastUid, sidekickUid: sidekick.uid,
            leadNative: false, sidekickNative: sidekick.native,
            ...(sidekick.native ? { sidekickHarnessUids: sidekick.harnessUids } : {}) };
          matrixModels.push(configFor({ ...lead, uid: twinUid, label: twinLabel,
            inferenceServerUrl,
            harnessUids: ['fusion'],
            family: { modelFamilyLabel: 'Fusion', entries: [
              { key: 'Lead', value: { order: leadOrder, name: leadDim, controlType: 3 } },
              ...(effort ? [{ key: 'Effort', value: { order: effort.order, name: effort.name, controlType: 1 } }] : []),
              { key: 'Sidekick', value: { order: sideOrder, name: sideDim, controlType: 3 } },
              { key: 'Fast Mode', value: { order: 1, controlType: 2 } },
              { key: 'Recommended Sidekick', value: { name: sideDim } },
            ] }, familyUid: 'fusion', fusion: true, kind: 'matrix' }));
        }
      }
    }
  }
  // Matrix entries lead the list, matching the order the picker saw before the
  // named-preset pipeline was retired.
  return { models: [...matrixModels, ...models], routes, fusions, sidekicks, hiddenNativeModelUids, hiddenFusionUids, matrixUids, nativeHarnessUids, nativeLeadHarnessUids, fastLeadUids, nonFastLeadUids, excludedRoleUids, fastTargetLeadActive, sidekickOrderDrift: officialRoles.sidekickOrderDrift || [],
    nativeUids, mirrorNativeAllowlist: config.mirrorNativeAllowlist === true,
    rolePool: Object.fromEntries(Object.entries(candidates).map(([role, items]) => [role, items.map(item => ({ ref: item.ref, label: item.label, uid: item.uid }))])),
    lastFusionSelection: typeof config.lastFusionSelection === 'string' ? config.lastFusionSelection : undefined };
}

// Which surface an entry was observed through decides whether it can appear in
// a model picker at all: the configs RPCs are selectable catalogs, user_status
// is the account entitlement list (a superset containing legacy/internal rows).
// Read-only consumers (panel state, assignment resolution, the extension
// facade) must never lose the whole catalog to one malformed config entry:
// the strict validation above guards the write path, while this degraded
// wrapper retries once with the offending pieces removed and otherwise serves
// an empty catalog. `onError` receives a fixed enum ('sanitized' | 'empty')
// so callers can dedupe their log lines by signature.
function emptyCatalog() {
  return { models: [], routes: {}, fusions: {}, sidekicks: [], hiddenNativeModelUids: [], hiddenFusionUids: [],
    matrixUids: new Set(), nativeHarnessUids: new Map(), nativeLeadHarnessUids: new Map(),
    fastLeadUids: new Set(), nonFastLeadUids: new Set(), excludedRoleUids: { lead: new Set(), sidekick: new Set() }, fastTargetLeadActive: new Map(),
    sidekickOrderDrift: [], nativeUids: [], mirrorNativeAllowlist: false, rolePool: { lead: [], sidekick: [] } };
}

function sanitizedConfig(config) {
  const clean = { ...config };
  if (clean.inferenceServerUrl !== undefined) {
    let valid = typeof clean.inferenceServerUrl === 'string';
    if (valid) {
      try {
        const url = new URL(clean.inferenceServerUrl);
        valid = ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
      } catch { valid = false; }
    }
    if (!valid) delete clean.inferenceServerUrl;
  }
  const seenProviders = new Set();
  clean.providers = (Array.isArray(clean.providers) ? clean.providers : [])
    .filter(provider => {
      if (!provider || typeof provider.id !== 'string' || !provider.id) return false;
      if (seenProviders.has(provider.id)) return false;
      seenProviders.add(provider.id);
      return true;
    })
    .map(provider => {
      if (!Array.isArray(provider.models)) return provider;
      const seenModels = new Set();
      const models = provider.models
        .filter(model => {
          if (!model || typeof model.id !== 'string' || !model.id) return false;
          const key = JSON.stringify([provider.id, model.id]);
          if (seenModels.has(key)) return false;
          seenModels.add(key);
          return true;
        })
        .map(model => {
          if (!Array.isArray(model.efforts) || !model.efforts.length) return model;
          // Dropping every invalid effort can empty the list, which simply
          // hands the model back to reasoningEffort or the id heuristic.
          const efforts = model.efforts.filter(value => typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value));
          return efforts.length === model.efforts.length ? model : { ...model, efforts };
        });
      return { ...provider, models };
    });
  return clean;
}

function safeCatalog(config, nativeModels, allowedUids, analysis, onError) {
  try { return buildCatalog(config, nativeModels, allowedUids, analysis); } catch {}
  try {
    const catalog = buildCatalog(sanitizedConfig(config), nativeModels, allowedUids, analysis);
    onError?.('sanitized');
    return catalog;
  } catch {}
  onError?.('empty');
  return emptyCatalog();
}

module.exports = { buildCatalog, safeCatalog };
