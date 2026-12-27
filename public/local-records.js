// localStorage serializes a single key, not a read/modify/write of a shared map.
// Keep prior versions' maps readable and retire just the entry being changed.
export function localRecords(namespace) {
  const prefix = namespace + '/';
  function read(key) {
    try {
      const value = JSON.parse(localStorage.getItem(key));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch { return null; }
  }
  function all() {
    const records = Object.assign(Object.create(null), read(namespace));
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const record = read(key);
        if (record) records[key.slice(prefix.length)] = record;
      }
    } catch { /* storage unavailable */ }
    return records;
  }
  function get(id) {
    return read(prefix + id) ?? read(namespace)?.[id] ?? null;
  }
  function set(id, value) {
    try {
      if (value) localStorage.setItem(prefix + id, JSON.stringify(value));
      const legacy = read(namespace);
      if (legacy && Object.hasOwn(legacy, id)) {
        delete legacy[id];
        if (Object.keys(legacy).length) localStorage.setItem(namespace, JSON.stringify(legacy));
        else localStorage.removeItem(namespace);
      }
      if (!value) localStorage.removeItem(prefix + id);
      return true;
    } catch { return false; }
  }
  return { all, get, set, prefix };
}
