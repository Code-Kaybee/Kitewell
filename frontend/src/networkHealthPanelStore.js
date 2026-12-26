/**
 * Open state for the network health popover, shared so a transaction failure
 * notice can open the same panel (#832).
 */
let open = false;
const listeners = new Set();

const setOpen = (value) => {
  if (open === value) return;
  open = value;
  for (const listener of [...listeners]) {
    try {
      listener(open);
    } catch {
      // Ignore broken listeners.
    }
  }
};

export const isNetworkHealthOpen = () => open;
export const openNetworkHealth = () => setOpen(true);
export const closeNetworkHealth = () => setOpen(false);
export const toggleNetworkHealth = () => setOpen(!open);

export function subscribeNetworkHealth(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
