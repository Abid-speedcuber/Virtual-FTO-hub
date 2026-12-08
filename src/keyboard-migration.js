import { parseTrigger, modifierOf, MODIFIERS } from './keyboard-engine.js';

const key = (steps) => steps.map((step) => step.map(modifierOf).sort().join('+')).join(' ');
const compatible = (a, b) =>
  a === b || (modifierOf(a) === modifierOf(b) && (MODIFIERS.includes(a) || MODIFIERS.includes(b)));
const same = (a, b) =>
  a.length === b.length &&
  a.every(
    (step, i) =>
      step.length === b[i].length &&
      step.every((token) => b[i].some((other) => compatible(token, other))),
  );
const text = (steps) => steps.map((step) => [...new Set(step)].sort().join('+')).join(' ');
const subsets = (items) =>
  items.reduce((all, item) => [...all, ...all.map((set) => [...set, item])], [[]]);

function transformed(action, modifiers, depth, slice) {
  let kind = action.kind,
    count = action.depth;
  if (depth !== undefined) {
    kind = 'wide';
    count = depth;
  }
  if (modifiers.some((m) => m.action.type === 'hold-wide')) {
    kind = 'wide';
    count = depth ?? 2;
  }
  if (slice || modifiers.some((m) => m.action.type === 'hold-slice')) {
    kind = 'slice';
    count = depth ?? (action.kind === 'slice' ? action.depth : 2);
  }
  const changed = { ...action, kind, depth: count };
  if (action.kind === 'default' && kind !== 'default') changed.followDirection = true;
  if (modifiers.some((m) => m.action.type === 'hold-reverse')) changed.dir *= -1;
  return changed;
}

function suffixOptions(bindings, type, size) {
  return [
    null,
    ...[
      ...new Map(
        bindings.map((binding) => [binding.trigger + JSON.stringify(binding.action), binding]),
      ).values(),
    ]
      .filter((b) => b.action.type === type && (type !== 'depth' || b.action.depth <= size))
      .flatMap((binding) => {
        const steps = parseTrigger(binding.trigger);
        const options = [{ binding, prefix: steps, keys: [] }];
        if (steps.length === 1) {
          options.push({ binding, prefix: [], keys: steps[0] });
          // Releasing Shift/Ctrl after a shifted number keeps that held suffix.
          for (const remaining of subsets(steps[0]).filter(
            (set) => set.length && set.length < steps[0].length,
          ))
            options.push({ binding, prefix: steps, keys: remaining });
        }
        return options;
      }),
  ];
}

const expansions = new Map();
let cachedBindings = 0;

