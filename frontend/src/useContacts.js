import { useEffect, useState } from "react";
import { persistentStore } from "./persistentStore.js";
import { contactNetworkKey } from "./contactValidation.js";

/** Contacts for one network, kept in sync with the browser store. */
export function useContacts(networkId, network) {
  const key = contactNetworkKey(networkId, network);
  const [state, setState] = useState(() => ({
    key,
    contacts: persistentStore.snapshot("contacts", key) ?? [],
  }));

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const list = await persistentStore.read("contacts", key);
        if (active) setState({ key, contacts: list ?? [] });
      } catch {
        if (active) setState({ key, contacts: [] });
      }
    };
    void load();
    const unsubscribe = persistentStore.subscribe(() => {
      if (active) {
        setState({
          key,
          contacts: persistentStore.snapshot("contacts", key) ?? [],
        });
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [key]);

  return state.key === key
    ? state.contacts
    : persistentStore.snapshot("contacts", key) ?? [];
}
