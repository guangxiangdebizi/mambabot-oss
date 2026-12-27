export function storage(disk = new Map()) {
  return {
    get length() { return disk.size; },
    key: (i) => [...disk.keys()][i] ?? null,
    getItem: (k) => disk.get(k) ?? null,
    setItem: (k, v) => disk.set(k, String(v)),
    removeItem: (k) => disk.delete(k),
    clear: () => disk.clear(),
  };
}