// Expand the old transform rules once. Runtime dispatch only executes saved
// literal bindings; deleting an expanded binding never regenerates it.
export function migrateLiteralBindings(config, size = 20) {
  if (config.literalVersion === 1) return config;
  const signature = JSON.stringify([
    size,
    config.modes.map(({ id, bindings, keyRoles }) => ({ id, bindings, keyRoles })),
  ]);
  const cached = expansions.get(signature);
  if (cached) {
    for (let i = 0; i < config.modes.length; i++)
      config.modes[i].bindings.push(...structuredClone(cached[i]));
    config.literalVersion = 1;
    return config;
  }
  const lengths = config.modes.map((mode) => mode.bindings.length);
  const all = config.modes.flatMap((mode) => mode.bindings);
  for (const mode of config.modes) {
    const originals = [...mode.bindings];
    const groups = new Map(),
      longerPrefixes = new Map();
    const rememberPrefixes = (steps) => {
      for (let n = 1; n < steps.length; n++) {
        const prefix = steps.slice(0, n),
          id = key(prefix);
        if (!longerPrefixes.has(id)) longerPrefixes.set(id, []);
        longerPrefixes.get(id).push(prefix);
      }
    };
    for (const binding of originals) {
      const steps = parseTrigger(binding.trigger),
        id = key(steps);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push({ steps, type: binding.action.type });
      rememberPrefixes(steps);
    }
    let serial = 0;
    const ids = new Set(originals.map((binding) => binding.id));
    const add = (steps, action, suffixTrigger) => {
      if (steps.length > 12 || steps.some((step) => new Set(step).size > 5)) return;
      steps = steps.map((step) => [...new Set(step)].sort());
      const id = key(steps),
        group = groups.get(id) ?? [];
      if (group.some((other) => same(other.steps, steps))) return;
      for (let n = 1; n < steps.length; n++)
        if (
          (groups.get(key(steps.slice(0, n))) ?? []).some(
            (other) =>
              !other.type.startsWith('hold-') &&
              !['depth', 'suffix-slice'].includes(other.type) &&
              same(other.steps, steps.slice(0, n)),
          )
        )
          return;
      if (
        !action.type.startsWith('hold-') &&
        !['depth', 'suffix-slice'].includes(action.type) &&
        (longerPrefixes.get(id) ?? []).some((prefix) => same(prefix, steps))
      )
        return;
      group.push({ steps, type: action.type });
      groups.set(id, group);
      rememberPrefixes(steps);
      while (ids.has(`literal-${mode.id}-${++serial}`)) {
        /* Keep custom IDs. */
      }
      ids.add(`literal-${mode.id}-${serial}`);
      mode.bindings.push({
        id: `literal-${mode.id}-${serial}`,
        trigger: text(steps),
        action,
        ...(suffixTrigger ? { suffixTrigger } : {}),
      });
    };
    const ordinary = Object.entries(mode.keyRoles ?? {})
      .filter(
        ([code, role]) => ['move', 'action'].includes(role) && MODIFIERS.includes(modifierOf(code)),
      )
      .map(([code]) => ({ trigger: code, action: { type: 'ordinary' } }));
    const holds = [
      ...ordinary,
      ...new Map(
        originals.map((binding) => [binding.trigger + JSON.stringify(binding.action), binding]),
      ).values(),
    ].filter((b) =>
      ['ordinary', 'hold-slice', 'hold-wide', 'hold-reverse'].includes(b.action.type),
    );
    const byType = new Map();
    for (const hold of holds) {
      if (!byType.has(hold.action.type)) byType.set(hold.action.type, []);
      byType.get(hold.action.type).push(hold);
    }
    let combinations = [[]];
    for (const choices of byType.values())
      combinations = combinations.flatMap((set) => [set, ...choices.map((hold) => [...set, hold])]);
    const controls = originals
      .filter(
        (binding) =>
          !['move', 'rotate'].includes(binding.action.type) &&
          !binding.action.type.startsWith('hold-'),
      )
      .sort(
        (a, b) => parseTrigger(b.trigger).flat().length - parseTrigger(a.trigger).flat().length,
      );
    for (const binding of controls)
      for (const modifiers of combinations.filter((set) => set.length)) {
        const keys = modifiers.flatMap((hold) => parseTrigger(hold.trigger)[0]);
        add(
          parseTrigger(binding.trigger).map((step) => [...step, ...keys]),
          { ...binding.action },
          ['depth', 'suffix-slice'].includes(binding.action.type) ? binding.trigger : undefined,
        );
      }
    const sources = all;
    const localSource = (option) =>
      !option ||
      option.prefix.length ||
      originals.some(
        (binding) =>
          binding.trigger === option.binding.trigger &&
          JSON.stringify(binding.action) === JSON.stringify(option.binding.action),
      );
    const depths = suffixOptions(sources, 'depth', size).filter(localSource);
    const slices = suffixOptions(sources, 'suffix-slice', size).filter(localSource);
    // Most specific existing bindings win over any expansion of a bare key.
    const moves = originals
      .filter((b) => ['move', 'rotate'].includes(b.action.type))
      .sort(
        (a, b) => parseTrigger(b.trigger).flat().length - parseTrigger(a.trigger).flat().length,
      );
    for (const binding of moves) {
      const steps = parseTrigger(binding.trigger);
      for (const modifiers of combinations) {
        const modifierKeys = modifiers.flatMap((b) => parseTrigger(b.trigger)[0]);
        for (const depth of depths)
          for (const slice of slices) {
            if (!modifiers.length && !depth && !slice) continue;
            const keys = [...modifierKeys, ...(depth?.keys ?? []), ...(slice?.keys ?? [])];
            const prefix = [...(depth?.prefix ?? []), ...(slice?.prefix ?? [])];
            const explicit = [...prefix, ...steps.map((step) => [...step, ...keys])];
            // A more specific chord's own keys are consumed by that binding.
            const transforms = holds.filter(
              (hold) =>
                parseTrigger(hold.trigger)[0].every((token) =>
                  keys.some((other) => compatible(token, other)),
                ) &&
                !parseTrigger(hold.trigger)[0].every((token) =>
                  steps.at(-1).some((other) => compatible(token, other)),
                ),
            );
            const action =
              binding.action.type === 'rotate'
                ? { ...binding.action }
                : transformed(binding.action, transforms, depth?.binding.action.depth, !!slice);
            add(explicit, action);
          }
      }
    }
    for (const binding of controls.filter(
      (binding) => !['depth', 'suffix-slice'].includes(binding.action.type),
    ))
      for (const depth of depths.filter((option) => option && !option.prefix.length))
        for (const modifiers of combinations) {
          const keys = [
            ...depth.keys,
            ...modifiers.flatMap((hold) => parseTrigger(hold.trigger)[0]),
          ];
          add(
            parseTrigger(binding.trigger).map((step) => [...step, ...keys]),
            { ...binding.action },
            ['depth', 'suffix-slice'].includes(binding.action.type) ? binding.trigger : undefined,
          );
        }
    // Held mode keys previously carried through to all target-mode bindings.
    for (const hold of all.filter(
      (b) => b.action.type === 'hold-mode' && b.action.mode === mode.id,
    )) {
      const keys = parseTrigger(hold.trigger)[0];
      for (const binding of [...mode.bindings])
        if (!binding.action.type.startsWith('hold-'))
          add(
            parseTrigger(binding.trigger).map((step) => [...step, ...keys]),
            { ...binding.action },
            ['depth', 'suffix-slice'].includes(binding.action.type) ? binding.trigger : undefined,
          );
    }
  }
  const generated = config.modes.map((mode, i) => structuredClone(mode.bindings.slice(lengths[i])));
  const count = generated.reduce((total, bindings) => total + bindings.length, 0);
  if (count <= 50_000) {
    expansions.set(signature, generated);
    cachedBindings += count;
    while (expansions.size > 32 || cachedBindings > 50_000) {
      const oldest = expansions.keys().next().value;
      cachedBindings -= expansions
        .get(oldest)
        .reduce((total, bindings) => total + bindings.length, 0);
      expansions.delete(oldest);
    }
  }
  config.literalVersion = 1;
  return config;
}
