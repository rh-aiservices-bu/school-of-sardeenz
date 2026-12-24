// What the player has done, kept in memory and, when the browser allows it, in localStorage.
// The claude.ai artifact sandbox may refuse storage: everything still works for one visit.

const KEY = 'sardeenz-cannery';
let data = {};
try {
  data = JSON.parse(window.localStorage.getItem(KEY)) || {};
} catch {
  data = {};
}
export const save = {
  get: (key, fallback) => (key in data ? data[key] : fallback),
  set(key, value) {
    data[key] = value;
    try {
      window.localStorage.setItem(KEY, JSON.stringify(data));
    } catch {
      // Memory only.
    }
  },
};
