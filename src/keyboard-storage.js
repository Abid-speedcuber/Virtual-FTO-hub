// Compact expanded literal bindings only when a multi-size store needs it.
// The in-memory editor and exports of individual profiles always use full rows.
export function encodeKeyboardStorage(saved) {
  const plain = JSON.stringify(saved);
  if (plain.length < 1_000_000) return plain;
  const compact = structuredClone(saved),
    actions = [],
    indices = new Map();
  for (const config of Object.values(compact.profiles))
    for (const mode of config.modes)
      mode.bindings = mode.bindings.map((binding) => {
        const prefix = `literal-${mode.id}-`;
        if (!binding.id.startsWith(prefix) || Object.keys(binding).length !== 3) return binding;
        const serial = binding.id.slice(prefix.length);
        if (!/^\d+$/.test(serial)) return binding;
        const key = JSON.stringify(binding.action);
        if (!indices.has(key)) {
          indices.set(key, actions.length);
          actions.push(binding.action);
        }
        return [binding.trigger, indices.get(key), Number(serial)];
      });
  compact.bindingEncoding = 1;
  compact.bindingActions = actions;
  return JSON.stringify(compact);
}

export function decodeKeyboardStorage(saved) {
  if (!saved || saved.bindingEncoding !== 1) return saved;
  if (!Array.isArray(saved.bindingActions)) throw Error('Invalid keyboard action table');
  const expanded = structuredClone(saved);
  for (const config of Object.values(expanded.profiles))
    for (const mode of config.modes)
      mode.bindings = mode.bindings.map((binding) => {
        if (!Array.isArray(binding)) return binding;
        const [trigger, index, serial] = binding;
        if (
          binding.length !== 3 ||
          typeof trigger !== 'string' ||
          !Number.isInteger(index) ||
          !expanded.bindingActions[index] ||
          !Number.isInteger(serial)
        )
          throw Error('Invalid compact keyboard binding');
        return {
          id: `literal-${mode.id}-${serial}`,
          trigger,
          action: structuredClone(expanded.bindingActions[index]),
        };
      });
  delete expanded.bindingEncoding;
  delete expanded.bindingActions;
  return expanded;
}
